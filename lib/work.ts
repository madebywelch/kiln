/**
 * Durable work items ("efforts") that outlive any single job, pull request, machine, or Slack thread.
 * Each work item is a Vercel Board task in WORK_CHANNEL, labeled kiln=work:
 *
 * - Its root text holds its title, goal, and a fenced `kiln-work` JSON block with its structured state
 *   (decisions, next step, linked jobs, linked PRs, and optional Slack origin).
 * - Its Board task state tracks ready, waiting (on `needs` dependencies), blocked, completed, and canceled.
 * - Its thread replies form the durable timeline of jobs started/settled, pull requests merged/closed,
 *   decisions, and handoff notes.
 */

import { type Board, BoardError, type MessageView } from "@vercel/board";
import { jobRef } from "./jobs.ts";

export const WORK_CHANNEL = "work";
export const WORK_LABEL = { kiln: "work" } as const;
export const MAX_WORK_TITLE_CHARS = 120;
export const MAX_WORK_GOAL_CHARS = 5_000;
export const MAX_WORK_TEXT_CHARS = 10_000;
/** Board's `TaskNote` limit for task `result` / `reason` fields (1,000 chars); longer text is saved as a reply first. */
export const MAX_WORK_NOTE_CHARS = 1_000;
export const MAX_WORK_NEEDS = 20;
const WORK_PAGE = 200;
const LABEL_VALUE_BYTES = 256;
const MAX_EDIT_RETRIES = 3;

export class WorkError extends Error {
  override readonly name = "WorkError";
}

export interface WorkOrigin {
  readonly channelId: string;
  readonly threadTs?: string | undefined;
}

export interface WorkSpec {
  readonly title: string;
  readonly goal: string;
  readonly repo?: string | undefined;
  readonly decisions?: readonly string[] | undefined;
  readonly next?: string | undefined;
  readonly jobs?: readonly string[] | undefined;
  readonly prs?: readonly string[] | undefined;
  readonly slack?: WorkOrigin | undefined;
}

interface WorkMeta {
  readonly decisions?: readonly string[];
  readonly next?: string;
  readonly jobs?: readonly string[];
  readonly prs?: readonly string[];
  readonly slack?: WorkOrigin;
}

export interface WorkView {
  /** Full Board task ID, for Board calls. Show people `ref`. */
  readonly id: string;
  /** Short reference people and the model use, e.g. a1b2c3d4. */
  readonly ref: string;
  readonly state: string;
  readonly title: string;
  readonly goal: string;
  readonly repo?: string | undefined;
  /** Short references of prerequisite work items this item waits on. */
  readonly needs: readonly string[];
  readonly blockedReason: string | null;
  readonly blockedKind: string | null;
  readonly result: string | null;
  readonly reason: string | null;
  readonly decisions: readonly string[];
  readonly next: string | null;
  readonly jobs: readonly string[];
  readonly prs: readonly string[];
  readonly slack?: WorkOrigin | undefined;
  readonly createdAt: string;
  readonly revision: number;
}

export interface WorkLogEntry {
  readonly by: string;
  readonly at: string;
  readonly text: string;
}

export type WorkStateFilter = NonNullable<NonNullable<Parameters<Board["tasks"]["list"]>[0]>["state"]>;

const WORK_HEADING = /^## (.+)\n\n/;
const WORK_META_FENCE = /\n\n```kiln-work\n([^\n]+)\n```$/;

const normalizeRef = (value: string): string => jobRef(value.trim().replace(/^#/, "")).toLowerCase();

/** Normalizes a pull request URL or `owner/repo#12` into `owner/repo#12`, or trims other references as-is. */
export function normalizePullRef(value: string): string {
  const trimmed = value.trim();
  const url = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(trimmed);
  if (url) return `${url[1]}#${url[2]}`;
  return trimmed;
}

const uniqueNonEmpty = (
  items: readonly string[] | undefined,
  normalize: (v: string) => string = (v) => v.trim(),
) => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items ?? []) {
    const item = normalize(raw);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
};

export interface EncodedWork {
  readonly text: string;
  readonly labels: Record<string, string>;
}

export function encodeWork(spec: WorkSpec): EncodedWork {
  const title = spec.title.trim();
  const goal = spec.goal.trim();
  if (!title) throw new WorkError("a work item needs a title");
  if (/[\p{Cc}]/u.test(title)) throw new WorkError("title must be one line");
  if (title.length > MAX_WORK_TITLE_CHARS)
    throw new WorkError(`title is over ${MAX_WORK_TITLE_CHARS} characters`);
  if (!goal) throw new WorkError("a work item needs a goal");
  if (goal.length > MAX_WORK_GOAL_CHARS)
    throw new WorkError(`goal is over ${MAX_WORK_GOAL_CHARS} characters`);

  const labels: Record<string, string> = { ...WORK_LABEL };
  const repo = spec.repo?.trim();
  if (repo) {
    if (/[\p{Cc}]/u.test(repo)) throw new WorkError("repo must be one line");
    if (Buffer.byteLength(repo) > LABEL_VALUE_BYTES) throw new WorkError("repo is too long for a label");
    labels.repo = repo;
  }

  const decisions = uniqueNonEmpty(spec.decisions);
  const next = spec.next?.trim() || undefined;
  const jobs = uniqueNonEmpty(spec.jobs, normalizeRef);
  const prs = uniqueNonEmpty(spec.prs, normalizePullRef);
  const meta: WorkMeta = {
    ...(decisions.length ? { decisions } : {}),
    ...(next ? { next } : {}),
    ...(jobs.length ? { jobs } : {}),
    ...(prs.length ? { prs } : {}),
    ...(spec.slack ? { slack: spec.slack } : {}),
  };
  const text = `## ${title}\n\n${goal}\n\n\`\`\`kiln-work\n${JSON.stringify(meta)}\n\`\`\``;
  if (text.length > MAX_WORK_TEXT_CHARS)
    throw new WorkError(`work item exceeds ${MAX_WORK_TEXT_CHARS} characters; tighten the goal or decisions`);
  return { text, labels };
}

function parseWorkMeta(raw: string): Partial<WorkMeta> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkError("work metadata block is malformed JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorkError("work metadata block must be an object");
  }
  return parsed as Partial<WorkMeta>;
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];

export function decodeWork(root: {
  readonly text: string;
  readonly labels: Readonly<Record<string, string>>;
}): WorkSpec {
  if (root.labels.kiln !== "work") throw new WorkError("not a kiln work item (label kiln=work missing)");
  const fence = WORK_META_FENCE.exec(root.text);
  const meta = fence ? parseWorkMeta(fence[1] as string) : undefined;
  const withoutMeta = fence ? root.text.slice(0, fence.index) : root.text;
  const heading = WORK_HEADING.exec(withoutMeta);
  if (!heading?.[1]) throw new WorkError("the work item has no `## title` heading");
  const title = heading[1];
  const goal = withoutMeta.slice(heading[0].length).trim();
  const slackRaw = meta?.slack;
  const slack =
    slackRaw && typeof slackRaw === "object" && typeof slackRaw.channelId === "string" && slackRaw.channelId
      ? {
          channelId: slackRaw.channelId,
          ...(typeof slackRaw.threadTs === "string" && slackRaw.threadTs
            ? { threadTs: slackRaw.threadTs }
            : {}),
        }
      : undefined;
  return {
    title,
    goal,
    ...(root.labels.repo ? { repo: root.labels.repo } : {}),
    decisions: stringList(meta?.decisions),
    ...(typeof meta?.next === "string" && meta.next.trim() ? { next: meta.next.trim() } : {}),
    jobs: stringList(meta?.jobs),
    prs: stringList(meta?.prs),
    ...(slack ? { slack } : {}),
  };
}

export function viewWork(root: MessageView): WorkView {
  const spec = decodeWork(root);
  const task = root.task;
  return {
    id: root.id,
    ref: jobRef(root.id),
    state: task?.state ?? "unknown",
    title: spec.title,
    goal: spec.goal,
    ...(spec.repo ? { repo: spec.repo } : {}),
    needs: (task?.needs ?? []).map(jobRef),
    blockedReason: task?.blocked?.reason ?? null,
    blockedKind: task?.blocked?.kind ?? null,
    result: task?.result ?? null,
    reason: task?.reason ?? null,
    decisions: spec.decisions ?? [],
    next: spec.next ?? null,
    jobs: spec.jobs ?? [],
    prs: spec.prs ?? [],
    ...(spec.slack ? { slack: spec.slack } : {}),
    createdAt: root.createdAt,
    revision: root.revision,
  };
}

export async function resolveWorkId(team: Board, named: string): Promise<string> {
  const ref = named.trim().replace(/^#/, "");
  if (ref.startsWith("msg_")) return ref;
  const matches: string[] = [];
  for (let after: string | undefined; ; ) {
    const page = await team.tasks.list({
      channel: WORK_CHANNEL,
      state: "all",
      label: WORK_LABEL,
      limit: WORK_PAGE,
      ...(after ? { after } : {}),
    });
    for (const { message } of page.tasks)
      if (jobRef(message.id) === ref.toLowerCase()) matches.push(message.id);
    if (page.tasks.length < WORK_PAGE || !page.cursor || page.cursor === after) break;
    after = page.cursor;
  }
  if (matches.length === 0) throw new WorkError(`no work item #${ref}; list_work shows them`);
  if (matches.length > 1)
    throw new WorkError(`#${ref} matches ${matches.length} work items; name it in full`);
  return matches[0] as string;
}

export async function createWork(
  team: Board,
  spec: WorkSpec,
  options: { readonly needs?: readonly string[] } = {},
): Promise<WorkView> {
  const { text, labels } = encodeWork(spec);
  const needs = uniqueNonEmpty(options.needs);
  if (needs.length > MAX_WORK_NEEDS)
    throw new WorkError(`a work item may wait on at most ${MAX_WORK_NEEDS} prerequisites`);
  try {
    const { task } = await team.tasks.create(WORK_CHANNEL, {
      text,
      labels,
      ...(needs.length ? { needs } : {}),
    });
    return viewWork(task);
  } catch (error) {
    if (error instanceof BoardError && error.code === "invalid_needs") {
      throw new WorkError(`invalid dependency: ${error.message}`);
    }
    throw error;
  }
}

export async function listWork(
  team: Board,
  query: { readonly state?: WorkStateFilter; readonly repo?: string; readonly limit?: number } = {},
): Promise<WorkView[]> {
  const { tasks } = await team.tasks.list({
    channel: WORK_CHANNEL,
    state: query.state ?? "open",
    label: { ...WORK_LABEL, ...(query.repo ? { repo: query.repo } : {}) },
    limit: query.limit ?? 20,
    latest: true,
  });
  return tasks.flatMap(({ message }) => {
    try {
      return [viewWork(message)];
    } catch {
      return [];
    }
  });
}

export async function readWork(
  team: Board,
  id: string,
): Promise<{ readonly work: WorkView; readonly log: WorkLogEntry[] }> {
  const thread = await team.thread(id, { limit: 100 });
  const work = viewWork(thread.message);
  const log = thread.replies.map((reply) => ({
    by: reply.author?.name ?? reply.author?.handle ?? "unknown",
    at: reply.createdAt,
    text: reply.text,
  }));
  return { work, log };
}

/**
 * Updates a work item's root text using optimistic concurrency (`revision`), retrying on concurrent edits.
 * Returns the latest view without writing when `mutator` returns `null`.
 */
export async function editWorkSpec(
  team: Board,
  id: string,
  mutator: (current: WorkView) => WorkSpec | null,
): Promise<WorkView> {
  for (let attempt = 0; attempt < MAX_EDIT_RETRIES; attempt++) {
    const { message } = await team.thread(id, { limit: 1 });
    const current = viewWork(message);
    const nextSpec = mutator(current);
    if (nextSpec === null) return current;
    const { text } = encodeWork(nextSpec);
    try {
      await team.edit(id, text, { revision: message.revision });
      return viewWork((await team.thread(id, { limit: 1 })).message);
    } catch (error) {
      if (error instanceof BoardError && error.code === "revision_conflict" && attempt < MAX_EDIT_RETRIES - 1)
        continue;
      throw error;
    }
  }
  throw new WorkError(`couldn't update work item #${jobRef(id)} after ${MAX_EDIT_RETRIES} concurrent edits`);
}

export type WorkAction =
  | { readonly kind: "block"; readonly reason: string; readonly blockKind?: string | undefined }
  | { readonly kind: "unblock" }
  | { readonly kind: "complete"; readonly result: string }
  | { readonly kind: "cancel"; readonly reason: string };

export interface WorkPatch {
  readonly title?: string | undefined;
  readonly goal?: string | undefined;
  readonly decisions?: readonly string[] | undefined;
  readonly addDecisions?: readonly string[] | undefined;
  readonly next?: string | null | undefined;
  readonly addPrs?: readonly string[] | undefined;
  readonly removePrs?: readonly string[] | undefined;
  readonly addJobs?: readonly string[] | undefined;
  readonly dependsOn?: readonly string[] | undefined;
  readonly note?: string | undefined;
  readonly action?: WorkAction | undefined;
}

export async function updateWork(
  team: Board,
  id: string,
  patch: WorkPatch,
): Promise<{ readonly work: WorkView; readonly dependents?: readonly string[] }> {
  const hasContent =
    patch.title !== undefined ||
    patch.goal !== undefined ||
    patch.decisions !== undefined ||
    (patch.addDecisions?.length ?? 0) > 0 ||
    patch.next !== undefined ||
    (patch.addPrs?.length ?? 0) > 0 ||
    (patch.removePrs?.length ?? 0) > 0 ||
    (patch.addJobs?.length ?? 0) > 0;

  if (hasContent) {
    await editWorkSpec(team, id, (current) => {
      const removeSet = new Set((patch.removePrs ?? []).map(normalizePullRef));
      const baseDecisions = patch.decisions ?? current.decisions;
      const decisions = [...baseDecisions, ...(patch.addDecisions ?? [])];
      const prs = [...current.prs.filter((pr) => !removeSet.has(pr)), ...(patch.addPrs ?? [])];
      const jobs = [...current.jobs, ...(patch.addJobs ?? [])];
      const next = patch.next === undefined ? (current.next ?? undefined) : (patch.next ?? undefined);
      return {
        title: patch.title ?? current.title,
        goal: patch.goal ?? current.goal,
        repo: current.repo,
        decisions,
        next,
        jobs,
        prs,
        slack: current.slack,
      };
    });
  }

  if (patch.dependsOn !== undefined) {
    const needs = uniqueNonEmpty(patch.dependsOn);
    if (needs.length > MAX_WORK_NEEDS)
      throw new WorkError(`a work item may wait on at most ${MAX_WORK_NEEDS} prerequisites`);
    try {
      await team.tasks.needs(id, needs);
    } catch (error) {
      if (error instanceof BoardError) throw new WorkError(error.message);
      throw error;
    }
  }

  const postedNote = patch.note?.trim() ?? "";
  if (postedNote) {
    await team.reply(id, postedNote);
  }

  /**
   * Clips a task `result`/`reason` to Board's 1,000-char `TaskNote` limit. If it had to be clipped
   * (and wasn't already posted via `patch.note`), posts the full untruncated text to the thread first
   * so no detail is lost and Board never rejects the settle call mid-claim.
   */
  const boundedTaskNote = async (raw: string, label: string): Promise<string> => {
    const trimmed = raw.trim();
    if (trimmed.length <= MAX_WORK_NOTE_CHARS) return trimmed;
    if (postedNote !== trimmed) {
      await team.reply(id, `${label}: ${trimmed}`);
    }
    return clip(trimmed, MAX_WORK_NOTE_CHARS);
  };

  let dependents: string[] | undefined;
  if (patch.action) {
    const { message } = await team.thread(id, { limit: 1 });
    const current = viewWork(message);
    switch (patch.action.kind) {
      case "block": {
        if (current.state === "completed" || current.state === "canceled")
          throw new WorkError(`work item #${current.ref} is already ${current.state}`);
        const reason = await boundedTaskNote(patch.action.reason, "Blocked");
        await team.tasks.block(
          id,
          reason,
          patch.action.blockKind ? { kind: patch.action.blockKind } : undefined,
        );
        break;
      }
      case "unblock": {
        if (current.state !== "blocked")
          throw new WorkError(`work item #${current.ref} is ${current.state}, not blocked`);
        await team.tasks.unblock(id);
        break;
      }
      case "complete": {
        if (current.state === "completed" || current.state === "canceled")
          throw new WorkError(`work item #${current.ref} is already ${current.state}`);
        if (current.state === "waiting") {
          throw new WorkError(
            `work item #${current.ref} is still waiting on ${current.needs.map((n) => `#${n}`).join(", ")}`,
          );
        }
        if (current.state === "blocked") await team.tasks.unblock(id);
        const result = await boundedTaskNote(patch.action.result, "Completed");
        let claim: Awaited<ReturnType<Board["tasks"]["claim"]>>;
        try {
          claim = await team.tasks.claim(id, { lease: 60 });
        } catch (error) {
          if (error instanceof BoardError) {
            throw new WorkError(`couldn't complete work item #${current.ref}: ${error.message}`);
          }
          throw error;
        }
        try {
          await claim.complete(result);
        } catch (error) {
          await claim.release().catch(() => {});
          throw error;
        }
        break;
      }
      case "cancel": {
        const reason = await boundedTaskNote(patch.action.reason, "Canceled");
        await team.tasks.cancel(id, reason);
        const waiting = await team.tasks.list({
          channel: WORK_CHANNEL,
          state: "waiting",
          needs: id,
          limit: 50,
        });
        if (waiting.tasks.length > 0) {
          dependents = waiting.tasks.map(({ message: item }) => jobRef(item.id));
        }
        break;
      }
    }
  }

  const fresh = viewWork((await team.thread(id, { limit: 1 })).message);
  return { work: fresh, ...(dependents ? { dependents } : {}) };
}

/** Links a newly started job onto its work item and appends a timeline entry. */
export async function recordWorkJobStarted(
  team: Board,
  workId: string,
  job: {
    readonly ref: string;
    readonly title: string;
    readonly repo: string;
    readonly kind: string;
    readonly runsOn: string;
  },
): Promise<void> {
  await editWorkSpec(team, workId, (current) => {
    const ref = normalizeRef(job.ref);
    if (current.jobs.includes(ref)) return null;
    return {
      title: current.title,
      goal: current.goal,
      repo: current.repo,
      decisions: current.decisions,
      next: current.next ?? undefined,
      jobs: [...current.jobs, ref],
      prs: current.prs,
      slack: current.slack,
    };
  });
  await team.reply(
    workId,
    `Started job #${job.ref} "${job.title}" (${job.repo}, ${job.kind}, ${job.runsOn}).`,
  );
}

/** Records a settled job's outcome and any opened pull requests on its work item. */
export async function recordWorkJobSettled(
  team: Board,
  workId: string,
  job: {
    readonly ref: string;
    readonly title: string;
    readonly state: string;
    readonly result: string | null;
    readonly reason: string | null;
    readonly question: string | null;
  },
  prs: readonly string[] = [],
): Promise<void> {
  const cleanPrs = uniqueNonEmpty(prs, normalizePullRef);
  await editWorkSpec(team, workId, (current) => {
    const ref = normalizeRef(job.ref);
    const nextJobs = current.jobs.includes(ref) ? current.jobs : [...current.jobs, ref];
    const nextPrs = uniqueNonEmpty([...current.prs, ...cleanPrs], normalizePullRef);
    if (nextJobs.length === current.jobs.length && nextPrs.length === current.prs.length) return null;
    return {
      title: current.title,
      goal: current.goal,
      repo: current.repo,
      decisions: current.decisions,
      next: current.next ?? undefined,
      jobs: nextJobs,
      prs: nextPrs,
      slack: current.slack,
    };
  });
  const detail = job.result ?? job.reason ?? job.question;
  const clipped = detail && detail.length > 400 ? `${detail.slice(0, 399)}…` : detail;
  await team.reply(workId, `Job #${job.ref} "${job.title}" ${job.state}${clipped ? `: ${clipped}` : "."}`);
}

/** Records a watched pull request merging or closing on the work item its job belonged to. */
export async function recordWorkPullEnded(
  team: Board,
  workId: string,
  pullKey: string,
  outcome: "merged" | "closed",
  base?: string,
): Promise<void> {
  const line =
    outcome === "merged"
      ? `Pull request ${pullKey} merged${base ? ` into ${base}` : ""}.`
      : `Pull request ${pullKey} closed without merging.`;
  await team.reply(workId, line);
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Formats a work item's durable state and recent timeline into a compact section for a worker prompt. */
export function formatWorkContext(work: WorkView, log: readonly WorkLogEntry[], maxChars = 4_000): string {
  const lines = [
    `This job is part of work item #${work.ref}: **${work.title}** (${work.state}).`,
    "",
    work.goal,
  ];
  if (work.decisions.length > 0) {
    lines.push("", "Decisions:", ...work.decisions.map((item) => `- ${item}`));
  }
  if (work.prs.length > 0) {
    lines.push("", `Pull requests: ${work.prs.join(", ")}`);
  }
  if (work.next) {
    lines.push("", `Next: ${work.next}`);
  }
  const recent = log.slice(-8).map((entry) => `- ${clip(entry.text.replace(/\s+/g, " ").trim(), 300)}`);
  if (recent.length > 0) {
    lines.push("", "Recent timeline:", ...recent);
  }
  return clip(lines.join("\n"), maxChars);
}
