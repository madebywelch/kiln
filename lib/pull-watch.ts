/**
 * Watching the pull requests jobs opened, so the agent hears what GitHub says about them without a person
 * relaying it or the agent polling: a CI failure, a merge conflict, a person's review or comment, a pull
 * request closed without merging. Each reaches the agent once, as a turn in the job's Slack thread, which the
 * agent can end without a reply. Which events do is pullRequestEvents in lib/config.ts.
 *
 * When a pull request a stacked job's pull request targets merges, kiln moves the stacked one onto the base
 * branch itself: it retargets it, then has GitHub merge the base branch into it. Two API calls and no model;
 * nothing is force-pushed. Only a conflict needs a job, and the agent hears about it.
 *
 * State lives on the job's board task: `watch` holds what was last told about each pull request. Watching
 * starts when the job's report is delivered, and stops when the pull request merges or closes, when a later
 * job takes the pull request over (`continues`), or after WATCH_DAYS.
 */

import type { Board, MessageView } from "@vercel/board";
import type { PullRequestEvent } from "./config.ts";
import { decodeJob, JOBS_CHANNEL, jobRef, type SlackOrigin, STACKED_ON_LABEL } from "./jobs.ts";
import { recordWorkPullEnded } from "./work.ts";

/** What was last told about each pull request a job watches: `owner/repo#n:head:ci:conflict:seen`, space-separated. */
export const WATCH_LABEL = "watch";
/** A job's pull requests are watched this long after it was started, unless they merge or close first. */
export const WATCH_DAYS = 30;

export type Ci = "none" | "pending" | "passed" | "failed";
const CI_CODES: Readonly<Record<Ci, string>> = { none: "n", pending: "p", passed: "s", failed: "f" };

export interface Watched {
  readonly github: string;
  readonly number: number;
  /** The head commit last looked at, short; empty before the first look. */
  readonly head: string;
  /** Its CI as last told, or as last seen when that needed no telling. */
  readonly ci: Ci;
  readonly conflict: boolean;
  /** The newest review or comment told, in seconds since the epoch. Older ones are history. */
  readonly seen: number;
}

export const pullKey = (pull: { readonly github: string; readonly number: number }) =>
  `${pull.github}#${pull.number}`;

export function encodeWatch(watched: readonly Watched[]): string {
  return watched
    .map((w) => `${pullKey(w)}:${w.head}:${CI_CODES[w.ci]}:${w.conflict ? 1 : 0}:${w.seen}`)
    .join(" ");
}

/** Reads a `watch` label back; an entry it can't read is dropped, which ends watching that pull request. */
export function decodeWatch(value: string | undefined): Watched[] {
  const out: Watched[] = [];
  for (const entry of (value ?? "").split(" ").filter(Boolean)) {
    const match = /^([\w.-]+\/[\w.-]+)#(\d+):([0-9a-f]{0,40}):([npsf]):([01]):(\d+)$/.exec(entry);
    if (!match) continue;
    const ci = (Object.keys(CI_CODES) as Ci[]).find((key) => CI_CODES[key] === match[4]) ?? "none";
    out.push({
      github: match[1] as string,
      number: Number(match[2]),
      head: match[3] as string,
      ci,
      conflict: match[5] === "1",
      seen: Number(match[6]),
    });
  }
  return out;
}

/**
 * How the pull requests a job stopped watching because they merged or closed ended, for its card:
 * `owner/repo#n:merged` or `owner/repo#n:closed`, space-separated.
 */
export const PULLS_ENDED_LABEL = "pulls-ended";
export type PullEnd = "merged" | "closed";

/** Reads a `pulls-ended` label back, by pull request; an entry it can't read is left out. */
export function decodeEnded(value: string | undefined): Map<string, PullEnd> {
  const ended = new Map<string, PullEnd>();
  for (const entry of (value ?? "").split(" ").filter(Boolean)) {
    const match = /^([\w.-]+\/[\w.-]+#\d+):(merged|closed)$/.exec(entry);
    if (match) ended.set(match[1] as string, match[2] as PullEnd);
  }
  return ended;
}

/** A `pulls-ended` label with these endings added, keeping the newest that fit a label. */
export function encodeEnded(value: string | undefined, add: ReadonlyMap<string, PullEnd>): string {
  const all = new Map([...decodeEnded(value)].filter(([key]) => !add.has(key)));
  for (const [key, end] of add) all.set(key, end);
  const entries = [...all].map(([key, end]) => `${key}:${end}`);
  while (entries.length > 1 && Buffer.byteLength(entries.join(" ")) > LABEL_BYTES) entries.shift();
  return entries.join(" ");
}

/** The pull requests a job's result links to, as the worker writes it ("Draft PR: https://github.com/..."). */
export function pullRequestsIn(result: string | null | undefined): { github: string; number: number }[] {
  const found = new Map<string, { github: string; number: number }>();
  for (const match of (result ?? "").matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g)) {
    const pull = { github: match[1] as string, number: Number(match[2]) };
    found.set(pullKey(pull), pull);
  }
  return [...found.values()];
}

/** Values over 256 bytes don't fit a board label: the first pull requests that fit are watched. */
const LABEL_BYTES = 256;

/** The `watch` label for a job that just settled with these pull requests, or undefined when it opened none. */
export function startWatching(result: string | null | undefined, now: number): string | undefined {
  const watched: Watched[] = [];
  for (const pull of pullRequestsIn(result)) {
    const next = [
      ...watched,
      { ...pull, head: "", ci: "none" as Ci, conflict: false, seen: Math.floor(now / 1000) },
    ];
    if (Buffer.byteLength(encodeWatch(next)) > LABEL_BYTES) break;
    watched.push(next.at(-1) as Watched);
  }
  return watched.length ? encodeWatch(watched) : undefined;
}

/** A person's review or comment on a pull request. */
export interface Activity {
  readonly at: string;
  readonly author: string;
  /** approved, requested changes, reviewed, or commented. */
  readonly what: string;
  readonly body: string;
  readonly url?: string;
}

/** A pull request as GitHub has it now. */
export interface PullSnapshot {
  readonly github: string;
  readonly number: number;
  readonly state: "open" | "merged" | "closed";
  readonly draft: boolean;
  readonly head: string;
  readonly headBranch: string;
  readonly base: string;
  readonly ci: Ci;
  /** The checks that failed, by name. */
  readonly failing: readonly string[];
  /** Whether it conflicts with its base; undefined while GitHub is still working it out. */
  readonly conflict: boolean | undefined;
  /** People's reviews and comments, oldest first. Bots' are left out. */
  readonly activity: readonly Activity[];
}

/** How moving a stacked pull request went, once it is retargeted: `refused` says why the base wasn't merged in. */
export type RestackOutcome =
  | { readonly kind: "moved" }
  | { readonly kind: "conflict" }
  | { readonly kind: "refused"; readonly why: string };

/** What the watcher needs of GitHub. `restack` merges the base into the pull request after retargeting it. */
export interface PullGitHub {
  pulls(pulls: readonly { github: string; number: number }[]): Promise<Map<string, PullSnapshot | null>>;
  restack(pull: PullSnapshot, base: string): Promise<RestackOutcome>;
}

const BODY_CHARS = 1_500;
const MAX_ACTIVITY = 5;
const MAX_FAILING = 10;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * What changed since the agent was last told about a pull request: the lines to tell it, in plain words, and
 * the state to keep. `next` is undefined when the pull request is over and watching it ends.
 */
export function observe(
  last: Watched,
  pull: PullSnapshot,
  events: readonly PullRequestEvent[],
): { readonly lines: string[]; readonly next: Watched | undefined } {
  const tell = (event: PullRequestEvent) => events.includes(event);
  const lines: string[] = [];
  const head = pull.head.slice(0, 7);
  const newHead = head !== last.head;

  if (pull.state !== "open") {
    if (pull.state === "merged" && tell("merged")) lines.push(`Merged into ${pull.base}.`);
    if (pull.state === "closed" && tell("closed")) lines.push("Closed without merging.");
    return { lines, next: undefined };
  }

  let ci = last.ci;
  if (pull.ci === "failed" && (newHead || last.ci !== "failed")) {
    ci = "failed";
    if (tell("ci_failed"))
      lines.push(
        `CI failed on ${head}${pull.failing.length ? `: ${pull.failing.slice(0, MAX_FAILING).join(", ")}${pull.failing.length > MAX_FAILING ? ", and more" : ""}` : ""}.`,
      );
  } else if (pull.ci === "passed" && (newHead || last.ci !== "passed")) {
    ci = "passed";
    if (tell("ci_passed")) lines.push(`CI passed on ${head}.`);
  } else if (pull.ci === "pending" || pull.ci === "none") {
    if (newHead || last.ci === "none") ci = pull.ci;
  }

  let conflict = last.conflict;
  if (pull.conflict === true && !last.conflict) {
    conflict = true;
    if (tell("conflict")) lines.push(`It has merge conflicts with ${pull.base}.`);
  } else if (pull.conflict === false) conflict = false;

  let seen = last.seen;
  const fresh = pull.activity.filter((a) => Math.floor(Date.parse(a.at) / 1000) > last.seen);
  if (fresh.length) {
    seen = Math.max(seen, ...fresh.map((a) => Math.floor(Date.parse(a.at) / 1000)));
    if (tell("review")) {
      for (const a of fresh.slice(-MAX_ACTIVITY)) {
        const body = a.body.trim();
        lines.push(
          `${a.author} ${a.what}${body ? `: "${clip(body, BODY_CHARS)}"` : "."}${a.url ? ` (${a.url})` : ""}`,
        );
      }
      if (fresh.length > MAX_ACTIVITY)
        lines.push(`(${fresh.length - MAX_ACTIVITY} earlier ones are on GitHub.)`);
    }
  }

  return { lines, next: { github: pull.github, number: pull.number, head, ci, conflict, seen } };
}

export type DeliverUpdate = (
  origin: SlackOrigin,
  message: string,
  idempotencyKey: string,
  jobId: string,
) => Promise<unknown>;

export interface PullWatchDeps {
  readonly team: Board;
  readonly github: PullGitHub;
  readonly deliver: DeliverUpdate;
  /** The GitHub name of a repo by its key in kiln.config.yaml, for the pull request a job stacks on. */
  readonly githubOf: (repoKey: string) => string | undefined;
  readonly events: readonly PullRequestEvent[];
  readonly now?: number;
}

export interface PullWatchResult {
  readonly watched: number;
  readonly told: string[];
  readonly restacked: string[];
  readonly stopped: string[];
  readonly failed: { readonly id: string; readonly error: string }[];
}

interface WatchingJob {
  readonly message: MessageView;
  readonly origin: SlackOrigin;
  readonly title: string;
  readonly repo: string;
  readonly watched: Watched[];
  readonly stackedOn?: { readonly github: string; readonly number: number; readonly branch: string };
  readonly work?: string;
}

/**
 * Looks at every pull request jobs watch, once, and tells each job's thread what changed. A pull request two
 * jobs watch (a later job continued it) is the later job's alone. Restacks a stacked job's pull request once
 * the one it targets merged.
 */
export async function sweepPullRequests(deps: PullWatchDeps): Promise<PullWatchResult> {
  const now = deps.now ?? Date.now();
  const result: Omit<PullWatchResult, "watched"> = { told: [], restacked: [], stopped: [], failed: [] };
  let watched = 0;
  const { tasks } = await deps.team.tasks.list({
    channel: JOBS_CHANNEL,
    state: "completed",
    label: [WATCH_LABEL],
    limit: 100,
  });

  const jobs: WatchingJob[] = [];
  for (const { message } of tasks) {
    try {
      const spec = decodeJob(message);
      const expired = now - Date.parse(message.createdAt) > WATCH_DAYS * 24 * 60 * 60_000;
      if (!spec.origin || expired) {
        await deps.team.label(message.id, { unset: [WATCH_LABEL] });
        result.stopped.push(message.id);
        continue;
      }
      const parent = spec.stackedOn;
      const parentGithub = parent ? deps.githubOf(parent.repo) : undefined;
      jobs.push({
        message,
        origin: spec.origin,
        title: spec.title,
        repo: spec.repo,
        watched: decodeWatch(message.labels[WATCH_LABEL]),
        ...(parent && parentGithub
          ? { stackedOn: { github: parentGithub, number: parent.number, branch: parent.branch } }
          : {}),
        ...(spec.work ? { work: spec.work } : {}),
      });
    } catch (error) {
      result.failed.push({ id: message.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const owner = new Map<string, string>();
  for (const job of [...jobs].sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt)))
    for (const w of job.watched) owner.set(pullKey(w), job.message.id);

  const wanted = new Map<string, { github: string; number: number }>();
  for (const job of jobs) {
    for (const w of job.watched) wanted.set(pullKey(w), w);
    if (job.stackedOn) wanted.set(pullKey(job.stackedOn), job.stackedOn);
  }
  if (wanted.size === 0) return { ...result, watched };
  const snapshots = await deps.github.pulls([...wanted.values()]);

  for (const job of jobs) {
    const id = job.message.id;
    try {
      const told: string[] = [];
      const kept: Watched[] = [];
      const unset: string[] = [];
      const ended = new Map<string, PullEnd>();
      const parent = job.stackedOn ? snapshots.get(pullKey(job.stackedOn)) : undefined;
      for (const last of job.watched) {
        if (owner.get(pullKey(last)) !== id) continue;
        const pull = snapshots.get(pullKey(last));
        if (pull === undefined) {
          kept.push(last);
          continue;
        }
        if (pull === null) continue;
        const lines: string[] = [];
        if (job.stackedOn && parent && parent.state !== "open" && pull.state === "open") {
          lines.push(...(await restackLines(deps, job.stackedOn, parent, pull)));
          if (pull.base === job.stackedOn.branch && parent.state === "merged")
            result.restacked.push(pullKey(pull));
        }
        const seen = observe(last, pull, deps.events);
        lines.push(...seen.lines);
        if (seen.next) kept.push(seen.next);
        else if (pull.state !== "open") ended.set(pullKey(pull), pull.state);
        if (lines.length)
          told.push(`${pullKey(pull)}${pull.draft ? " (draft)" : ""}:`, ...lines.map((l) => `- ${l}`));
      }
      if (job.stackedOn && parent && parent.state !== "open") unset.push(STACKED_ON_LABEL);
      if (job.stackedOn && parent === null) unset.push(STACKED_ON_LABEL);

      if (told.length) {
        const message = updateMessage(jobRef(id), job.title, job.repo, told);
        await deps.deliver(job.origin, message, `pr:${id}:${hashOf(message)}`, id);
        result.told.push(id);
      }
      const value = kept.length ? encodeWatch(kept) : undefined;
      if (value === undefined) {
        unset.push(WATCH_LABEL);
        result.stopped.push(id);
      }
      const set: Record<string, string> = {
        ...(value !== undefined && value !== job.message.labels[WATCH_LABEL] ? { [WATCH_LABEL]: value } : {}),
        ...(ended.size
          ? { [PULLS_ENDED_LABEL]: encodeEnded(job.message.labels[PULLS_ENDED_LABEL], ended) }
          : {}),
      };
      if (Object.keys(set).length || unset.length) {
        await deps.team.label(id, {
          ...(Object.keys(set).length ? { set } : {}),
          ...(unset.length ? { unset } : {}),
        });
      }
      if (job.work && ended.size) {
        for (const [key, end] of ended) {
          const pull = snapshots.get(key);
          await recordWorkPullEnded(deps.team, job.work, key, end, pull?.base).catch(() => {});
        }
      }
      watched++;
    } catch (error) {
      result.failed.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ...result, watched };
}

/** Moves a stacked pull request off the one it targeted, now that one merged; or says it closed. */
async function restackLines(
  deps: PullWatchDeps,
  stackedOn: { readonly number: number; readonly branch: string },
  parent: PullSnapshot,
  pull: PullSnapshot,
): Promise<string[]> {
  if (parent.state === "closed") {
    return [
      `#${stackedOn.number}, the pull request this one is stacked on, was closed without merging. This one still targets its branch, ${stackedOn.branch}.`,
    ];
  }
  if (pull.base !== stackedOn.branch) return [];
  const outcome = await deps.github.restack(pull, parent.base);
  const merged = `#${stackedOn.number}, which this one was stacked on, merged. kiln retargeted this one to ${parent.base}`;
  if (outcome.kind === "moved")
    return [`${merged} and merged ${parent.base} into it, so it shows only its own changes.`];
  if (outcome.kind === "conflict")
    return [
      `${merged}, but merging ${parent.base} into it conflicts. To fix it, start a change job with pull_request ${pull.number}.`,
    ];
  return [
    `${merged}, but GitHub didn't merge ${parent.base} into it (${outcome.why}), so it may still show #${stackedOn.number}'s changes. Its "Update branch" button, or a change job with pull_request ${pull.number}, brings it up to date.`,
  ];
}

export function updateMessage(ref: string, title: string, repo: string, told: readonly string[]): string {
  return [
    "[pull request update from GitHub, not from a person]",
    `About job #${ref} "${title}" on ${repo}:`,
    "",
    ...told,
    "",
    "Tell this thread what people need to know, in a sentence or two, or call no_reply if nothing does. Act on it only when people asked you to or your standing rules say so: to fix a pull request, start a change job with its number as pull_request.",
  ].join("\n");
}

/** A short, stable digest of a message, for its idempotency key. */
function hashOf(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}
