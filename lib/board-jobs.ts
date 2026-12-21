/**
 * Board operations on jobs, shared by the agent's tools and its report sweep.
 * Every function takes the board handle, so tests run them on a local board.
 */

import { type Board, BoardError, type MessageView } from "@vercel/board";
import {
  answerWaitMinutes,
  defaultMachine,
  describeMachine,
  MACHINE_SIZES,
  type MachineSize,
} from "./config.ts";
import type { JobFile } from "./job-files.ts";
import {
  artifactPath,
  clipBriefForBoard,
  compareQueuedJobs,
  decodeJob,
  describeSelection,
  encodeJob,
  encodePriorityTop,
  FAILED_STARTS_LABEL,
  FULL_BRIEF_FILE,
  FULL_REPORT_FILE,
  hasPriority,
  INFERENCE_KIND,
  JOBS_CHANNEL,
  JobError,
  type JobSpec,
  jobRef,
  KEPT_UNTIL_LABEL,
  MAX_JOB_FILES,
  MAX_JOB_NEEDS,
  maxInlineBriefChars,
  NEEDS_SECRETS_LABEL,
  OUT_OF_MEMORY,
  PRIORITY_LABEL,
  prioritizedAtOf,
  REPORT_INLINE_CHARS,
  REPORT_LABEL,
  REPORT_PENDING,
  RESUME_LABEL,
  type SlackOrigin,
  STEER_LABEL,
  STEER_PREFIX,
  type SteerWhen,
  type SwarmRole,
} from "./jobs.ts";
import { failedStartsOf } from "./machines.ts";
import { pullKey, pullRequestsIn, startWatching, WATCH_LABEL } from "./pull-watch.ts";
import type { JobSecrets } from "./secrets.ts";
import { decodeUsageLabel, USAGE_REPLY_LABEL, type UsageSummary } from "./usage.ts";
import { recordWorkJobSettled } from "./work.ts";

export interface JobView {
  /** The board's ID, for board operations. Show people `ref`. */
  readonly id: string;
  /** The short reference people and the model use: #b799fe5c. */
  readonly ref: string;
  readonly state: string;
  readonly title: string;
  readonly repo: string;
  readonly kind: string;
  readonly runsOn: string;
  /** The size of its machine (lib/config.ts, machineSizes). */
  readonly machine: MachineSize;
  readonly heldBy: string | null;
  readonly result: string | null;
  readonly reason: string | null;
  readonly question: string | null;
  readonly createdAt: string;
  readonly origin: SlackOrigin | undefined;
  /** The repo secrets it is paused for, if it is paused for secrets. */
  readonly secretsNeeded: readonly string[] | null;
  /** Whether it waits for the inference endpoint, not for a person: it continues on its own. */
  readonly waitingForInference: boolean;
  /** Whether its machine holds its work, so its next run continues where the last one stopped. */
  readonly workKept: boolean;
  /** Until when a failed job's work is kept for retry_job. */
  readonly keptUntil: string | null;
  /** Whether it starts before older queued jobs. */
  readonly priority: boolean;
  /** When `prioritize_job` bumped this job to the front of the queue, if it was bumped. */
  readonly prioritizedAt?: string | null;
  /** The secret group its machine gets. */
  readonly secrets: JobSecrets;
  /** What the last machine that failed to start its worker said, while it waits for another. */
  readonly startError: string | null;
  /** Short references of prerequisite jobs this job waits on, when any. */
  readonly needs: readonly string[];
  /** Short reference of the durable work item (lib/work.ts) this job belongs to, when any. */
  readonly work?: string | undefined;
  /** Short reference of the swarm (lib/swarms.ts) this job belongs to, when any. */
  readonly swarm?: string | undefined;
  /** Unit key inside the swarm, when any. */
  readonly unit?: string | undefined;
  /** Role inside the swarm (`worker` or `verifier`), when any. */
  readonly role?: SwarmRole | undefined;
  /** Wave number inside the swarm, when any. */
  readonly wave?: number | undefined;
  /** Whether this job runs as a blind verifier. */
  readonly blind?: boolean | undefined;
}

export function viewJob(root: MessageView): JobView {
  const spec = decodeJob(root);
  const task = root.task;
  return {
    id: root.id,
    ref: jobRef(root.id),
    state: task?.state ?? "unknown",
    title: spec.title,
    repo: spec.repo,
    kind: spec.kind,
    runsOn: describeSelection(spec),
    machine: spec.machine ?? defaultMachine,
    heldBy: task?.claim?.actor ?? null,
    result: task?.result ?? null,
    reason: task?.reason ?? null,
    question: task?.blocked?.reason ?? null,
    createdAt: root.createdAt,
    origin: spec.origin,
    secretsNeeded: root.labels[NEEDS_SECRETS_LABEL]?.split(",").filter(Boolean) ?? null,
    waitingForInference: task?.state === "blocked" && task.blocked?.kind === INFERENCE_KIND,
    workKept: root.labels[RESUME_LABEL] !== undefined,
    keptUntil: root.labels[KEPT_UNTIL_LABEL] ?? null,
    priority: hasPriority(root.labels),
    ...(prioritizedAtOf(root.labels) ? { prioritizedAt: prioritizedAtOf(root.labels) } : {}),
    secrets: spec.secrets ?? "none",
    startError: failedStartsOf(root.labels).error ?? null,
    needs: (task?.needs ?? []).map(jobRef),
    ...(spec.work ? { work: jobRef(spec.work) } : {}),
    ...(spec.swarm ? { swarm: jobRef(spec.swarm) } : {}),
    ...(spec.unit ? { unit: spec.unit } : {}),
    ...(spec.role ? { role: spec.role } : {}),
    ...(spec.wave !== undefined ? { wave: spec.wave } : {}),
    ...(spec.blind ? { blind: true } : {}),
  };
}

/**
 * Posts a job to the board and returns it, with the board's own message for whoever launches its
 * machine. Its files are uploaded first and attached to the task, where the worker finds them.
 */
export async function postJob(
  team: Board,
  spec: JobSpec,
  files: readonly JobFile[] = [],
  options: { readonly needs?: readonly string[] } = {},
): Promise<JobView & { readonly message: MessageView }> {
  const needs = [...new Set((options.needs ?? []).map((id) => id.trim()).filter(Boolean))];
  if (needs.length > MAX_JOB_NEEDS)
    throw new JobError(`a job may wait on at most ${MAX_JOB_NEEDS} prerequisites`);
  const fullBrief = spec.brief.trim();
  const allFiles: JobFile[] = [...files];
  let jobSpec = spec;
  if (fullBrief) {
    const maxBrief = maxInlineBriefChars(spec);
    if (
      fullBrief.length > maxBrief &&
      allFiles.length < MAX_JOB_FILES &&
      !allFiles.some((file) => file.name === FULL_BRIEF_FILE)
    ) {
      const suffix = `\n\n[Full brief attached as ${FULL_BRIEF_FILE} (${fullBrief.length.toLocaleString("en-US")} chars).]`;
      jobSpec = { ...spec, brief: clipBriefForBoard(fullBrief, maxBrief, suffix) };
      allFiles.push({
        name: FULL_BRIEF_FILE,
        bytes: new Uint8Array(new TextEncoder().encode(fullBrief)),
      });
    }
  }
  const { text, labels } = encodeJob(jobSpec);
  const attachments = [];
  for (const file of allFiles) attachments.push(await team.upload({ data: file.bytes, name: file.name }));
  try {
    const { task } = await team.tasks.create(JOBS_CHANNEL, {
      text,
      labels,
      ...(attachments.length ? { attachments } : {}),
      ...(needs.length ? { needs } : {}),
    });
    return { ...viewJob(task), message: task };
  } catch (error) {
    if (error instanceof BoardError && error.code === "invalid_needs") {
      throw new JobError(`invalid job dependency: ${error.message}`);
    }
    throw error;
  }
}

/** Replaces which prerequisite jobs an unclaimed, unfinished job waits on. */
export async function setJobNeeds(team: Board, id: string, needs: readonly string[]): Promise<JobView> {
  const unique = [...new Set(needs.map((need) => need.trim()).filter(Boolean))];
  if (unique.length > MAX_JOB_NEEDS)
    throw new JobError(`a job may wait on at most ${MAX_JOB_NEEDS} prerequisites`);
  try {
    return viewJob(await team.tasks.needs(id, unique));
  } catch (error) {
    if (error instanceof BoardError) throw new JobError(error.message);
    throw error;
  }
}

export type JobStateFilter = NonNullable<NonNullable<Parameters<Board["tasks"]["list"]>[0]>["state"]>;

export async function listJobs(
  team: Board,
  query: { readonly state?: JobStateFilter; readonly limit?: number } = {},
): Promise<JobView[]> {
  const { tasks } = await team.tasks.list({
    channel: JOBS_CHANNEL,
    state: query.state ?? "open",
    label: { kiln: "job" },
    limit: query.limit ?? 20,
    latest: true,
  });
  return tasks.flatMap(({ message }) => {
    try {
      return [viewJob(message)];
    } catch {
      return [];
    }
  });
}

export interface JobLogEntry {
  readonly by: string;
  readonly at: string;
  readonly text: string;
}

/**
 * The board ID for a job someone named: its short reference (b799fe5c or #b799fe5c), or its full ID.
 * Models mangle long IDs when they copy them; an eight-character reference survives.
 */
/** Jobs per board read when looking one up by reference. */
export const JOB_PAGE = 200;

export async function resolveJobId(team: Board, named: string): Promise<string> {
  const ref = named.trim().replace(/^#/, "");
  if (ref.startsWith("msg_")) return ref;
  const matches: string[] = [];
  /*
   * Every job, a page at a time: the board answers oldest first, so one page
   * misses every job after its first JOB_PAGE.
   */
  for (let after: string | undefined; ; ) {
    const page = await team.tasks.list({
      channel: JOBS_CHANNEL,
      state: "all",
      label: { kiln: "job" },
      limit: JOB_PAGE,
      ...(after ? { after } : {}),
    });
    for (const { message } of page.tasks)
      if (jobRef(message.id) === ref.toLowerCase()) matches.push(message.id);
    if (page.tasks.length < JOB_PAGE || !page.cursor || page.cursor === after) break;
    after = page.cursor;
  }
  if (matches.length === 0) throw new JobError(`no job #${ref}; list_jobs shows the recent ones`);
  if (matches.length > 1) throw new JobError(`#${ref} matches ${matches.length} jobs; name it in full`);
  return matches[0] as string;
}

export async function readJob(
  team: Board,
  id: string,
): Promise<{ job: JobView; brief: string; files: string[]; log: JobLogEntry[] }> {
  const thread = await team.thread(id, { limit: 100 });
  const job = viewJob(thread.message);
  const { brief } = decodeJob(thread.message);
  const files = thread.message.attachments.map((file) => file.name);
  const log = thread.replies.map((reply) => ({
    by: reply.author?.name ?? reply.author?.handle ?? "unknown",
    at: reply.createdAt,
    text: reply.text,
  }));
  return { job, brief, files, log };
}

export async function cancelJob(
  team: Board,
  id: string,
  reason: string,
): Promise<JobView & { readonly dependents?: readonly string[] }> {
  await team.tasks.cancel(id, reason);
  await team.label(id, { unset: [...REPORT_LABELS] });
  const [{ message }, waiting] = await Promise.all([
    team.thread(id, { limit: 1 }),
    team.tasks.list({ channel: JOBS_CHANNEL, state: "waiting", needs: id, limit: 50 }),
  ]);
  const dependents = waiting.tasks.map(({ message: dep }) => jobRef(dep.id));
  return { ...viewJob(message), ...(dependents.length ? { dependents } : {}) };
}

/**
 * Runs a failed job again, in place: the same brief, files, harness, model, and effort, under the same
 * reference. When its machine kept its work, the agent resumes that machine and the worker continues its
 * session; otherwise it starts over on a fresh clone and reads the job's thread, so it sees why the last
 * run failed. Clears what the last run left: its report and its count of failed starts. `reportTo`, called
 * once the job is known to be retryable, gives it a new thread to report to.
 */
export async function retryJob(
  team: Board,
  id: string,
  reportTo?: () => Promise<{ readonly channelId: string; readonly threadTs: string } | undefined>,
): Promise<JobView> {
  const { message } = await team.thread(id, { limit: 1 });
  const job = viewJob(message);
  if (job.state !== "failed") {
    throw new JobError(`only a failed job can be retried; #${job.ref} is ${job.state}`);
  }
  const thread = await reportTo?.();
  await team.label(id, {
    unset: [...REPORT_LABELS, FAILED_STARTS_LABEL, KEPT_UNTIL_LABEL],
    ...(thread ? { set: { slack: `${thread.channelId}/${thread.threadTs}` } } : {}),
  });
  return viewJob(await team.tasks.reopen(id));
}

/**
 * Moves a queued or waiting job to the front of the queue ahead of older queued and priority jobs: it takes
 * the next free slot once ready, after jobs continuing kept work.
 */
export async function prioritizeJob(team: Board, id: string, now: number = Date.now()): Promise<JobView> {
  const { message } = await team.thread(id, { limit: 1 });
  const job = viewJob(message);
  if (job.state !== "ready" && job.state !== "waiting") {
    throw new JobError(`only a queued or waiting job can move up; #${job.ref} is ${job.state}`);
  }
  const value = encodePriorityTop(now);
  await team.label(id, { set: { [PRIORITY_LABEL]: value } });
  return { ...job, priority: true, prioritizedAt: prioritizedAtOf({ [PRIORITY_LABEL]: value }) };
}

/**
 * 1-based queue position for each currently `ready` job in launch order (1 = next in line for a free slot).
 * Matches `reconcileMachines`'s ordering (kept work, then newest `prioritize_job` bump, then `priority: true`,
 * then oldest first).
 */
export async function readyQueuePositions(team: Board): Promise<Map<string, number>> {
  const { tasks } = await team.tasks.list({
    channel: JOBS_CHANNEL,
    state: "ready",
    label: { kiln: "job" },
    limit: 100,
  });
  const ordered = tasks
    .map(({ message }) => message)
    .filter((message) => {
      try {
        decodeJob(message);
        return true;
      } catch {
        return false;
      }
    })
    .sort((a, b) => compareQueuedJobs(a, b));
  return new Map(ordered.map((message, index) => [message.id, index + 1]));
}

/** Passes a person's answer to a blocked job and returns it to the queue. */
export async function answerJob(team: Board, id: string, answer: string): Promise<JobView> {
  const { message } = await team.thread(id, { limit: 1 });
  const job = viewJob(message);
  if (job.state !== "blocked") throw new JobError(`job #${id} is ${job.state}, not waiting for an answer`);
  if (job.waitingForInference) {
    throw new JobError(`job #${job.ref} waits for inference, not for an answer: it continues on its own`);
  }
  await team.reply(id, `Answer from Slack:\n\n${answer}`);
  await team.label(id, { unset: [...REPORT_LABELS] });
  await team.tasks.unblock(id);
  return { ...job, state: "ready", question: null };
}

/**
 * Gives a job new instructions without stopping it: a reply on its thread labeled STEER_LABEL with when to act
 * on them. A running job's worker finds it within STEER_POLL_MS; a queued one, or one paused for secrets or
 * inference, reads it with the rest of its thread when it starts or resumes. A job waiting for an answer takes
 * answer_job instead, and a finished one can't be steered.
 */
export async function steerJob(team: Board, id: string, message: string, when: SteerWhen): Promise<JobView> {
  const { message: root } = await team.thread(id, { limit: 1 });
  const job = viewJob(root);
  if (job.state === "blocked" && !job.waitingForInference && !job.secretsNeeded?.length) {
    throw new JobError(`#${job.ref} is waiting for an answer to its question: send this with answer_job`);
  }
  if (!["waiting", "ready", "claimed", "blocked"].includes(job.state)) {
    throw new JobError(`#${job.ref} is ${job.state}: only a job that hasn't finished can be steered`);
  }
  await team.reply(id, { text: `${STEER_PREFIX}${message}`, labels: { [STEER_LABEL]: when } });
  return job;
}

const SETTLED_STATES = new Set(["completed", "failed", "blocked"]);

export type DeliverReport = (
  origin: SlackOrigin,
  message: string,
  idempotencyKey: string,
  jobId: string,
) => Promise<unknown>;

/** How many times a report whose turn failed was handed to the agent again, and when the next try may run. */
export const REPORT_RETRY_LABEL = "report-retry";
export const REPORT_AFTER_LABEL = "report-after";
/** A report's labels, cleared together whenever it is delivered or no longer due. */
export const REPORT_LABELS: readonly string[] = [REPORT_LABEL, REPORT_RETRY_LABEL, REPORT_AFTER_LABEL];
/** A day of retries at most: 1, 2, 4, 8, 16, then every 30 minutes. */
export const MAX_REPORT_RETRIES = 50;

export function reportBackoffMs(retry: number): number {
  return Math.min(2 ** (retry - 1), 30) * 60_000;
}

/**
 * Puts a report back in the outbox after the agent's turn on it failed, such as when inference is down, so
 * the next sweep after its backoff hands it over again. Gives up after MAX_REPORT_RETRIES.
 */
export async function retryReport(
  team: Board,
  id: string,
  now: number = Date.now(),
): Promise<"retrying" | "gave_up"> {
  const { message } = await team.thread(id, { limit: 1 });
  const retry = Number(message.labels[REPORT_RETRY_LABEL] ?? 0) + 1;
  if (retry > MAX_REPORT_RETRIES) return "gave_up";
  await team.label(id, {
    set: {
      [REPORT_LABEL]: REPORT_PENDING,
      [REPORT_RETRY_LABEL]: String(retry),
      [REPORT_AFTER_LABEL]: new Date(now + reportBackoffMs(retry)).toISOString(),
    },
  });
  return "retrying";
}

/**
 * Handles one file the worker attached to a settled job: the agent saves it in its drive under
 * jobFilesFolder(job.id). Nothing posts it; the agent shares one when someone needs to see it.
 */
export type KeepFile = (job: JobView, file: JobFile) => Promise<unknown>;

/** Where a job's returned files are saved in the agent's drive. */
export const jobFilesFolder = (id: string) => `jobs/${jobRef(id)}/`;

export interface SweepResult {
  readonly delivered: string[];
  readonly skipped: string[];
  readonly failed: { readonly id: string; readonly error: string }[];
}

export interface SwarmReportInput {
  readonly message: MessageView;
  readonly job: JobView;
  readonly spec: JobSpec;
  readonly lastText: string;
  readonly usage?: UsageSummary | undefined;
  readonly artifacts: readonly JobFile[];
  readonly now: number;
}

/**
 * Optional hook run when a settled job belongs to a swarm: updates the swarm ledger, mirrors unit
 * artifacts, enqueues blind verifiers, and optionally returns a coalesced digest message to send to
 * Slack instead of firing an individual turn per worker unit.
 */
export type HandleSwarmReport = (
  input: SwarmReportInput,
) => Promise<{ readonly digest?: { readonly message: string; readonly key: string } } | undefined>;

/**
 * Hands each job a worker settled to the Slack thread it came from, once.
 * Board is the outbox: a worker labels a settled job `report=pending`, and the
 * label is cleared only after the hand-off is accepted. A crash between the two
 * repeats the hand-off with the same idempotency key, which the session drops.
 */
export async function sweepReports(
  team: Board,
  deliver: DeliverReport,
  keep?: KeepFile,
  now: number = Date.now(),
  onSwarmSettled?: HandleSwarmReport,
): Promise<SweepResult> {
  const { tasks } = await team.tasks.list({
    channel: JOBS_CHANNEL,
    state: "all",
    label: { [REPORT_LABEL]: REPORT_PENDING },
    limit: 50,
  });
  const result: SweepResult = { delivered: [], skipped: [], failed: [] };

  for (const { message } of tasks) {
    const id = message.id;
    try {
      let job: JobView;
      let spec: JobSpec;
      try {
        spec = decodeJob(message);
        job = viewJob(message);
      } catch {
        await team.label(id, { unset: [...REPORT_LABELS] });
        result.skipped.push(id);
        continue;
      }
      if (job.state === "canceled") {
        await team.label(id, { unset: [...REPORT_LABELS] });
        result.skipped.push(id);
        continue;
      }
      if (!SETTLED_STATES.has(job.state)) {
        result.skipped.push(id);
        continue;
      }
      const after = message.labels[REPORT_AFTER_LABEL];
      if (after && Date.parse(after) > now) {
        result.skipped.push(id);
        continue;
      }
      const { replies } = await team.thread(id, { limit: 100 });
      const last = replies.at(-1);
      /*
       * Files first, so the agent can share them in its reply, and kept even for a job with no thread.
       * A retry of a failed hand-off keeps them again, at the same drive paths.
       */
      const kept: string[] = [];
      const downloaded: JobFile[] = [];
      for (const attachment of keep || (spec.swarm && onSwarmSettled) ? (last?.attachments ?? []) : []) {
        const response = await team.download(attachment.id);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const file: JobFile = { name: attachment.name, bytes };
        downloaded.push({ name: artifactPath(attachment.name), bytes });
        if (keep) {
          await keep(job, file);
          kept.push(artifactPath(attachment.name));
        }
      }
      const usage = decodeUsageLabel(last?.labels[USAGE_REPLY_LABEL]);
      if (spec.swarm && onSwarmSettled) {
        const swarmOutcome = await onSwarmSettled({
          message,
          job,
          spec,
          lastText: last?.text ?? "",
          ...(usage ? { usage } : {}),
          artifacts: downloaded,
          now,
        });
        /* Urgent blocks (worker question or missing secrets) deliver immediately; routine units coalesce into digests. */
        if (job.origin && job.state === "blocked") {
          const retry = Number(message.labels[REPORT_RETRY_LABEL] ?? 0);
          await deliver(
            job.origin,
            reportMessage(job, last?.text ?? "", kept),
            `job:${id}:${job.state}:${message.task?.epoch ?? 0}${retry ? `:retry${retry}` : ""}`,
            id,
          );
        } else if (job.origin && swarmOutcome?.digest) {
          await deliver(job.origin, swarmOutcome.digest.message, swarmOutcome.digest.key, id);
        }
      } else if (job.origin) {
        const retry = Number(message.labels[REPORT_RETRY_LABEL] ?? 0);
        await deliver(
          job.origin,
          reportMessage(job, last?.text ?? "", kept),
          `job:${id}:${job.state}:${message.task?.epoch ?? 0}${retry ? `:retry${retry}` : ""}`,
          id,
        );
      }
      const watch =
        job.origin && job.kind === "change" && job.state === "completed"
          ? startWatching(job.result, now)
          : undefined;
      await team.label(id, { unset: [...REPORT_LABELS], if: { [REPORT_LABEL]: REPORT_PENDING } });
      if (watch) await team.label(id, { set: { [WATCH_LABEL]: watch } });
      if (spec.work) {
        const prs = pullRequestsIn(job.result).map(pullKey);
        await recordWorkJobSettled(team, spec.work, job, prs).catch(() => {});
      }
      result.delivered.push(id);
    } catch (error) {
      result.failed.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

export function reportMessage(job: JobView, lastReport: string, files: readonly string[] = []): string {
  const lines = [
    "[job update from the worker pool, not from a person]",
    `Job #${job.ref} "${job.title}" on ${job.repo} (${job.runsOn}, ${job.kind}) is ${job.state}.`,
    ...(job.work ? [`Work item: #${job.work}`] : []),
  ];
  if (job.state === "blocked" && job.secretsNeeded?.length) {
    lines.push(
      `It is paused until ${job.repo}'s ${job.secrets} secrets have: ${job.secretsNeeded.join(", ")}.`,
    );
    if (job.question) lines.push(`The worker says: ${job.question}`);
    lines.push(
      job.secrets === "none"
        ? `It runs with no secrets, so saving one can't resume it. Ask which group the secret belongs in, have it saved there with request_secret (no job), then cancel this job and start it again with that group.`
        : `Call request_secret for each one, in group ${job.secrets}, with job "#${job.ref}". Saving the last one resumes the job on its own; nobody needs to say retry. Never ask for a value in the thread.`,
    );
  } else if (job.state === "blocked") {
    lines.push(`The worker asks: ${job.question ?? "(no question given)"}`);
    lines.push(
      `Relay the question here. When someone answers, pass the answer on with answer_job. For ${answerWaitMinutes} minutes after asking, the job waits on its machine and an answer continues it at once; after that it pauses and resumes on its machine when a slot is free.`,
    );
  } else {
    if (job.result) lines.push(`Result: ${job.result}`);
    if (job.reason) lines.push(`Reason: ${job.reason}`);
    if (job.state === "failed" && job.reason?.startsWith(OUT_OF_MEMORY)) {
      const bigger = MACHINE_SIZES[MACHINE_SIZES.indexOf(job.machine) + 1];
      lines.push(
        bigger
          ? `Its machine was ${describeMachine(job.machine)}, and a job keeps the machine it starts on: retry_job would run out of memory again. More memory takes a new job: start_job with machine ${bigger}, on its pull request if it opened one.`
          : `Its machine was ${describeMachine(job.machine)}, the largest kiln launches: the work has to use less memory, such as fewer builds or test workers at once.`,
      );
    }
    lines.push(
      "Tell this thread what came of it in a sentence or two, with the pull request link if there is one.",
    );
  }
  const artifactFiles = files.filter((file) => file !== FULL_REPORT_FILE);
  if (files.length > 0) {
    lines.push(
      `The worker returned ${files.length} ${files.length === 1 ? "file" : "files"}, saved in your drive under ${jobFilesFolder(job.id)} and not posted: ${files.join(", ")}. Each post notifies people: share one with drive_share only when it shows something they need to see, such as a screenshot of a change. Otherwise mention it or leave it out.`,
    );
  }
  if (
    job.state !== "blocked" &&
    artifactFiles.length === 0 &&
    /\.kiln\/artifacts\b/i.test(lastReport) &&
    !lastReport.includes("**Files not attached:**")
  ) {
    lines.push(
      files.length > 0
        ? "No artifact files were collected from `.kiln/artifacts/` beyond the full report."
        : `No artifact files were collected from \`.kiln/artifacts/\`, even though the worker's message mentions it (0 files saved under ${jobFilesFolder(job.id)}).`,
    );
  }
  const report = lastReport.trim();
  if (report) {
    const whole = files.includes(FULL_REPORT_FILE)
      ? `: the whole report is in your drive at ${jobFilesFolder(job.id)}${FULL_REPORT_FILE}`
      : "";
    const clipped =
      report.length > REPORT_INLINE_CHARS
        ? `${report.slice(0, REPORT_INLINE_CHARS)}\n[report clipped${whole}]`
        : report;
    lines.push("", "Worker's last message:", clipped);
  }
  return lines.join("\n");
}

/**
 * After someone saves a repo secret for a paused job: resumes the job if the repo now has every secret
 * it waits for. Returns what to tell the thread, or undefined when the job isn't paused for secrets.
 */
export async function resumeAfterSecrets(
  team: Board,
  id: string,
  repoSecrets: readonly string[],
): Promise<{ readonly resumed: boolean; readonly missing: readonly string[] } | undefined> {
  const { message } = await team.thread(id, { limit: 1 });
  const job = viewJob(message);
  if (job.state !== "blocked" || !job.secretsNeeded?.length) return undefined;
  const missing = job.secretsNeeded.filter((name) => !repoSecrets.includes(name));
  if (missing.length > 0) return { resumed: false, missing };
  await team.label(id, { unset: [NEEDS_SECRETS_LABEL, ...REPORT_LABELS] });
  await team.tasks.unblock(id);
  return { resumed: true, missing: [] };
}
