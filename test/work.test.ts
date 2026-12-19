import type { Board } from "@vercel/board";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createWork,
  decodeWork,
  encodeWork,
  formatWorkContext,
  listWork,
  normalizePullRef,
  readWork,
  recordWorkJobSettled,
  recordWorkJobStarted,
  recordWorkPullEnded,
  resolveWorkId,
  updateWork,
  WorkError,
} from "../lib/work.ts";
import { testBoard } from "./fixtures/board.ts";

let team: Board;

beforeEach(() => {
  team = testBoard();
});

describe("encodeWork and decodeWork", () => {
  it("round-trips a work item with minimal Board labels and structured root metadata", () => {
    const encoded = encodeWork({
      title: "Migrate billing to Stripe v3",
      goal: "Move checkout and webhooks to Stripe v3 without downtime.",
      repo: "web",
      decisions: ["Keep dual-write during rollout", "Keep dual-write during rollout"],
      next: "Open schema migration PR",
      jobs: ["#b799fe5c", "b799fe5c"],
      prs: ["https://github.com/acme/web/pull/42", "acme/web#42"],
      slack: { channelId: "C0123", threadTs: "1731712345.000100" },
    });
    expect(encoded.labels).toEqual({ kiln: "work", repo: "web" });
    expect(decodeWork(encoded)).toEqual({
      title: "Migrate billing to Stripe v3",
      goal: "Move checkout and webhooks to Stripe v3 without downtime.",
      repo: "web",
      decisions: ["Keep dual-write during rollout"],
      next: "Open schema migration PR",
      jobs: ["b799fe5c"],
      prs: ["acme/web#42"],
      slack: { channelId: "C0123", threadTs: "1731712345.000100" },
    });
  });

  it("normalizes GitHub PR URLs and rejects invalid titles or goals", () => {
    expect(normalizePullRef("https://github.com/acme/web/pull/99/files")).toBe("acme/web#99");
    expect(normalizePullRef("acme/api#12")).toBe("acme/api#12");
    expect(() => encodeWork({ title: "", goal: "g" })).toThrow(WorkError);
    expect(() => encodeWork({ title: "two\nlines", goal: "g" })).toThrow(/one line/);
    expect(() => encodeWork({ title: "t", goal: "" })).toThrow(WorkError);
  });
});

describe("work item lifecycle on Board", () => {
  it("creates, resolves, lists, updates, blocks, unblocks, and completes work items with dependencies", async () => {
    const first = await createWork(team, {
      title: "Design auth schema",
      goal: "Decide token format and DB tables.",
      repo: "api",
    });
    const second = await createWork(
      team,
      {
        title: "Implement auth endpoints",
        goal: "Build login, refresh, and logout using the new schema.",
        repo: "api",
        next: "Waiting on schema work item",
      },
      { needs: [first.id] },
    );

    expect(first.state).toBe("ready");
    expect(second.state).toBe("waiting");
    expect(second.needs).toEqual([first.ref]);
    expect(await resolveWorkId(team, `#${second.ref}`)).toBe(second.id);
    expect(await resolveWorkId(team, second.ref)).toBe(second.id);

    expect((await listWork(team, { repo: "api" })).map((w) => w.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(await listWork(team, { repo: "web" })).toEqual([]);

    const blocked = await updateWork(team, first.id, {
      addDecisions: ["Use opaque refresh tokens"],
      note: "Waiting for security review on token TTL.",
      action: { kind: "block", reason: "Needs security sign-off on TTL", blockKind: "needs_decision" },
    });
    expect(blocked.work.state).toBe("blocked");
    expect(blocked.work.blockedReason).toBe("Needs security sign-off on TTL");
    expect(blocked.work.blockedKind).toBe("needs_decision");
    expect(blocked.work.decisions).toEqual(["Use opaque refresh tokens"]);

    await expect(
      updateWork(team, second.id, { action: { kind: "complete", result: "too early" } }),
    ).rejects.toThrow(/waiting on/);

    const completed = await updateWork(team, first.id, {
      next: null,
      action: { kind: "complete", result: "Schema approved and merged in #10" },
    });
    expect(completed.work.state).toBe("completed");
    expect(completed.work.result).toBe("Schema approved and merged in #10");

    const { work: secondNow, log: firstLog } = await readWork(team, second.id);
    expect(secondNow.state).toBe("ready");
    expect(firstLog).toEqual([]);
    expect((await readWork(team, first.id)).log.map((e) => e.text)).toContain(
      "Waiting for security review on token TTL.",
    );
  });

  it("reports waiting dependents when a work item is canceled and supports updating dependencies", async () => {
    const a = await createWork(team, { title: "Step A", goal: "First step" });
    const b = await createWork(team, { title: "Step B", goal: "Second step" }, { needs: [a.id] });
    const canceled = await updateWork(team, a.id, {
      action: { kind: "cancel", reason: "No longer needed" },
    });
    expect(canceled.work.state).toBe("canceled");
    expect(canceled.dependents).toEqual([b.ref]);

    const unblocked = await updateWork(team, b.id, { dependsOn: [] });
    expect(unblocked.work.state).toBe("ready");
    expect(unblocked.work.needs).toEqual([]);
  });

  it("records linked jobs, settled outcomes, and ended PRs, and formats compact worker context", async () => {
    const item = await createWork(team, {
      title: "Holiday theme",
      goal: "Add subtle falling snow and seasonal toggle.",
      repo: "web",
      decisions: ["Respect prefers-reduced-motion"],
      next: "Build toggle PR after snow PR lands",
    });
    await recordWorkJobStarted(team, item.id, {
      ref: "b799fe5c",
      title: "Add falling snow",
      repo: "web",
      kind: "change",
      runsOn: "claude opus/high",
    });
    await recordWorkJobSettled(
      team,
      item.id,
      {
        ref: "b799fe5c",
        title: "Add falling snow",
        state: "completed",
        result: "Draft PR: https://github.com/acme/web/pull/12",
        reason: null,
        question: null,
      },
      ["acme/web#12"],
    );
    await recordWorkPullEnded(team, item.id, "acme/web#12", "merged", "main");

    const { work, log } = await readWork(team, item.id);
    expect(work.jobs).toEqual(["b799fe5c"]);
    expect(work.prs).toEqual(["acme/web#12"]);
    expect(log.map((entry) => entry.text)).toEqual([
      'Started job #b799fe5c "Add falling snow" (web, change, claude opus/high).',
      'Job #b799fe5c "Add falling snow" completed: Draft PR: https://github.com/acme/web/pull/12',
      "Pull request acme/web#12 merged into main.",
    ]);

    const context = formatWorkContext(work, log);
    expect(context).toContain("Holiday theme");
    expect(context).toContain("Respect prefers-reduced-motion");
    expect(context).toContain("acme/web#12");
    expect(context).toContain("merged into main");
  });

  it("clips >1000-char completion results without leaking claims and preserves the full summary in the timeline", async () => {
    const item = await createWork(team, { title: "Long summary effort", goal: "Ship 5 optimizations." });
    const longResult = `Shipped 5 winners: ${"x".repeat(1_300)} END_MARKER`;
    const completed = await updateWork(team, item.id, {
      action: { kind: "complete", result: longResult },
    });
    expect(completed.work.state).toBe("completed");
    expect(completed.work.result?.length).toBeLessThanOrEqual(1_000);
    const { log } = await readWork(team, item.id);
    expect(log.some((entry) => entry.text.includes("END_MARKER"))).toBe(true);
  });

  it("releases its claim immediately if claim.complete fails so an immediate retry is not blocked", async () => {
    const item = await createWork(team, { title: "Transient complete failure", goal: "Retry cleanly." });
    let failOnce = true;
    const flakyTeam: Board = Object.assign(Object.create(team), {
      tasks: {
        ...team.tasks,
        claim: (async (target: string, opts?: { lease?: number }) => {
          const claimed = await team.tasks.claim(target, opts);
          if (!failOnce) return claimed;
          failOnce = false;
          return {
            ...claimed,
            complete: async () => {
              throw new Error("transient board 503");
            },
          };
        }) as Board["tasks"]["claim"],
      },
    });
    await expect(
      updateWork(flakyTeam, item.id, { action: { kind: "complete", result: "Attempt 1" } }),
    ).rejects.toThrow(/transient board 503/);

    /* Claim was released on error, so an immediate retry succeeds instead of failing with 'claimed until ...' */
    const retried = await updateWork(team, item.id, {
      action: { kind: "complete", result: "Attempt 2 succeeded" },
    });
    expect(retried.work.state).toBe("completed");
    expect(retried.work.result).toBe("Attempt 2 succeeded");
  });
});
