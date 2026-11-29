import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { beforeEach, describe, expect, it } from "vitest";
import { answerJob, postJob } from "../lib/board-jobs.ts";
import { ANSWER_WAIT_LABEL, type JobSpec, RESUME_LABEL } from "../lib/jobs.ts";
import { awaitAnswer } from "../worker/main.ts";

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
let worker: Board;
let now: number;
let sleeps: number;

beforeEach(() => {
  team = board({ backend: local({ memory: true }) });
  worker = team.as("claude");
  now = Date.parse("2026-11-29T03:00:00.000Z");
  sleeps = 0;
});

async function asked(waitMs = 5 * 60_000): Promise<string> {
  const job = await postJob(team, spec);
  const claim = await worker.tasks.claim(job.id, { lease: 300 });
  await worker.label(job.id, {
    set: { [RESUME_LABEL]: "ses-1", [ANSWER_WAIT_LABEL]: new Date(now + waitMs).toISOString() },
  });
  await claim.block("Which colors?", { kind: "needs_input" });
  return job.id;
}

const labels = async (id: string) => (await team.thread(id, { limit: 1 })).message.labels;
const state = async (id: string) => (await team.thread(id, { limit: 1 })).message.task?.state;

describe("awaitAnswer", () => {
  it("stops waiting once the wait runs out, leaving the job paused for the agent to stop its machine", async () => {
    const id = await asked();
    const claim = await awaitAnswer(worker, id, new AbortController().signal, {
      now: () => now,
      sleep: async () => {
        sleeps++;
        now += 60_000;
      },
    });
    expect(claim).toBeUndefined();
    expect(sleeps).toBe(5);
    expect(await state(id)).toBe("blocked");
    expect((await labels(id))[ANSWER_WAIT_LABEL]).toBeUndefined();
  });

  it("stops waiting when the job is canceled", async () => {
    const id = await asked();
    const claim = await awaitAnswer(worker, id, new AbortController().signal, {
      now: () => now,
      sleep: async () => {
        sleeps++;
        await team.tasks.cancel(id, "not needed");
      },
    });
    expect(claim).toBeUndefined();
    expect(sleeps).toBe(1);
    expect(await state(id)).toBe("canceled");
  });

  it("waits for nothing when the job set no wait", async () => {
    const job = await postJob(team, spec);
    const claim = await worker.tasks.claim(job.id, { lease: 300 });
    await claim.block("Which colors?", { kind: "needs_input" });
    const again = await awaitAnswer(worker, job.id, new AbortController().signal, {
      sleep: async () => void sleeps++,
    });
    expect(again).toBeUndefined();
    expect(sleeps).toBe(0);
  });

  it("takes the job back as soon as the answer comes, to continue on this machine", async () => {
    const id = await asked();
    const claim = await awaitAnswer(worker, id, new AbortController().signal, {
      now: () => now,
      sleep: async () => {
        sleeps++;
        now += 5_000;
        if (sleeps === 3) await answerJob(team, id, "Red and green.");
      },
    });
    expect(claim?.task.id).toBe(id);
    expect(claim?.task.labels[RESUME_LABEL]).toBe("ses-1");
    expect(await state(id)).toBe("claimed");
    expect((await labels(id))[ANSWER_WAIT_LABEL]).toBeUndefined();
  });

  it("still takes the job back when the answer lands as the wait runs out", async () => {
    const id = await asked(60_000);
    const claim = await awaitAnswer(worker, id, new AbortController().signal, {
      now: () => now,
      sleep: async () => {
        now += 60_000;
        await answerJob(team, id, "Red and green.");
      },
    });
    expect(claim?.task.id).toBe(id);
    expect(await state(id)).toBe("claimed");
  });
});
