import { type Board, board, type MessageView } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { beforeEach, describe, expect, it } from "vitest";
import { postJob, retryJob } from "../lib/board-jobs.ts";
import {
  ANSWER_ACTION_ID,
  CARD_LABEL,
  CARD_LIVE_LABEL,
  type CardDeps,
  decodeCard,
  encodeCard,
  RETRY_ACTION_ID,
  renderJobCard,
  showJobCard,
  sweepJobCards,
} from "../lib/job-card.ts";
import {
  JOBS_CHANNEL,
  type JobSpec,
  NEEDS_SECRETS_LABEL,
  REPORT_LABEL,
  REPORT_PENDING,
  RESUME_LABEL,
} from "../lib/jobs.ts";
import { FAILED_STARTS_LABEL, LAUNCHES_LABEL, START_ERROR_LABEL } from "../lib/machines.ts";
import { PULLS_ENDED_LABEL, WATCH_LABEL } from "../lib/pull-watch.ts";

const THREAD = "1731712345.000100";
const spec: JobSpec = {
  repo: "web",
  kind: "change",
  title: "Add a christmas theme",
  brief: "Snow on the landing page.",
  harness: "claude",
  model: "opus",
  effort: "high",
  origin: {
    channelId: "C0123",
    threadTs: THREAD,
    asker: {
      authenticator: "slack",
      principalType: "user",
      principalId: "U123",
      issuer: "slack:T1",
      userId: "U123",
    },
  },
};

let team: Board;
let worker: Board;

beforeEach(() => {
  team = board({ backend: local({ memory: true }) });
  worker = team.as("claude-1");
});

async function claim() {
  const claimed = await worker.tasks.claim({
    channel: JOBS_CHANNEL,
    label: { kiln: "job" },
    from: ["board:client"],
  });
  if (!claimed) throw new Error("nothing to claim");
  return claimed;
}

async function root(id: string): Promise<MessageView> {
  return (await team.thread(id, { limit: 1 })).message;
}

type Block = Record<string, unknown>;
const plan = (card: { blocks: Block[] }) =>
  card.blocks[0] as { type: string; title: string; tasks: Record<string, unknown>[] };
const elementsOf = (block: Block | undefined) => (block?.elements ?? []) as Block[];
const actions = (card: { blocks: Block[] }) =>
  ((card.blocks.find((block) => block.type === "actions")?.elements ?? []) as Block[]).map(
    (e) => e.action_id,
  );
const textOf = (rich: unknown) =>
  ((rich as { elements: { elements: { text?: string }[] }[] }).elements[0]?.elements ?? [])
    .map((e) => e.text ?? "")
    .join("");

describe("drawing a job's card", () => {
  it("draws a queued job as a plan, with who asked and no buttons: canceling is asked of the agent", async () => {
    const job = await postJob(team, spec);
    const card = renderJobCard(job.message);
    expect(plan(card)).toMatchObject({
      type: "plan",
      title: `Queued · #${job.ref} Add a christmas theme`,
      tasks: [{ task_id: "job", title: "Queued", status: "in_progress" }],
    });
    expect(card.blocks[1]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "*web* · change · claude opus/high · asked by <@U123>" }],
    });
    expect(card.blocks).toHaveLength(2);
    expect(card.text).toBe(`#${job.ref} Add a christmas theme: Queued`);
    expect(card.final).toBe(false);
  });

  it("says a machine is starting once one was launched, and why the ones before it failed", async () => {
    const job = await postJob(team, spec);
    await team.label(job.id, { set: { [LAUNCHES_LABEL]: "3" } });
    expect(plan(renderJobCard(await root(job.id))).tasks[0]).toMatchObject({ title: "Starting a machine" });
    await team.label(job.id, {
      set: { [FAILED_STARTS_LABEL]: "2", [START_ERROR_LABEL]: "setup: npm exploded" },
    });
    const row = plan(renderJobCard(await root(job.id))).tasks[0];
    expect(textOf(row?.details)).toBe(
      "2 of 3 machines failed to start. The last one said: setup: npm exploded",
    );
  });

  it("shows a worker's question with an Answer button", async () => {
    const job = await postJob(team, spec);
    await (await claim()).block("Red or green snow?", { kind: "needs_input" });
    const card = renderJobCard(await root(job.id));
    expect(plan(card).tasks[0]).toMatchObject({ title: "Waiting for an answer", status: "in_progress" });
    expect(plan(card).title).toBe(`Waiting for an answer · #${job.ref} Add a christmas theme`);
    expect(textOf(plan(card).tasks[0]?.details)).toBe("Red or green snow?");
    expect(actions(card)).toEqual([ANSWER_ACTION_ID]);
  });

  it("says which secrets a paused job needs, and offers no Answer", async () => {
    const job = await postJob(team, { ...spec, secrets: "staging" });
    await team.label(job.id, { set: { [NEEDS_SECRETS_LABEL]: "STRIPE_KEY,DB_URL" } });
    await (await claim()).block("Needs secrets", { kind: "needs_secret" });
    const card = renderJobCard(await root(job.id));
    expect(plan(card).tasks[0]).toMatchObject({ title: "Paused for secrets" });
    expect(textOf(plan(card).tasks[0]?.details)).toBe(
      "It needs STRIPE_KEY, DB_URL in web's staging secrets, and continues once they're saved.",
    );
    expect(actions(card)).toEqual([]);
    expect(elementsOf(card.blocks[1])[0]?.text).toContain("staging secrets");
  });

  it("says a job waits for inference on its own, with nothing to answer", async () => {
    const job = await postJob(team, spec);
    await (await claim()).block("Waiting for inference", { kind: "inference" });
    const card = renderJobCard(await root(job.id));
    expect(plan(card).tasks[0]).toMatchObject({ title: "Waiting for inference" });
    expect(actions(card)).toEqual([]);
  });

  it("offers Retry on a failed job, saying whether it continues its kept work", async () => {
    const job = await postJob(team, spec);
    await team.label(job.id, { set: { [RESUME_LABEL]: "session-1" } });
    await (await claim()).fail("Claude Code exited 1: overloaded");
    const card = renderJobCard(await root(job.id));
    expect(plan(card).tasks[0]).toMatchObject({ title: "Failed", status: "error" });
    expect(textOf(plan(card).tasks[0]?.output)).toBe(
      "Claude Code exited 1: overloaded Its work is kept: Retry continues where it stopped.",
    );
    expect(actions(card)).toEqual([RETRY_ACTION_ID]);
    expect(card.final).toBe(true);
  });

  it("draws a mention in a reason as the person", async () => {
    const job = await postJob(team, spec);
    await team.tasks.cancel(job.id, "Canceled in Slack by <@U777>");
    const output = plan(renderJobCard(await root(job.id))).tasks[0]?.output as {
      elements: { elements: Block[] }[];
    };
    expect(output.elements[0]?.elements).toEqual([
      { type: "text", text: "Canceled in Slack by " },
      { type: "user", user_id: "U777" },
    ]);
  });

  it("shows a change job's pull request with what GitHub last said, until it merges", async () => {
    const job = await postJob(team, spec);
    await (await claim()).complete("Draft PR: https://github.com/acme/web/pull/12");
    let card = renderJobCard(await root(job.id));
    expect(plan(card).tasks).toEqual([
      { task_id: "job", title: "Done", status: "complete" },
      {
        task_id: "pr_12",
        title: "Pull request acme/web#12",
        status: "complete",
        sources: [{ type: "url", url: "https://github.com/acme/web/pull/12", text: "acme/web#12" }],
      },
    ]);
    expect(elementsOf(card.blocks[2])[0]).toMatchObject({
      text: { text: "View pull request" },
      url: "https://github.com/acme/web/pull/12",
    });

    await team.label(job.id, { set: { [WATCH_LABEL]: "acme/web#12::n:0:0" } });
    card = renderJobCard(await root(job.id));
    expect(plan(card).tasks[1]).toMatchObject({ status: "in_progress" });
    expect(card.final).toBe(false);

    await team.label(job.id, { set: { [WATCH_LABEL]: "acme/web#12:a1b2c3d:p:0:0" } });
    expect(textOf(plan(renderJobCard(await root(job.id))).tasks[1]?.details)).toBe("CI running");
    await team.label(job.id, { set: { [WATCH_LABEL]: "acme/web#12:a1b2c3d:f:1:0" } });
    const failing = plan(renderJobCard(await root(job.id))).tasks[1];
    expect(failing).toMatchObject({ status: "error" });
    expect(textOf(failing?.output)).toBe("CI failed. It conflicts with its base branch.");

    await team.label(job.id, { unset: [WATCH_LABEL], set: { [PULLS_ENDED_LABEL]: "acme/web#12:merged" } });
    card = renderJobCard(await root(job.id));
    expect(plan(card).tasks[1]).toMatchObject({ status: "complete" });
    expect(textOf(plan(card).tasks[1]?.output)).toBe("Merged");
    expect(card.final).toBe(true);
  });

  it("isn't final while its report waits to be delivered", async () => {
    const job = await postJob(team, { ...spec, kind: "investigate" });
    await (await claim()).complete("The flake is a race in the cache warmer.");
    await team.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    const card = renderJobCard(await root(job.id));
    expect(textOf(plan(card).tasks[0]?.output)).toBe("The flake is a race in the cache warmer.");
    expect(card.final).toBe(false);
    await team.label(job.id, { unset: [REPORT_LABEL] });
    expect(renderJobCard(await root(job.id)).final).toBe(true);
  });

  it("draws the same task with the same digest, and a change with another", async () => {
    const job = await postJob(team, spec);
    const first = renderJobCard(await root(job.id));
    await team.label(job.id, { set: { unrelated: "x" } });
    expect(renderJobCard(await root(job.id)).digest).toBe(first.digest);
    await claim();
    const claimed = renderJobCard(await root(job.id));
    expect(claimed.digest).not.toBe(first.digest);
    expect(plan(claimed)).toMatchObject({ block_id: `kiln_job_${claimed.digest}` });
  });

  it("has a plain version for a Slack that refuses plan blocks, with Slack's markup escaped", async () => {
    const job = await postJob(team, { ...spec, title: "Fix <script> & stuff" });
    const card = renderJobCard(job.message);
    expect(card.plainBlocks[0]).toEqual({
      type: "section",
      text: { type: "mrkdwn", text: `*#${job.ref} Fix &lt;script&gt; &amp; stuff*\n• *Queued*` },
    });
    expect(card.plainBlocks.slice(1)).toEqual(card.blocks.slice(1));
  });
});

describe("the card label", () => {
  it("reads back what it wrote, and nothing malformed", () => {
    const place = { channelId: "C0123", threadTs: THREAD, ts: "1731712399.000200", digest: "a1b2c3d4e5f6" };
    expect(decodeCard(encodeCard(place))).toEqual(place);
    expect(decodeCard("C0123/nope")).toBeUndefined();
    expect(decodeCard(undefined)).toBeUndefined();
  });
});

describe("keeping a job's card current", () => {
  let calls: { op: string; body: Record<string, unknown>; teamId: string | undefined }[];
  let fail: Record<string, string>;
  let logs: string[];
  let deps: CardDeps;

  beforeEach(() => {
    calls = [];
    fail = {};
    logs = [];
    deps = {
      team,
      log: (event) => logs.push(event),
      slack: async (op, body, teamId) => {
        calls.push({ op, body, teamId });
        const code = fail[op];
        if (code) {
          delete fail[op];
          throw Object.assign(new Error(`Slack ${op} failed: ${code}`), { code });
        }
        return { ok: true };
      },
    };
  });

  const blocksOf = (call: { body: Record<string, unknown> } | undefined) =>
    JSON.parse(String(call?.body.blocks)) as Block[];

  /** A card as kiln posted it for the job as it is now: what start_job did before kiln stopped posting cards. */
  async function posted(id: string): Promise<MessageView> {
    const digest = renderJobCard(await root(id)).digest;
    await team.label(id, {
      set: {
        [CARD_LABEL]: encodeCard({ channelId: "C0123", threadTs: THREAD, ts: "1731712399.000200", digest }),
        [CARD_LIVE_LABEL]: "1",
      },
    });
    return root(id);
  }

  it("leaves a job with no card alone: kiln posts no new ones", async () => {
    const job = await postJob(team, spec);
    expect(await showJobCard(deps, job.message)).toBe("none");
    await claim();
    expect(await showJobCard(deps, await root(job.id))).toBe("none");
    expect(calls).toEqual([]);
  });

  it("edits a card only when what it shows changed, in the asker's workspace", async () => {
    const job = await postJob(team, spec);
    expect(await showJobCard(deps, await posted(job.id))).toBe("unchanged");
    await claim();
    expect(await showJobCard(deps, await root(job.id))).toBe("updated");
    expect(calls.map((c) => c.op)).toEqual(["chat.update"]);
    expect(calls[0]).toMatchObject({ teamId: "T1", body: { channel: "C0123", ts: "1731712399.000200" } });
    expect(calls[0]?.body.text).toContain("Working");
    expect(blocksOf(calls[0])[0]?.type).toBe("plan");
    expect(await showJobCard(deps, await root(job.id))).toBe("unchanged");
    expect(calls).toHaveLength(1);
  });

  it("stops redrawing a finished card once its final state is already drawn, and starts again on a retry", async () => {
    const job = await postJob(team, spec);
    await posted(job.id);
    await (await claim()).fail("Claude Code exited 1");
    expect(await showJobCard(deps, await root(job.id))).toBe("updated");
    expect((await root(job.id)).labels[CARD_LIVE_LABEL]).toBe("1");
    expect(await showJobCard(deps, await root(job.id))).toBe("settled");
    expect((await root(job.id)).labels[CARD_LIVE_LABEL]).toBeUndefined();
    expect(await sweepJobCards(deps)).toEqual({ updated: [], settled: [], gone: [], failed: [] });

    await retryJob(team, job.id);
    expect(await showJobCard(deps, await root(job.id))).toBe("updated");
    expect((await root(job.id)).labels[CARD_LIVE_LABEL]).toBe("1");
  });

  it("draws the card without its plan block when Slack refuses one", async () => {
    const job = await postJob(team, spec);
    await posted(job.id);
    await claim();
    fail["chat.update"] = "invalid_blocks";
    expect(await showJobCard(deps, await root(job.id))).toBe("updated");
    expect(blocksOf(calls[0])[0]?.type).toBe("plan");
    expect(blocksOf(calls[1])[0]?.type).toBe("section");
    expect(logs).toContain("job_card.plan_refused");
  });

  it("forgets a card someone deleted instead of trying it every minute", async () => {
    const job = await postJob(team, spec);
    await posted(job.id);
    await claim();
    fail["chat.update"] = "message_not_found";
    expect(await showJobCard(deps, await root(job.id))).toBe("gone");
    const labels = (await root(job.id)).labels;
    expect(labels[CARD_LABEL]).toBeUndefined();
    expect(labels[CARD_LIVE_LABEL]).toBeUndefined();
    expect(logs).toContain("job_card.gone");
  });

  it("throws other Slack errors, so the sweep tries again", async () => {
    const job = await postJob(team, spec);
    await posted(job.id);
    await claim();
    fail["chat.update"] = "ratelimited";
    expect(await sweepJobCards(deps)).toMatchObject({ updated: [], failed: [{ id: job.id }] });
    expect(await sweepJobCards(deps)).toMatchObject({ updated: [job.id], failed: [] });
  });

  it("keeps redrawing a card in its own thread when a retry sends the job's updates elsewhere", async () => {
    const job = await postJob(team, spec);
    await posted(job.id);
    await team.label(job.id, { set: { slack: "C0999/1731719999.000300" } });
    await claim();
    expect(await showJobCard(deps, await root(job.id))).toBe("updated");
    expect(calls[0]?.body).toMatchObject({ channel: "C0123", ts: "1731712399.000200" });
  });

  it("sweeps only live cards, redrawing the ones whose jobs changed", async () => {
    const changed = await postJob(team, spec);
    const still = await postJob(team, { ...spec, title: "Another" });
    const none = await postJob(team, { ...spec, title: "No card" });
    await posted(changed.id);
    await posted(still.id);
    await team.tasks.cancel(changed.id, "not needed");
    await team.tasks.cancel(none.id, "not needed");
    calls = [];
    expect(await sweepJobCards(deps)).toEqual({ updated: [changed.id], settled: [], gone: [], failed: [] });
    expect(calls.map((c) => c.op)).toEqual(["chat.update"]);
    expect(await sweepJobCards(deps)).toEqual({ updated: [], settled: [changed.id], gone: [], failed: [] });
  });

  it("stops redrawing a card whose task is no longer a readable job", async () => {
    const job = await postJob(team, spec);
    await posted(job.id);
    await team.label(job.id, { unset: ["repo"] });
    expect(await sweepJobCards(deps)).toEqual({ updated: [], settled: [], gone: [], failed: [] });
    expect((await root(job.id)).labels[CARD_LIVE_LABEL]).toBeUndefined();
    expect(logs).toContain("job_card.unreadable");
  });
});
