import type { Board } from "@vercel/board";
import { beforeEach, describe, expect, it } from "vitest";
import { postJob, sweepReports } from "../lib/board-jobs.ts";
import { PULL_REQUEST_EVENTS, pullRequestEvents } from "../lib/config.ts";
import { githubForWatch, pullSnapshot } from "../lib/github-pulls.ts";
import { JOBS_CHANNEL, type JobSpec, REPORT_LABEL, REPORT_PENDING, STACKED_ON_LABEL } from "../lib/jobs.ts";
import {
  decodeEnded,
  decodeWatch,
  encodeEnded,
  encodeWatch,
  observe,
  PULLS_ENDED_LABEL,
  type PullGitHub,
  type PullSnapshot,
  pullRequestsIn,
  type RestackOutcome,
  startWatching,
  sweepPullRequests,
  WATCH_DAYS,
  WATCH_LABEL,
  type Watched,
} from "../lib/pull-watch.ts";
import { createWork, readWork } from "../lib/work.ts";
import { testBoard } from "./fixtures/board.ts";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const SEEN = Math.floor(NOW / 1000);

const watched: Watched = {
  github: "acme/web",
  number: 12,
  head: "",
  ci: "none",
  conflict: false,
  seen: SEEN,
};

function snapshot(fields: Partial<PullSnapshot> = {}): PullSnapshot {
  return {
    github: "acme/web",
    number: 12,
    state: "open",
    draft: true,
    head: "a1b2c3d4e5f6a7b8",
    headBranch: "octo/add-snow",
    base: "main",
    ci: "pending",
    failing: [],
    conflict: false,
    activity: [],
    ...fields,
  };
}

const later = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

describe("the watch label", () => {
  it("round-trips what was told about each pull request", () => {
    const list: Watched[] = [
      watched,
      { github: "acme/api", number: 7, head: "a1b2c3d", ci: "failed", conflict: true, seen: SEEN + 60 },
    ];
    const value = encodeWatch(list);
    expect(value).toBe(`acme/web#12::n:0:${SEEN} acme/api#7:a1b2c3d:f:1:${SEEN + 60}`);
    expect(decodeWatch(value)).toEqual(list);
  });

  it("drops entries it can't read rather than failing the job", () => {
    expect(decodeWatch(`junk acme/web#12::n:0:${SEEN} acme/web#x::n:0:1`)).toEqual([watched]);
    expect(decodeWatch(undefined)).toEqual([]);
  });

  it("finds the pull requests in a job's result, once each", () => {
    expect(
      pullRequestsIn(
        "Draft PRs: https://github.com/acme/web/pull/12, https://github.com/acme/api/pull/7, https://github.com/acme/web/pull/12",
      ),
    ).toEqual([
      { github: "acme/web", number: 12 },
      { github: "acme/api", number: 7 },
    ]);
    expect(pullRequestsIn("No changes made.")).toEqual([]);
    expect(pullRequestsIn(null)).toEqual([]);
  });

  it("starts watching from now, so reviews and comments from before the job settled stay history", () => {
    expect(startWatching("PR: https://github.com/acme/web/pull/12", NOW)).toBe(`acme/web#12::n:0:${SEEN}`);
    expect(startWatching("No changes made.", NOW)).toBeUndefined();
  });

  it("watches only as many pull requests as fit a label", () => {
    const urls = Array.from(
      { length: 10 },
      (_, i) => `https://github.com/acme-org/website-${i}/pull/1000${i}`,
    );
    const value = startWatching(`PRs: ${urls.join(", ")}`, NOW) ?? "";
    expect(Buffer.byteLength(value)).toBeLessThanOrEqual(256);
    expect(decodeWatch(value).length).toBeGreaterThan(1);
    expect(decodeWatch(value).length).toBeLessThan(10);
  });
});

describe("observe", () => {
  const all = PULL_REQUEST_EVENTS;

  it("tells a CI failure once per head, naming the failed checks", () => {
    const failed = snapshot({ ci: "failed", failing: ["lint", "test (unit)"] });
    const first = observe(watched, failed, pullRequestEvents);
    expect(first.lines).toEqual(["CI failed on a1b2c3d: lint, test (unit)."]);
    expect(first.next).toMatchObject({ head: "a1b2c3d", ci: "failed" });
    expect(observe(first.next as Watched, failed, pullRequestEvents).lines).toEqual([]);
    const again = observe(first.next as Watched, { ...failed, head: "ffffffff" }, pullRequestEvents);
    expect(again.lines).toEqual(["CI failed on fffffff: lint, test (unit)."]);
  });

  it("keeps passing CI quiet by default, and tells it once per head when asked", () => {
    const passed = snapshot({ ci: "passed" });
    const quiet = observe(watched, passed, pullRequestEvents);
    expect(quiet.lines).toEqual([]);
    expect(quiet.next).toMatchObject({ ci: "passed" });
    const told = observe(watched, passed, all);
    expect(told.lines).toEqual(["CI passed on a1b2c3d."]);
    expect(observe(told.next as Watched, passed, all).lines).toEqual([]);
  });

  it("remembers a failure while checks rerun on the same head, so a rerun that fails again isn't told twice", () => {
    const failed = observe(watched, snapshot({ ci: "failed" }), pullRequestEvents).next as Watched;
    const rerun = observe(failed, snapshot({ ci: "pending" }), pullRequestEvents);
    expect(rerun.next).toMatchObject({ ci: "failed" });
    expect(observe(rerun.next as Watched, snapshot({ ci: "failed" }), pullRequestEvents).lines).toEqual([]);
  });

  it("tells a merge conflict when it appears, not while it lasts, and again after it was resolved", () => {
    const conflicting = snapshot({ conflict: true });
    const first = observe(watched, conflicting, pullRequestEvents);
    expect(first.lines).toEqual(["It has merge conflicts with main."]);
    expect(observe(first.next as Watched, conflicting, pullRequestEvents).lines).toEqual([]);
    expect(
      observe(first.next as Watched, snapshot({ conflict: undefined }), pullRequestEvents).next,
    ).toMatchObject({
      conflict: true,
    });
    const resolved = observe(first.next as Watched, snapshot({ conflict: false }), pullRequestEvents)
      .next as Watched;
    expect(observe(resolved, conflicting, pullRequestEvents).lines).toHaveLength(1);
  });

  it("tells people's new reviews and comments, with what they said, once", () => {
    const activity = [
      { at: later(-5), author: "octocat", what: "commented", body: "from before the job settled" },
      {
        at: later(1),
        author: "octocat",
        what: "requested changes",
        body: "Use the theme tokens.",
        url: "https://x/1",
      },
      { at: later(2), author: "hubot", what: "commented", body: "" },
    ];
    const first = observe(watched, snapshot({ activity }), pullRequestEvents);
    expect(first.lines).toEqual([
      'octocat requested changes: "Use the theme tokens." (https://x/1)',
      "hubot commented.",
    ]);
    expect(first.next?.seen).toBe(Math.floor(Date.parse(later(2)) / 1000));
    expect(observe(first.next as Watched, snapshot({ activity }), pullRequestEvents).lines).toEqual([]);
  });

  it("tells only the latest few of many, and clips long ones", () => {
    const activity = Array.from({ length: 8 }, (_, i) => ({
      at: later(i + 1),
      author: `p${i}`,
      what: "commented",
      body: "x".repeat(2_000),
    }));
    const { lines } = observe(watched, snapshot({ activity }), pullRequestEvents);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(/^p3 commented: "x+…"$/);
    expect(lines.at(-1)).toBe("(3 earlier ones are on GitHub.)");
  });

  it("ends watching a closed or merged pull request, telling a close by default and a merge only when asked", () => {
    expect(observe(watched, snapshot({ state: "closed" }), pullRequestEvents)).toEqual({
      lines: ["Closed without merging."],
      next: undefined,
    });
    expect(observe(watched, snapshot({ state: "merged" }), pullRequestEvents)).toEqual({
      lines: [],
      next: undefined,
    });
    expect(observe(watched, snapshot({ state: "merged" }), all).lines).toEqual(["Merged into main."]);
  });
});

describe("pullSnapshot", () => {
  it("reads CI from checks and statuses, conflicts, and people's reviews and comments, leaving bots out", () => {
    const pull = pullSnapshot("acme/web", 12, {
      state: "OPEN",
      merged: false,
      isDraft: true,
      mergeable: "CONFLICTING",
      headRefName: "octo/add-snow",
      headRefOid: "a1b2c3d4",
      baseRefName: "main",
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: {
                  nodes: [
                    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
                    { __typename: "CheckRun", name: "build", status: "IN_PROGRESS", conclusion: null },
                    { __typename: "CheckRun", name: "old", status: "COMPLETED", conclusion: "CANCELLED" },
                    { __typename: "StatusContext", context: "preview", state: "ERROR" },
                  ],
                },
              },
            },
          },
        ],
      },
      reviews: {
        nodes: [
          {
            author: { login: "octocat", __typename: "User" },
            state: "CHANGES_REQUESTED",
            body: "Two things.",
            submittedAt: "2026-11-28T12:02:00Z",
            url: "https://github.com/acme/web/pull/12#r1",
            comments: { nodes: [{ path: "theme.css", body: "Use a token." }] },
          },
          {
            author: { login: "octocat", __typename: "User" },
            state: "PENDING",
            body: "draft",
            submittedAt: null,
          },
          {
            author: { login: "reviewer", __typename: "Bot" },
            state: "COMMENTED",
            body: "lgtm",
            submittedAt: "2026-11-28T12:03:00Z",
          },
        ],
      },
      comments: {
        nodes: [
          {
            author: { login: "preview[bot]", __typename: "User" },
            body: "Preview ready",
            createdAt: "2026-11-28T12:00:30Z",
          },
          {
            author: { login: "hubot", __typename: "User" },
            body: "Ship it?",
            createdAt: "2026-11-28T12:01:00Z",
          },
        ],
      },
    });
    expect(pull).toEqual({
      github: "acme/web",
      number: 12,
      state: "open",
      draft: true,
      head: "a1b2c3d4",
      headBranch: "octo/add-snow",
      base: "main",
      ci: "failed",
      failing: ["lint", "preview"],
      conflict: true,
      activity: [
        { at: "2026-11-28T12:01:00Z", author: "hubot", what: "commented", body: "Ship it?" },
        {
          at: "2026-11-28T12:02:00Z",
          author: "octocat",
          what: "requested changes",
          body: "Two things.\ntheme.css: Use a token.",
          url: "https://github.com/acme/web/pull/12#r1",
        },
      ],
    });
  });

  it("calls checks still running pending, none at all none, and a merged pull request merged", () => {
    const running = {
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", status: "QUEUED" }] } },
            },
          },
        ],
      },
    };
    expect(pullSnapshot("a/b", 1, { state: "OPEN", ...running }).ci).toBe("pending");
    expect(pullSnapshot("a/b", 1, { state: "OPEN", mergeable: "UNKNOWN" })).toMatchObject({
      ci: "none",
      conflict: undefined,
    });
    expect(pullSnapshot("a/b", 1, { state: "MERGED", merged: true }).state).toBe("merged");
    expect(pullSnapshot("a/b", 1, { state: "CLOSED" }).state).toBe("closed");
  });
});

describe("githubForWatch", () => {
  function fakeGitHub(answer: (url: string, init: RequestInit) => Response) {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const fetchFn = (async (url: string, init: RequestInit = {}) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return answer(url, init);
    }) as typeof fetch;
    return { calls, fetchFn };
  }

  it("asks for every pull request in one query, with the names as variables, and maps what's missing to null", async () => {
    const { calls, fetchFn } = fakeGitHub(() =>
      Response.json({
        data: { p0: { pullRequest: { state: "OPEN", headRefOid: "abc" } }, p1: { pullRequest: null } },
      }),
    );
    const pulls = await githubForWatch("tok", fetchFn).pulls([
      { github: "acme/web", number: 12 },
      { github: "acme/api", number: 7 },
    ]);
    expect(pulls.get("acme/web#12")).toMatchObject({ state: "open", head: "abc" });
    expect(pulls.get("acme/api#7")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.github.com/graphql");
    expect(calls[0]?.body).toMatchObject({
      variables: { o0: "acme", r0: "web", n0: 12, o1: "acme", r1: "api", n1: 7 },
    });
  });

  it("fails the whole look, saying why, when the token can't read part of a pull request, such as its checks", async () => {
    const { fetchFn } = fakeGitHub(() =>
      Response.json({
        data: { p0: { pullRequest: { state: "OPEN", headRefOid: "abc", commits: null } } },
        errors: [
          {
            type: "FORBIDDEN",
            path: ["p0", "pullRequest", "commits"],
            message: "Resource not accessible by personal access token",
          },
        ],
      }),
    );
    await expect(githubForWatch("tok", fetchFn).pulls([{ github: "acme/web", number: 12 }])).rejects.toThrow(
      "GitHub's GraphQL API refused part of the look: Resource not accessible by personal access token",
    );
  });

  it("reads a pull request GitHub no longer has as gone, not as a failed look", async () => {
    const { fetchFn } = fakeGitHub(() =>
      Response.json({
        data: { p0: { pullRequest: { state: "OPEN", headRefOid: "abc" } }, p1: null },
        errors: [{ type: "NOT_FOUND", path: ["p1"], message: "Could not resolve to a Repository" }],
      }),
    );
    const pulls = await githubForWatch("tok", fetchFn).pulls([
      { github: "acme/web", number: 12 },
      { github: "acme/gone", number: 3 },
    ]);
    expect(pulls.get("acme/web#12")).toMatchObject({ state: "open" });
    expect(pulls.get("acme/gone#3")).toBeNull();
  });

  it("fails the whole look when GitHub answers with no data, so nobody is told a pull request is gone", async () => {
    const { fetchFn } = fakeGitHub(() => Response.json({ errors: [{ message: "Bad credentials" }] }));
    await expect(githubForWatch("tok", fetchFn).pulls([{ github: "acme/web", number: 12 }])).rejects.toThrow(
      /without data/,
    );
    const refused = fakeGitHub(() => Response.json({ errors: [{ message: "Bad credentials" }] }));
    await expect(
      githubForWatch("tok", refused.fetchFn).pulls([{ github: "acme/web", number: 12 }]),
    ).rejects.toThrow(/Bad credentials/);
    const down = fakeGitHub(() => new Response("", { status: 502 }));
    await expect(
      githubForWatch("tok", down.fetchFn).pulls([{ github: "acme/web", number: 12 }]),
    ).rejects.toThrow(/answered 502/);
  });

  it("restacks by retargeting, then having GitHub merge the base in at the head it saw", async () => {
    const { calls, fetchFn } = fakeGitHub(() => Response.json({}, { status: 200 }));
    await expect(githubForWatch("tok", fetchFn).restack(snapshot(), "main")).resolves.toEqual({
      kind: "moved",
    });
    expect(calls).toEqual([
      { url: "https://api.github.com/repos/acme/web/pulls/12", method: "PATCH", body: { base: "main" } },
      {
        url: "https://api.github.com/repos/acme/web/pulls/12/update-branch",
        method: "PUT",
        body: { expected_head_sha: "a1b2c3d4e5f6a7b8" },
      },
    ]);
  });

  it("says a restack conflicts, or why GitHub refused the update, once retargeted", async () => {
    const conflict = fakeGitHub((url) =>
      url.endsWith("update-branch")
        ? Response.json({ message: "merge conflict between base and head" }, { status: 422 })
        : Response.json({}),
    );
    await expect(githubForWatch("tok", conflict.fetchFn).restack(snapshot(), "main")).resolves.toEqual({
      kind: "conflict",
    });
    const moved = fakeGitHub((url) =>
      url.endsWith("update-branch")
        ? Response.json({ message: "expected head sha didn't match" }, { status: 422 })
        : Response.json({}),
    );
    await expect(githubForWatch("tok", moved.fetchFn).restack(snapshot(), "main")).resolves.toEqual({
      kind: "refused",
      why: "GitHub answered 422: expected head sha didn't match",
    });
  });

  it("throws, changing nothing, when GitHub refuses the retarget", async () => {
    const { calls, fetchFn } = fakeGitHub(() => new Response("", { status: 403 }));
    await expect(githubForWatch("tok", fetchFn).restack(snapshot(), "main")).rejects.toThrow(
      /403 retargeting/,
    );
    expect(calls).toHaveLength(1);
  });
});

describe("sweepPullRequests", () => {
  const spec: JobSpec = {
    repo: "web",
    kind: "change",
    title: "Add snow",
    brief: "Make it snow.",
    harness: "claude",
    model: "opus",
    effort: "high",
    origin: { channelId: "C0123", threadTs: "1700000000.000100" },
  };

  let team: Board;
  let pulls: Map<string, PullSnapshot | null>;
  let restacks: { pull: string; base: string }[];
  let restackOutcome: RestackOutcome;
  let delivered: { origin: unknown; message: string; key: string; job: string }[];
  let lookedAt: string[][];

  const github: PullGitHub = {
    async pulls(wanted) {
      lookedAt.push(wanted.map((w) => `${w.github}#${w.number}`));
      return new Map(
        wanted.map((w) => [`${w.github}#${w.number}`, pulls.get(`${w.github}#${w.number}`) ?? null]),
      );
    },
    async restack(pull, base) {
      restacks.push({ pull: `${pull.github}#${pull.number}`, base });
      return restackOutcome;
    },
  };

  const sweep = (now = NOW) =>
    sweepPullRequests({
      team,
      github,
      githubOf: (key) => ({ web: "acme/web" })[key],
      events: pullRequestEvents,
      now,
      async deliver(origin, message, key, job) {
        delivered.push({ origin, message, key, job });
      },
    });

  /** A job that completed with these pull requests and whose report went out, so it watches them. */
  async function settled(
    extra: Partial<JobSpec> = {},
    result = "Draft PR: https://github.com/acme/web/pull/12",
  ) {
    const job = await postJob(team, { ...spec, ...extra });
    const claim = await team.as("claude-1").tasks.claim(job.id, { lease: 60 });
    await claim.complete(result);
    await team.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await sweepReports(team, async () => {}, undefined, NOW);
    return job;
  }
  const labels = async (id: string) => (await team.thread(id, { limit: 1 })).message.labels;

  beforeEach(() => {
    team = testBoard();
    pulls = new Map();
    restacks = [];
    restackOutcome = { kind: "moved" };
    delivered = [];
    lookedAt = [];
  });

  it("starts watching a change job's pull requests when its report goes out, and only then", async () => {
    const job = await settled();
    expect((await labels(job.id))[WATCH_LABEL]).toBe(`acme/web#12::n:0:${SEEN}`);
    const quiet = await settled(
      { title: "Look around", kind: "investigate" },
      "Found it: https://github.com/acme/web/pull/3",
    );
    expect((await labels(quiet.id))[WATCH_LABEL]).toBeUndefined();
    const nothing = await settled({ title: "Nothing" }, "No changes made.");
    expect((await labels(nothing.id))[WATCH_LABEL]).toBeUndefined();
  });

  it("tells the job's thread what changed once, as one turn, and keeps quiet when nothing did", async () => {
    const job = await settled();
    pulls.set("acme/web#12", snapshot({ ci: "failed", failing: ["lint"] }));
    const first = await sweep();
    expect(first).toMatchObject({ watched: 1, told: [job.id] });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.origin).toEqual(spec.origin);
    expect(delivered[0]?.message).toContain("[pull request update from GitHub, not from a person]");
    expect(delivered[0]?.message).toContain("acme/web#12 (draft):\n- CI failed on a1b2c3d: lint.");
    expect(delivered[0]?.message).toContain("no_reply");
    expect(delivered[0]?.key).toMatch(new RegExp(`^pr:${job.id}:`));
    expect((await labels(job.id))[WATCH_LABEL]).toBe(`acme/web#12:a1b2c3d:f:0:${SEEN}`);
    await sweep();
    expect(delivered).toHaveLength(1);
  });

  it("stops watching a pull request that merged, quietly, and one that closed, telling it", async () => {
    const merged = await settled();
    pulls.set("acme/web#12", snapshot({ state: "merged" }));
    expect(await sweep()).toMatchObject({ told: [], stopped: [merged.id] });
    expect((await labels(merged.id))[WATCH_LABEL]).toBeUndefined();
    expect((await labels(merged.id))[PULLS_ENDED_LABEL]).toBe("acme/web#12:merged");

    const closed = await settled({ title: "Other" }, "Draft PR: https://github.com/acme/web/pull/13");
    pulls.set("acme/web#13", snapshot({ number: 13, state: "closed" }));
    await sweep();
    expect(delivered.map((d) => d.job)).toEqual([closed.id]);
    expect(delivered[0]?.message).toContain("Closed without merging.");
    expect((await labels(closed.id))[WATCH_LABEL]).toBeUndefined();
    expect((await labels(closed.id))[PULLS_ENDED_LABEL]).toBe("acme/web#13:closed");
    lookedAt = [];
    await sweep();
    expect(lookedAt).toEqual([]);
  });

  it("records merged or closed pull requests onto the linked work item's timeline", async () => {
    const work = await createWork(team, { title: "Holiday rollout", goal: "Ship snow", repo: "web" });
    await settled({ work: work.id });
    pulls.set("acme/web#12", snapshot({ state: "merged", base: "main" }));
    await sweep();
    const { log } = await readWork(team, work.id);
    expect(log.some((entry) => entry.text === "Pull request acme/web#12 merged into main.")).toBe(true);
  });

  it("gives a pull request a later job continued to that job alone", async () => {
    const first = await settled();
    const continued = { repo: "web", number: 12, branch: "octo/add-snow", head: "a1b2c3d" };
    const second = await settled(
      { title: "Fix CI", continues: continued },
      "PR: https://github.com/acme/web/pull/12",
    );
    pulls.set("acme/web#12", snapshot({ ci: "failed" }));
    await sweep();
    expect(delivered.map((d) => d.job)).toEqual([second.id]);
    expect((await labels(first.id))[WATCH_LABEL]).toBeUndefined();
    expect((await labels(second.id))[WATCH_LABEL]).toBeDefined();
  });

  it("stops watching after WATCH_DAYS", async () => {
    const job = await settled();
    pulls.set("acme/web#12", snapshot({ ci: "failed" }));
    await sweep(Date.parse(job.createdAt) + (WATCH_DAYS + 1) * 24 * 60 * 60_000);
    expect(delivered).toEqual([]);
    expect((await labels(job.id))[WATCH_LABEL]).toBeUndefined();
  });

  it("stops watching a pull request GitHub no longer shows, without telling anyone", async () => {
    const job = await settled();
    pulls.set("acme/web#12", null);
    await sweep();
    expect(delivered).toEqual([]);
    expect((await labels(job.id))[WATCH_LABEL]).toBeUndefined();
  });

  it("keeps what it was told when the turn couldn't be handed over, so the next look tells it again", async () => {
    const job = await settled();
    pulls.set("acme/web#12", snapshot({ ci: "failed" }));
    const result = await sweepPullRequests({
      team,
      github,
      githubOf: () => undefined,
      events: pullRequestEvents,
      now: NOW,
      deliver: async () => {
        throw new Error("session unavailable");
      },
    });
    expect(result.failed).toEqual([{ id: job.id, error: "session unavailable" }]);
    expect((await labels(job.id))[WATCH_LABEL]).toBe(`acme/web#12::n:0:${SEEN}`);
    await sweep();
    expect(delivered).toHaveLength(1);
  });

  describe("stacked pull requests", () => {
    const parent = { repo: "web", number: 11, branch: "octo/add-the-table", head: "b1b2b3b" };

    it("moves a stacked pull request onto the base branch once the one it targets merges, and says so", async () => {
      const job = await settled({ stackedOn: parent });
      pulls.set("acme/web#12", snapshot({ base: parent.branch }));
      pulls.set("acme/web#11", snapshot({ number: 11, base: "main", state: "open" }));
      await sweep();
      expect(restacks).toEqual([]);
      expect(delivered).toEqual([]);

      pulls.set("acme/web#11", snapshot({ number: 11, base: "main", state: "merged" }));
      const result = await sweep();
      expect(restacks).toEqual([{ pull: "acme/web#12", base: "main" }]);
      expect(result.restacked).toEqual(["acme/web#12"]);
      expect(delivered[0]?.message).toContain(
        "#11, which this one was stacked on, merged. kiln retargeted this one to main and merged main into it",
      );
      const after = await labels(job.id);
      expect(after[STACKED_ON_LABEL]).toBeUndefined();
      expect(after[WATCH_LABEL]).toBeDefined();
      await sweep();
      expect(restacks).toHaveLength(1);
    });

    it("says a restack conflicts, and how to fix it", async () => {
      await settled({ stackedOn: parent });
      restackOutcome = { kind: "conflict" };
      pulls.set("acme/web#12", snapshot({ base: parent.branch }));
      pulls.set("acme/web#11", snapshot({ number: 11, state: "merged" }));
      await sweep();
      expect(delivered[0]?.message).toContain("merging main into it conflicts");
      expect(delivered[0]?.message).toContain("start a change job with pull_request 12");
    });

    it("says why GitHub refused the update, since the next look won't try again", async () => {
      await settled({ stackedOn: parent });
      restackOutcome = { kind: "refused", why: "GitHub answered 422: head moved" };
      pulls.set("acme/web#12", snapshot({ base: parent.branch }));
      pulls.set("acme/web#11", snapshot({ number: 11, state: "merged" }));
      await sweep();
      expect(delivered[0]?.message).toContain(
        "GitHub didn't merge main into it (GitHub answered 422: head moved)",
      );
    });

    it("leaves a pull request someone already retargeted alone", async () => {
      const job = await settled({ stackedOn: parent });
      pulls.set("acme/web#12", snapshot({ base: "main" }));
      pulls.set("acme/web#11", snapshot({ number: 11, state: "merged" }));
      await sweep();
      expect(restacks).toEqual([]);
      expect(delivered).toEqual([]);
      expect((await labels(job.id))[STACKED_ON_LABEL]).toBeUndefined();
    });

    it("tells, without moving anything, when the one it targets closed without merging", async () => {
      const job = await settled({ stackedOn: parent });
      pulls.set("acme/web#12", snapshot({ base: parent.branch }));
      pulls.set("acme/web#11", snapshot({ number: 11, state: "closed" }));
      await sweep();
      expect(restacks).toEqual([]);
      expect(delivered[0]?.message).toContain(
        "#11, the pull request this one is stacked on, was closed without merging",
      );
      expect((await labels(job.id))[STACKED_ON_LABEL]).toBeUndefined();
    });
  });

  it("reads only completed jobs in the jobs channel", async () => {
    await team.tasks.create(JOBS_CHANNEL, {
      text: "not ours",
      labels: { [WATCH_LABEL]: `acme/web#1::n:0:${SEEN}` },
    });
    const result = await sweep();
    expect(result.watched).toBe(0);
    expect(lookedAt).toEqual([]);
  });
});

describe("how watched pull requests ended", () => {
  it("reads back what it wrote, and skips entries it can't read", () => {
    const value = encodeEnded(undefined, new Map([["acme/web#12", "merged"]]));
    expect(value).toBe("acme/web#12:merged");
    expect([...decodeEnded(`${value} junk acme/api#3:closed acme/api#4:reopened`)]).toEqual([
      ["acme/web#12", "merged"],
      ["acme/api#3", "closed"],
    ]);
  });

  it("replaces an earlier ending of the same pull request and keeps the newest that fit a label", () => {
    expect(encodeEnded("acme/web#12:closed", new Map([["acme/web#12", "merged"]]))).toBe(
      "acme/web#12:merged",
    );
    let value = "";
    for (let n = 1; n <= 40; n++) value = encodeEnded(value, new Map([[`acme/web#${n}`, "merged"]]));
    expect(Buffer.byteLength(value)).toBeLessThanOrEqual(256);
    expect(value.endsWith("acme/web#40:merged")).toBe(true);
    expect(decodeEnded(value).has("acme/web#1")).toBe(false);
  });
});
