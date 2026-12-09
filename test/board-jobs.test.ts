import type { Board } from "@vercel/board";
import { beforeEach, describe, expect, it } from "vitest";
import {
  answerJob,
  cancelJob,
  JOB_PAGE,
  listJobs,
  MAX_REPORT_RETRIES,
  postJob,
  prioritizeJob,
  REPORT_AFTER_LABEL,
  REPORT_RETRY_LABEL,
  readJob,
  readyQueuePositions,
  reportBackoffMs,
  reportMessage,
  resolveJobId,
  resumeAfterSecrets,
  retryJob,
  retryReport,
  setJobNeeds,
  steerJob,
  sweepReports,
} from "../lib/board-jobs.ts";
import {
  decodeJob,
  FAILED_STARTS_LABEL,
  FULL_REPORT_FILE,
  INFERENCE_KIND,
  JOBS_CHANNEL,
  type JobSpec,
  KEPT_UNTIL_LABEL,
  MAX_JOB_LABELS,
  OUT_OF_MEMORY,
  REPORT_LABEL,
  REPORT_PENDING,
  RESUME_LABEL,
  STEER_LABEL,
} from "../lib/jobs.ts";
import { WATCH_LABEL } from "../lib/pull-watch.ts";
import { createWork, readWork } from "../lib/work.ts";
import { testBoard } from "./fixtures/board.ts";

const spec: JobSpec = {
  repo: "web",
  kind: "change",
  title: "Add a christmas theme",
  brief: "Snow on the landing page.",
  harness: "claude",
  model: "opus",
  effort: "high",
  origin: { channelId: "C0123", threadTs: "1731712345.000100" },
};

let team: Board;
let worker: Board;

beforeEach(() => {
  team = testBoard();
  worker = team.as("claude-1");
});

async function claimAs(handle: Board) {
  const claim = await handle.tasks.claim({
    channel: JOBS_CHANNEL,
    label: { kiln: "job" },
    from: ["board:client"],
  });
  if (!claim) throw new Error("nothing to claim");
  return claim;
}

describe("posting and reading jobs", () => {
  it("attaches the job's files to its task, byte for byte, where a worker finds them", async () => {
    const job = await postJob(team, spec, [
      { name: "favicon.ico", bytes: new Uint8Array([0, 0, 1, 0]) },
      { name: "data.bin", bytes: new Uint8Array([255, 254]) },
    ]);
    const claim = await claimAs(worker);
    expect(claim.task.id).toBe(job.id);
    expect(claim.task.attachments.map((attachment) => attachment.name)).toEqual(["favicon.ico", "data.bin"]);
    const second = claim.task.attachments[1];
    const bytes = new Uint8Array(await (await worker.download(second?.id ?? "")).arrayBuffer());
    expect([...bytes]).toEqual([255, 254]);
  });

  it("posts a job with its spec in root metadata and minimal Board labels", async () => {
    const job = await postJob(team, spec);
    expect(job).toMatchObject({
      state: "ready",
      title: spec.title,
      repo: spec.repo,
      runsOn: "claude opus/high",
      machine: "small",
      origin: spec.origin,
      needs: [],
    });
    expect(await postJob(team, { ...spec, machine: "medium" })).toMatchObject({ machine: "medium" });
    const { message } = await team.thread(job.id, { limit: 1 });
    expect(message.labels).toEqual({ "board.task": "ready", kiln: "job", repo: "web" });
    expect(decodeJob(message)).toMatchObject({ harness: "claude", model: "opus", effort: "high" });
  });

  it("lists jobs and skips foreign tasks in the channel", async () => {
    await postJob(team, spec);
    await team.tasks.create(JOBS_CHANNEL, { text: "someone else's task", labels: { kiln: "job" } });
    const jobs = await listJobs(team);
    expect(jobs.map((job) => job.title)).toEqual([spec.title]);
  });

  it("reads a job's log", async () => {
    const job = await postJob(team, spec);
    await worker.reply(job.id, "cloned, running claude");
    const { log } = await readJob(team, job.id);
    expect(log).toEqual([expect.objectContaining({ by: "claude-1", text: "cloned, running claude" })]);
  });

  it("reports 1-based queue positions matching launch order (kept work, newest bump, priority, oldest)", async () => {
    const plain = await postJob(team, { ...spec, title: "Plain" });
    const prio = await postJob(team, { ...spec, title: "Priority", priority: true });
    const bumped1 = await postJob(team, { ...spec, title: "Bumped first", priority: true });
    const bumped2 = await postJob(team, { ...spec, title: "Bumped second", priority: true });
    const kept = await postJob(team, { ...spec, title: "Kept" });
    await team.label(kept.id, { set: { resume: "ses-1" } });
    await prioritizeJob(team, bumped1.id, Date.parse("2026-12-08T10:00:00Z"));
    const bumpedView = await prioritizeJob(team, bumped2.id, Date.parse("2026-12-08T10:01:00Z"));
    expect(bumpedView.prioritizedAt).toBe("2026-12-08T10:01:00.000Z");

    const positions = await readyQueuePositions(team);
    expect(positions.get(kept.id)).toBe(1);
    expect(positions.get(bumped2.id)).toBe(2);
    expect(positions.get(bumped1.id)).toBe(3);
    expect(positions.get(prio.id)).toBe(4);
    expect(positions.get(plain.id)).toBe(5);
  });
});

describe("job dependencies and work item syncing", () => {
  it("keeps a dependent job waiting until its prerequisite completes, and supports steer, prioritize, and setJobNeeds", async () => {
    const first = await postJob(team, { ...spec, kind: "investigate", title: "Find root cause" });
    const second = await postJob(team, { ...spec, title: "Apply the fix" }, [], { needs: [first.id] });
    expect(second.state).toBe("waiting");
    expect(second.needs).toEqual([first.ref]);

    expect((await prioritizeJob(team, second.id)).priority).toBe(true);
    await steerJob(team, second.id, "also add a regression test", "next");

    const claim = await worker.tasks.claim(first.id);
    await claim.complete("Found the race in cache.ts");

    const afterComplete = (await readJob(team, second.id)).job;
    expect(afterComplete.state).toBe("ready");

    const third = await postJob(team, { ...spec, title: "Follow-up cleanup" }, [], { needs: [second.id] });
    expect(third.state).toBe("waiting");
    const canceled = await cancelJob(team, second.id, "superseded");
    expect(canceled.dependents).toEqual([third.ref]);

    const freed = await setJobNeeds(team, third.id, []);
    expect(freed.state).toBe("ready");
    expect(freed.needs).toEqual([]);
  });

  it("records a settled job and its pull requests on its linked work item and names the work item in the update", async () => {
    const work = await createWork(team, {
      title: "Seasonal theme",
      goal: "Ship snow and toggle",
      repo: "web",
    });
    const job = await postJob(team, { ...spec, work: work.id });
    const claim = await worker.tasks.claim(job.id);
    await worker.reply(job.id, "Added snow and verified tests.");
    await claim.complete("Draft PR: https://github.com/acme/web/pull/77");
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });

    const messages: string[] = [];
    await sweepReports(team, async (_origin, message) => messages.push(message));
    expect(messages[0]).toContain(`Work item: #${work.ref}`);

    const { work: updated, log } = await readWork(team, work.id);
    expect(updated.jobs).toEqual([job.ref]);
    expect(updated.prs).toEqual(["acme/web#77"]);
    expect(log.some((entry) => entry.text.includes("acme/web/pull/77"))).toBe(true);
  });
});

describe("cancelJob", () => {
  it("cancels and clears a pending report so nothing is relayed", async () => {
    const job = await postJob(team, spec);
    await team.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    const canceled = await cancelJob(team, job.id, "not needed");
    expect(canceled.state).toBe("canceled");
    const delivered: string[] = [];
    await sweepReports(team, async (_origin, _message, key) => delivered.push(key));
    expect(delivered).toEqual([]);
  });
});

describe("answerJob", () => {
  it("refuses a job that asked nothing", async () => {
    const job = await postJob(team, spec);
    await expect(answerJob(team, job.id, "red")).rejects.toThrow(/not waiting for an answer/);
  });

  it("passes the answer on and returns the job to the queue", async () => {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    await claim.block("Which color?", { kind: "needs_input" });
    const answered = await answerJob(team, job.id, "Red and green.");
    expect(answered.state).toBe("ready");
    const { log } = await readJob(team, job.id);
    expect(log.at(-1)?.text).toContain("Red and green.");
    expect((await claimAs(worker)).task.id).toBe(job.id);
  });
});

describe("steerJob", () => {
  it("posts new instructions to a running job as a reply labeled with when to act on them", async () => {
    const job = await postJob(team, spec);
    await claimAs(worker);
    const steered = await steerJob(team, job.id, "Use red and green.", "now");
    expect(steered.state).toBe("claimed");
    const { replies } = await team.thread(job.id, { limit: 100 });
    expect(replies.at(-1)).toMatchObject({
      text: "Steer from Slack:\n\nUse red and green.",
      labels: { [STEER_LABEL]: "now" },
    });
    expect((await team.thread(job.id, { limit: 1 })).message.labels).not.toHaveProperty(STEER_LABEL);
  });

  it("steers a queued job, which reads it when it starts", async () => {
    const job = await postJob(team, spec);
    expect((await steerJob(team, job.id, "Keep it subtle.", "next")).state).toBe("ready");
  });

  it("sends a job waiting on its question to answer_job, and refuses a finished one", async () => {
    const asked = await postJob(team, spec);
    await (await claimAs(worker)).block("Red or green?", { kind: "needs_input" });
    await expect(steerJob(team, asked.id, "Red.", "next")).rejects.toThrow(/answer_job/);
    const done = await postJob(team, spec);
    await (await claimAs(worker)).complete("No changes made.");
    await expect(steerJob(team, done.id, "More snow.", "next")).rejects.toThrow(/is completed/);
  });
});

describe("sweepReports", () => {
  it("delivers each settled job once, to its thread, then clears the label", async () => {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    await worker.reply(job.id, "**Done.** Draft PR: https://github.com/x/y/pull/1\n\nAdded snow.");
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await claim.complete("Draft PR: https://github.com/x/y/pull/1");

    const sent: { origin: unknown; message: string; key: string }[] = [];
    const first = await sweepReports(team, async (origin, message, key) =>
      sent.push({ origin, message, key }),
    );
    expect(first.delivered).toEqual([job.id]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.origin).toEqual(spec.origin);
    expect(sent[0]?.message).toContain("is completed");
    expect(sent[0]?.message).toContain("https://github.com/x/y/pull/1");
    expect(sent[0]?.message).toContain("Added snow.");
    expect(sent[0]?.key).toBe(`job:${job.id}:completed:1`);

    const second = await sweepReports(team, async () => sent.push({ origin: null, message: "", key: "" }));
    expect(second.delivered).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("delivers a report and starts watching on a job already holding as many labels as the board takes", async () => {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    await worker.reply(job.id, "**Done.** Draft PR: https://github.com/x/y/pull/1");
    const held = Object.keys((await team.thread(job.id, { limit: 1 })).message.labels).filter(
      (name) => !name.startsWith("board."),
    );
    const room = MAX_JOB_LABELS - held.length - 1;
    await worker.label(job.id, {
      set: {
        ...Object.fromEntries(Array.from({ length: room }, (_, index) => [`filler-${index}`, "x"])),
        [REPORT_LABEL]: REPORT_PENDING,
      },
    });
    await claim.complete("Draft PR: https://github.com/x/y/pull/1");

    const result = await sweepReports(team, async () => {});
    expect(result).toMatchObject({ delivered: [job.id], failed: [] });
    const { labels } = (await team.thread(job.id, { limit: 1 })).message;
    expect(labels).not.toHaveProperty(REPORT_LABEL);
    expect(labels).toHaveProperty(WATCH_LABEL);
  });

  it("keeps the worker's files before the agent's message, and names them as unposted", async () => {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    const shot = await worker.upload({ data: new Uint8Array([1, 2, 3]), name: "home.png" });
    await worker.reply(job.id, { text: "**Done.** Screenshot attached.", attachments: [shot] });
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await claim.complete("Screenshot attached.");

    const events: string[] = [];
    await sweepReports(
      team,
      async (_origin, message) => events.push(`message: ${message}`),
      async (kept, file) => events.push(`file ${file.name} [${[...file.bytes].join(",")}] of ${kept.id}`),
    );
    expect(events[0]).toBe(`file home.png [1,2,3] of ${job.id}`);
    expect(events[1]).toContain(`saved in your drive under jobs/${job.id}/ and not posted: home.png`);
  });

  it("keeps the files of a job with no Slack thread, and tells no one", async () => {
    const job = await postJob(team, { ...spec, origin: undefined });
    const claim = await claimAs(worker);
    const log = await worker.upload({ data: new Uint8Array([7]), name: "run.log" });
    await worker.reply(job.id, { text: "**Done.**", attachments: [log] });
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await claim.complete("Done.");

    const kept: string[] = [];
    const messages: string[] = [];
    const result = await sweepReports(
      team,
      async (_origin, message) => messages.push(message),
      async (keptJob, file) => kept.push(`${keptJob.id}/${file.name}`),
    );
    expect(kept).toEqual([`${job.id}/run.log`]);
    expect(messages).toEqual([]);
    expect(result.delivered).toEqual([job.id]);
  });

  it("keeps the label when delivery fails, so the next sweep retries", async () => {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await claim.fail("claude exited 1");

    const failed = await sweepReports(team, async () => {
      throw new Error("slack is down");
    });
    expect(failed.failed).toEqual([{ id: job.id, error: "slack is down" }]);

    const keys: string[] = [];
    const retried = await sweepReports(team, async (_origin, _message, key) => keys.push(key));
    expect(retried.delivered).toEqual([job.id]);
    expect(keys).toEqual([`job:${job.id}:failed:1`]);
  });

  it("skips a job whose label outlived its claim until it settles again", async () => {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await claim.release();
    const result = await sweepReports(team, async () => {
      throw new Error("must not deliver");
    });
    expect(result).toEqual({ delivered: [], skipped: [job.id], failed: [] });
  });

  it("drops the label from a job canceled while its worker settled it, and from tasks it can't read", async () => {
    const job = await postJob(team, spec);
    await claimAs(worker);
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await team.tasks.cancel(job.id, "not needed");
    const old = await team.tasks.create(JOBS_CHANNEL, {
      text: "## Old\n\nfrom before a rename",
      labels: { other: "job", [REPORT_LABEL]: REPORT_PENDING },
    });

    const result = await sweepReports(team, async () => {
      throw new Error("must not deliver");
    });
    expect(result.skipped.sort()).toEqual([job.id, old.task.id].sort());
    expect(result.failed).toEqual([]);
    const again = await sweepReports(team, async () => {
      throw new Error("must not deliver");
    });
    expect(again).toEqual({ delivered: [], skipped: [], failed: [] });
  });

  it("clears a job that has nowhere to report", async () => {
    const job = await postJob(team, { ...spec, origin: undefined });
    const claim = await claimAs(worker);
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await claim.complete("done");
    let calls = 0;
    const result = await sweepReports(team, async () => calls++);
    expect(result.delivered).toEqual([job.id]);
    expect(calls).toBe(0);
  });
});

describe("resumeAfterSecrets", () => {
  async function pausedJob() {
    const job = await postJob(team, spec);
    const claim = await worker.tasks.claim(job.id, { lease: 60 });
    await team.label(job.id, {
      set: { needs_secrets: "LINEAR_API_KEY,DATABASE_URL", [REPORT_LABEL]: REPORT_PENDING },
    });
    await claim.block("Set LINEAR_API_KEY, DATABASE_URL", { kind: "needs_secret" });
    return job;
  }

  it("keeps the job paused while the repo still lacks one of its secrets", async () => {
    const job = await pausedJob();
    expect(await resumeAfterSecrets(team, job.id, ["LINEAR_API_KEY"])).toEqual({
      resumed: false,
      missing: ["DATABASE_URL"],
    });
    expect((await team.thread(job.id, { limit: 1 })).message.task?.state).toBe("blocked");
  });

  it("resumes the job once the repo has them all, with nothing left to report", async () => {
    const job = await pausedJob();
    expect(await resumeAfterSecrets(team, job.id, ["DATABASE_URL", "LINEAR_API_KEY", "OTHER"])).toEqual({
      resumed: true,
      missing: [],
    });
    const { message } = await team.thread(job.id, { limit: 1 });
    expect(message.task?.state).toBe("ready");
    expect(message.labels.needs_secrets).toBeUndefined();
    expect(message.labels[REPORT_LABEL]).toBeUndefined();
  });

  it("leaves a job that isn't paused for secrets alone", async () => {
    const job = await postJob(team, spec);
    expect(await resumeAfterSecrets(team, job.id, ["LINEAR_API_KEY"])).toBeUndefined();
  });
});

describe("reportMessage", () => {
  const job = {
    id: "7",
    ref: "7",
    state: "blocked",
    title: "t",
    repo: "r",
    kind: "change",
    runsOn: "claude opus/high",
    machine: "small" as const,
    heldBy: null,
    result: null,
    reason: null,
    question: "Which color?",
    createdAt: "",
    origin: undefined,
    secretsNeeded: null,
    waitingForInference: false,
    workKept: false,
    keptUntil: null,
    priority: false,
    secrets: "none" as const,
    startError: null,
    needs: [],
  };

  it("tells the agent to relay a question and how to answer it", () => {
    const message = reportMessage(job, "");
    expect(message).toContain("The worker asks: Which color?");
    expect(message).toContain("answer_job");
  });

  it("tells the agent to ask for each missing secret in the job's group, with the job, and that saving resumes it", () => {
    const message = reportMessage({ ...job, secrets: "staging", secretsNeeded: ["LINEAR_API_KEY"] }, "");
    expect(message).toContain("paused until r's staging secrets have: LINEAR_API_KEY");
    expect(message).toContain('request_secret for each one, in group staging, with job "#7"');
    expect(message).not.toContain("answer_job");
  });

  it("tells the agent a job with no secrets can't be resumed by saving one", () => {
    const message = reportMessage({ ...job, secretsNeeded: ["LINEAR_API_KEY"] }, "");
    expect(message).toContain("It runs with no secrets, so saving one can't resume it");
    expect(message).toContain("start it again with that group");
  });

  it("tells the agent a job that ran out of memory needs a new job on a bigger machine, not a retry", () => {
    const failed = { ...job, state: "failed", question: null };
    const reason = `${OUT_OF_MEMORY} (2 processes killed): claude exited 137`;
    const message = reportMessage({ ...failed, reason }, "");
    expect(message).toContain(`Reason: ${reason}`);
    expect(message).toContain("Its machine was small (2 vCPU, 4 GiB)");
    expect(message).toContain("retry_job would run out of memory again");
    expect(message).toContain("start_job with machine medium");
    const largest = reportMessage({ ...failed, reason, machine: "medium" }, "");
    expect(largest).toContain("Its machine was medium (4 vCPU, 8 GiB), the largest kiln launches");
    expect(largest).not.toContain("start_job");
    for (const other of [
      reportMessage({ ...failed, reason: "claude exited 3" }, ""),
      reportMessage({ ...job, state: "completed", question: null, reason }, ""),
    ])
      expect(other).not.toContain("Its machine was");
  });

  it("clips a long report", () => {
    const message = reportMessage({ ...job, state: "completed", question: null }, "x".repeat(10_000));
    expect(message).toContain("[report clipped]");
    expect(message.length).toBeLessThan(7_000);
  });

  it("points a clipped report to the whole one in the drive when the worker attached it", () => {
    const message = reportMessage({ ...job, state: "completed", question: null }, "x".repeat(10_000), [
      FULL_REPORT_FILE,
    ]);
    expect(message).toContain(`The worker returned 1 file, saved in your drive under jobs/${job.ref}/`);
    expect(message).toContain(
      `[report clipped: the whole report is in your drive at jobs/${job.ref}/full-report.md]`,
    );
  });

  it("warns when the worker's message mentions .kiln/artifacts but no artifact files arrived", () => {
    const message = reportMessage(
      { ...job, state: "completed", question: null },
      "Saved screenshots in .kiln/artifacts/demo.png.",
      [],
    );
    expect(message).toContain("No artifact files were collected from `.kiln/artifacts/`");
    expect(message).toContain(`0 files saved under jobs/${job.ref}/`);
  });
});

describe("resolveJobId", () => {
  it("finds a job by its short reference, with or without #, and passes a full ID through", async () => {
    const job = await postJob(team, spec);
    expect(job.ref).toMatch(/^[0-9a-f]{8}$|^\d+$/);
    expect(await resolveJobId(team, `#${job.ref}`)).toBe(job.id);
    expect(await resolveJobId(team, job.ref)).toBe(job.id);
    expect(await resolveJobId(team, "msg_whatever_1")).toBe("msg_whatever_1");
    await expect(resolveJobId(team, "#deadbeef")).rejects.toThrow(/no job #deadbeef/);
  });

  it("finds a job past the first page of the board's oldest-first list", async () => {
    let last = await postJob(team, spec);
    for (let i = 0; i < JOB_PAGE; i++) last = await postJob(team, spec);
    expect(await resolveJobId(team, `#${last.ref}`)).toBe(last.id);
  });
});

describe("a report whose turn failed", () => {
  async function settledJob() {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    await worker.reply(job.id, "**Done.** Added snow.");
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await claim.complete("Added snow.");
    return job;
  }

  it("goes back in the outbox, waits out its backoff, then is handed over again under a new key", async () => {
    const job = await settledJob();
    const keys: string[] = [];
    const deliver = async (_origin: unknown, _message: string, key: string, jobId: string) => {
      expect(jobId).toBe(job.id);
      keys.push(key);
    };
    const t0 = Date.parse("2026-11-22T22:00:00Z");
    await sweepReports(team, deliver, undefined, t0);
    expect(await retryReport(team, job.id, t0)).toBe("retrying");
    const { message } = await team.thread(job.id, { limit: 1 });
    expect(message.labels).toMatchObject({
      [REPORT_LABEL]: REPORT_PENDING,
      [REPORT_RETRY_LABEL]: "1",
      [REPORT_AFTER_LABEL]: "2026-11-22T22:01:00.000Z",
    });

    const early = await sweepReports(team, deliver, undefined, t0 + 30_000);
    expect(early.skipped).toEqual([job.id]);
    const due = await sweepReports(team, deliver, undefined, t0 + 60_000);
    expect(due.delivered).toEqual([job.id]);
    expect(keys).toEqual([`job:${job.id}:completed:1`, `job:${job.id}:completed:1:retry1`]);
  });

  it("backs off 1, 2, 4, 8, 16, then 30 minutes, and gives up after a day of tries", async () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((retry) => reportBackoffMs(retry) / 60_000)).toEqual([
      1, 2, 4, 8, 16, 30, 30,
    ]);
    const job = await settledJob();
    await team.label(job.id, { set: { [REPORT_RETRY_LABEL]: String(MAX_REPORT_RETRIES) } });
    expect(await retryReport(team, job.id)).toBe("gave_up");
  });
});

describe("retrying a failed job", () => {
  it("runs it again in place, as it was, with the last run's report and failed starts cleared", async () => {
    const job = await postJob(team, spec, [{ name: "logo.svg", bytes: new Uint8Array([1]) }]);
    const claim = await claimAs(worker);
    await worker.reply(job.id, "**Failed:** claude exited 1: API Error: Request rejected (429)");
    await worker.label(job.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await claim.fail("claude exited 1: API Error: Request rejected (429)");
    await team.label(job.id, { set: { [FAILED_STARTS_LABEL]: "2", [REPORT_RETRY_LABEL]: "3" } });

    const retried = await retryJob(team, job.id);
    expect(retried).toMatchObject({ id: job.id, state: "ready", runsOn: "claude opus/high" });
    const { message } = await team.thread(job.id, { limit: 1 });
    for (const label of [REPORT_LABEL, REPORT_RETRY_LABEL, FAILED_STARTS_LABEL]) {
      expect(message.labels[label]).toBeUndefined();
    }
    const { brief, files } = await readJob(team, job.id);
    expect(brief).toBe(spec.brief);
    expect(files).toEqual(["logo.svg"]);
  });

  it("refuses a job that hasn't failed, before asking for a new thread", async () => {
    const job = await postJob(team, spec);
    let asked = false;
    const reportTo = async () => {
      asked = true;
      return { channelId: "C0GUACA", threadTs: "1795400000.000200" };
    };
    await expect(retryJob(team, job.id, reportTo)).rejects.toThrow(
      /only a failed job can be retried; #.+ is ready/,
    );
    expect(asked).toBe(false);
  });

  it("reports to a new thread from now on when given one", async () => {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    await claim.fail("boom");
    const retried = await retryJob(team, job.id, async () => ({
      channelId: "C0GUACA",
      threadTs: "1795400000.000200",
    }));
    expect(retried.origin).toMatchObject({ channelId: "C0GUACA", threadTs: "1795400000.000200" });
  });
});

describe("jobs waiting for inference", () => {
  it("won't take an answer for a job that waits for the endpoint, not a person", async () => {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    await claim.block("Waiting for inference: rate limited until about 01:30", { kind: INFERENCE_KIND });
    const view = (await readJob(team, job.id)).job;
    expect(view).toMatchObject({ state: "blocked", waitingForInference: true, workKept: false });
    await expect(answerJob(team, job.id, "go on")).rejects.toThrow(/waits for inference, not for an answer/);
  });

  it("says whether a failed job's work is kept, and a retry keeps it while clearing its expiry", async () => {
    const job = await postJob(team, spec);
    const claim = await claimAs(worker);
    await claim.fail("claude timed out after 180m");
    await team.label(job.id, {
      set: { [RESUME_LABEL]: "ses-1", [KEPT_UNTIL_LABEL]: "2026-11-25T00:00:00.000Z" },
    });
    expect((await readJob(team, job.id)).job).toMatchObject({
      workKept: true,
      keptUntil: "2026-11-25T00:00:00.000Z",
    });
    const retried = await retryJob(team, job.id);
    expect(retried).toMatchObject({ state: "ready", workKept: true, keptUntil: null });
  });
});
