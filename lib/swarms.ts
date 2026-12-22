/**
 * Kiln Swarms: coordinated multi-worker fan-out on top of Board tasks, Drive state, and ring0 microVMs.
 *
 * A swarm is a Vercel Board task in SWARMS_CHANNEL (`kiln=swarm`), with its durable control state in a
 * fenced `kiln-swarm` JSON block edited with Board CAS `revision` and its plan/ledger/unit handoffs in
 * the agent's Drive under `swarms/<ref>/`.
 *
 * Safety invariants enforced in code (never trusting model discipline):
 * - Proposals never launch machines until a human clicks Run pilot or Approve all in Slack.
 * - `dispatch_wave` is bounded by the human-approved model allowlist, maxUnits, and budget caps.
 * - `admitSwarmJob` enforces per-swarm concurrency, memory GiB, model allowlist, and spend reservations
 *   inside the launcher on every pass.
 * - Blind verification jobs run on a different model family with `blind: true` so the worker omits
 *   prerequisite narratives and work-item history, writing a structured `.kiln/artifacts/verdict.json`.
 */

import { createHash } from "node:crypto";
import {
  type Attachment,
  type Board,
  BoardError,
  createTasksInChunks,
  type MessageView,
  type TaskInBatch,
} from "@vercel/board";
import {
  defaultMachine,
  type Effort,
  type Harness,
  type JobKind,
  MACHINE_SIZES,
  type MachineSize,
  machineSizes,
  maxRunningJobs,
  type Selection,
} from "./config.ts";
import { driveName } from "./drive.ts";
import type { JobFile } from "./job-files.ts";
import {
  clipBriefForBoard,
  decodeJob,
  encodeJob,
  FULL_BRIEF_FILE,
  JOBS_CHANNEL,
  type JobSpec,
  jobRef,
  MAX_JOB_FILE_BYTES,
  MAX_JOB_NEEDS,
  maxInlineBriefChars,
  type SlackOrigin,
  SWARM_LABEL,
  SWARM_NOTES_FILE,
  type SwarmRole,
} from "./jobs.ts";
import { type CustomModelConfig, defaultSwarmVerifier, defaultSwarmWorker } from "./models.ts";
import { pullKey, pullRequestsIn } from "./pull-watch.ts";
import type { JobSecrets } from "./secrets.ts";
import type { UsageSummary } from "./usage.ts";

export const SWARMS_CHANNEL = "swarms";
export const SWARM_ROOT_LABEL = { kiln: "swarm" } as const;
export const SWARM_PHASE_LABEL = "phase";

export const SWARM_PHASES = [
  "proposed",
  "pilot",
  "review",
  "running",
  "paused",
  "parked",
  "completed",
  "canceled",
] as const;
export type SwarmPhase = (typeof SWARM_PHASES)[number];

export const SWARM_VERIFY_MODES = ["off", "self", "blind"] as const;
export type SwarmVerifyMode = (typeof SWARM_VERIFY_MODES)[number];

export const MAX_SWARM_TITLE_CHARS = 120;
export const MAX_SWARM_GOAL_CHARS = 3_000;
export const MAX_SWARM_TEXT_CHARS = 10_000;
export const MAX_SWARM_UNITS = 50;
export const MAX_SWARM_CONCURRENT = Math.max(MAX_SWARM_UNITS, maxRunningJobs);
export const DEFAULT_SWARM_CONCURRENT = MAX_SWARM_CONCURRENT;
export const DEFAULT_SWARM_UNIT_USD = 2.5;
export const DEFAULT_SWARM_MAX_USD = 20;
export const SWARM_DIGEST_INTERVAL_MS = 5 * 60_000;
export const SWARM_BREAKER_MIN_SETTLED = 4;
export const SWARM_BREAKER_FAIL_RATIO = 0.5;
const SWARM_PAGE = 100;
const MAX_EDIT_RETRIES = 4;
const MAX_RECENT_UNITS = 6;
const LABEL_VALUE_BYTES = 256;
const UPLOAD_CONCURRENCY = 8;

export class SwarmError extends Error {
  override readonly name = "SwarmError";
}

/** Minimal Drive subset needed by swarms, matching `DriveStore` and trivially stubbed in tests. */
export interface SwarmDrive {
  read(path: string): Promise<{ readonly bytes: Uint8Array } | null>;
  write(path: string, body: Uint8Array): Promise<unknown>;
}

const UTF8 = new TextEncoder();
const encodeUtf8 = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(UTF8.encode(text));
const writeText = (drive: SwarmDrive, path: string, text: string) => drive.write(path, UTF8.encode(text));

export interface SwarmCaps {
  /** Maximum total USD spend across all worker and verifier units in this swarm. */
  readonly usd: number;
  /** Maximum USD per individual unit (enforced by worker mid-run and reserved by launcher). */
  readonly unitUsd: number;
  /** Maximum total worker units allowed across all waves of this swarm. */
  readonly maxUnits: number;
  /** Maximum concurrent running microVMs for this swarm. */
  readonly maxConcurrent: number;
  /** Maximum concurrent memory in GiB across this swarm's running microVMs. */
  readonly maxMemoryGiB: number;
}

export interface SwarmUnitSpec {
  /** Short unique key within the swarm (letters, digits, `-`, `_`, `.`). */
  readonly key: string;
  readonly title: string;
  readonly kind: JobKind;
  readonly brief: string;
  readonly machine?: MachineSize | undefined;
  /** Unit keys within the swarm that must complete before this unit starts. */
  readonly dependsOn?: readonly string[] | undefined;
  readonly harness?: Harness | undefined;
  readonly model?: string | undefined;
  readonly effort?: Effort | undefined;
}

export interface SwarmPlan {
  readonly version: 1;
  readonly planHash: string;
  readonly repo: string;
  readonly sharedNotes?: string | undefined;
  readonly units: readonly SwarmUnitSpec[];
}

export interface SwarmHold {
  readonly kind: "capacity" | "plan_limit";
  readonly until: string;
  readonly message: string;
  readonly attempts: number;
}

export interface SwarmCounts {
  readonly queued: number;
  readonly running: number;
  readonly completed: number;
  readonly failed: number;
  readonly blocked: number;
  readonly canceled: number;
  readonly verifiedPass: number;
  readonly verifiedReject: number;
  readonly verifiedInconclusive: number;
}

export const EMPTY_SWARM_COUNTS: SwarmCounts = {
  queued: 0,
  running: 0,
  completed: 0,
  failed: 0,
  blocked: 0,
  canceled: 0,
  verifiedPass: 0,
  verifiedReject: 0,
  verifiedInconclusive: 0,
};

export interface SwarmRecentUnit {
  readonly unit: string;
  readonly jobRef: string;
  readonly role: SwarmRole;
  readonly state: string;
  readonly pr?: string | undefined;
  readonly verdict?: SwarmVerdictValue | undefined;
  readonly usd?: number | undefined;
}

export const SWARM_VERDICTS = ["pass", "reject", "inconclusive"] as const;
export type SwarmVerdictValue = (typeof SWARM_VERDICTS)[number];

export interface SwarmVerdict {
  readonly verdict: SwarmVerdictValue;
  readonly summary: string;
  readonly evidence: readonly string[];
}

export interface SwarmLedgerEntry {
  readonly key: string;
  readonly jobId: string;
  readonly ref: string;
  readonly unit: string;
  readonly role: SwarmRole;
  readonly wave: number;
  readonly state: string;
  readonly harness: Harness;
  readonly model?: string | undefined;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly estimatedUsd: number;
  readonly prs: readonly string[];
  readonly verdict?: SwarmVerdict | undefined;
  readonly result?: string | undefined;
  readonly reason?: string | undefined;
  readonly settledAt: string;
}

export interface SwarmLedger {
  readonly version: 1;
  readonly entries: Record<string, SwarmLedgerEntry>;
}

/** Structured control state stored in the swarm task's `kiln-swarm` JSON fence. */
export interface SwarmMeta {
  readonly repo: string;
  readonly kind: JobKind;
  readonly phase: SwarmPhase;
  readonly controlRevision: number;
  readonly planHash: string;
  readonly pilotCount: number;
  readonly totalUnits: number;
  readonly dispatchedUnits: number;
  readonly wave: number;
  readonly worker: Selection;
  readonly verifier?: Selection | undefined;
  readonly allowedModels: readonly string[];
  readonly verify: SwarmVerifyMode;
  readonly machine: MachineSize;
  readonly secrets: JobSecrets;
  readonly caps: SwarmCaps;
  readonly spentUsd: number;
  readonly counts: SwarmCounts;
  readonly origin?: SlackOrigin | undefined;
  readonly work?: string | undefined;
  readonly approvedBy?: string | undefined;
  readonly approvedAt?: string | undefined;
  readonly pausedFrom?: "pilot" | "running" | undefined;
  readonly parkedReason?: string | undefined;
  readonly completedSummary?: string | undefined;
  readonly hold?: SwarmHold | undefined;
  readonly lastDigestAt?: string | undefined;
  readonly recentUnits?: readonly SwarmRecentUnit[] | undefined;
  /** Compact preview of up to 8 planned unit titles so the proposal card renders without reading Drive. */
  readonly unitPreview?: readonly { readonly key: string; readonly title: string }[] | undefined;
  /** Maps dispatched unit keys to Board job IDs so later waves and verifiers can wire dependencies. */
  readonly unitJobs?: Readonly<Record<string, string>> | undefined;
  /** Latest blind verification verdict per parent unit key so cards render verdicts without reading Drive. */
  readonly unitVerdicts?: Readonly<Record<string, SwarmVerdictValue>> | undefined;
}

export interface SwarmSpec {
  readonly title: string;
  readonly goal: string;
  readonly meta: SwarmMeta;
}

export interface SwarmView extends SwarmMeta {
  readonly id: string;
  readonly ref: string;
  readonly state: string;
  readonly title: string;
  readonly goal: string;
  readonly createdAt: string;
  readonly revision: number;
}

const SWARM_HEADING = /^## (.+)\n\n/;
const SWARM_META_FENCE = /\n\n```kiln-swarm\n([^\n]+)\n```$/;
const UNIT_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

/** Drive folder holding a swarm's plan, shared notes, ledger, and unit handoffs. */
export const swarmFolder = (id: string): string => `swarms/${jobRef(id)}/`;

/** Deterministic 12-hex-char digest binding human approvals to the exact planned units and shared notes. */
export function computePlanHash(repo: string, units: readonly SwarmUnitSpec[], sharedNotes?: string): string {
  const canonical = {
    repo,
    sharedNotes: sharedNotes?.trim() ?? "",
    units: units.map((unit) => ({
      key: unit.key,
      title: unit.title,
      kind: unit.kind,
      brief: unit.brief,
      machine: unit.machine ?? null,
      dependsOn: unit.dependsOn ?? [],
      harness: unit.harness ?? null,
      model: unit.model ?? null,
      effort: unit.effort ?? null,
    })),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 12);
}

/** Validates and normalizes a batch of swarm unit specs. */
export function validateUnits(
  units: readonly SwarmUnitSpec[],
  existingKeys: ReadonlySet<string> = new Set(),
): SwarmUnitSpec[] {
  if (units.length === 0) throw new SwarmError("a swarm needs at least one unit");
  if (units.length > MAX_SWARM_UNITS)
    throw new SwarmError(`a swarm may plan at most ${MAX_SWARM_UNITS} units at once`);
  const seen = new Set<string>(existingKeys);
  const batchKeys = new Set<string>();
  const out: SwarmUnitSpec[] = [];
  for (const raw of units) {
    const key = raw.key.trim();
    if (!UNIT_KEY_PATTERN.test(key)) {
      throw new SwarmError(`unit key "${raw.key}" must be 1-48 letters, digits, ., _, or -`);
    }
    if (seen.has(key)) throw new SwarmError(`duplicate unit key "${key}"`);
    seen.add(key);
    batchKeys.add(key);
    const title = raw.title.trim();
    if (!title || title.length > MAX_SWARM_TITLE_CHARS || /[\p{Cc}]/u.test(title)) {
      throw new SwarmError(`unit "${key}" needs a one-line title under ${MAX_SWARM_TITLE_CHARS} characters`);
    }
    const brief = raw.brief.trim();
    if (!brief) throw new SwarmError(`unit "${key}" needs a brief`);
    if (Buffer.byteLength(brief) > MAX_JOB_FILE_BYTES) {
      throw new SwarmError(`unit "${key}" brief is over ${MAX_JOB_FILE_BYTES / 1024 / 1024} MB`);
    }
    if (raw.machine && !MACHINE_SIZES.includes(raw.machine)) {
      throw new SwarmError(`unit "${key}" has unknown machine size "${raw.machine}"`);
    }
    const model = raw.model?.trim();
    if (model !== undefined) {
      if (/\s/.test(model)) throw new SwarmError(`unit "${key}" model name cannot contain spaces`);
      if (Buffer.byteLength(model) > LABEL_VALUE_BYTES) {
        throw new SwarmError(`unit "${key}" model name is too long`);
      }
    }
    const dependsOn = raw.dependsOn?.length
      ? [...new Set(raw.dependsOn.map((d) => d.trim()).filter(Boolean))]
      : undefined;
    if (dependsOn && dependsOn.length > MAX_JOB_NEEDS) {
      throw new SwarmError(`unit "${key}" may depend on at most ${MAX_JOB_NEEDS} units`);
    }
    out.push({
      key,
      title,
      kind: raw.kind,
      brief,
      ...(raw.machine ? { machine: raw.machine } : {}),
      ...(dependsOn?.length ? { dependsOn } : {}),
      ...(raw.harness ? { harness: raw.harness } : {}),
      ...(model ? { model } : {}),
      ...(raw.effort ? { effort: raw.effort } : {}),
    });
  }
  for (const unit of out) {
    for (const dep of unit.dependsOn ?? []) {
      if (dep === unit.key) throw new SwarmError(`unit "${unit.key}" cannot depend on itself`);
      if (!seen.has(dep)) throw new SwarmError(`unit "${unit.key}" depends on unknown unit "${dep}"`);
    }
  }
  const byKey = new Map(out.map((unit) => [unit.key, unit]));
  const visitState = new Map<string, 1 | 2>();
  const visit = (key: string) => {
    visitState.set(key, 1);
    for (const dep of byKey.get(key)?.dependsOn ?? []) {
      if (!batchKeys.has(dep)) continue;
      const depState = visitState.get(dep);
      if (depState === 1) throw new SwarmError(`unit dependency cycle involving "${key}" and "${dep}"`);
      if (depState !== 2) visit(dep);
    }
    visitState.set(key, 2);
  };
  for (const unit of out) {
    if (visitState.get(unit.key) !== 2) visit(unit.key);
  }
  return out;
}

/** Computes defaults for a new swarm proposal: all units in parallel unless explicitly capped. */
export function defaultSwarmCaps(
  unitCount: number,
  machine: MachineSize,
  overrides: Partial<SwarmCaps> = {},
): SwarmCaps {
  const unitUsd = positiveNumber(overrides.unitUsd, DEFAULT_SWARM_UNIT_USD, 0.25, 100);
  const maxUnits = Math.min(
    MAX_SWARM_UNITS,
    Math.max(
      unitCount,
      Math.round(positiveNumber(overrides.maxUnits, Math.max(unitCount, 10), 1, MAX_SWARM_UNITS)),
    ),
  );
  const maxConcurrent = Math.min(
    MAX_SWARM_CONCURRENT,
    Math.max(
      1,
      Math.round(positiveNumber(overrides.maxConcurrent, DEFAULT_SWARM_CONCURRENT, 1, MAX_SWARM_CONCURRENT)),
    ),
  );
  const perVmGiB = machineSizes[machine].memoryGiB;
  const defaultGiB = Math.max(perVmGiB, maxConcurrent * perVmGiB);
  const maxMemoryGiB = Math.max(
    perVmGiB,
    Math.round(positiveNumber(overrides.maxMemoryGiB, defaultGiB, perVmGiB, MAX_SWARM_CONCURRENT * 8)),
  );
  const suggestedUsd = Math.min(250, Math.max(DEFAULT_SWARM_MAX_USD, Math.ceil(unitCount * unitUsd * 1.25)));
  const usd = positiveNumber(overrides.usd, suggestedUsd, 0.5, 500);
  return { usd, unitUsd, maxUnits, maxConcurrent, maxMemoryGiB };
}

function positiveNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(value * 100) / 100));
}

/** Deduplicated allowlist of model IDs permitted inside a swarm. */
export function buildAllowedModels(
  worker: Selection,
  verifier: Selection | undefined,
  units: readonly SwarmUnitSpec[] = [],
): string[] {
  const models = new Set<string>();
  if (worker.model) models.add(worker.model);
  if (verifier?.model) models.add(verifier.model);
  for (const unit of units) if (unit.model) models.add(unit.model);
  return [...models];
}

export interface EncodedSwarm {
  readonly text: string;
  readonly labels: Record<string, string>;
}

const SWARM_VIEW_ONLY_KEYS = new Set(["id", "ref", "state", "title", "goal", "createdAt", "revision"]);

/** Strips `SwarmView`-only properties before serializing `SwarmMeta` into the `kiln-swarm` fence. */
function cleanSwarmMeta(meta: SwarmMeta): SwarmMeta {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value !== undefined && !SWARM_VIEW_ONLY_KEYS.has(key)) {
      cleaned[key] = value;
    }
  }
  return cleaned as unknown as SwarmMeta;
}

export function encodeSwarm(spec: SwarmSpec): EncodedSwarm {
  const title = spec.title.trim();
  const goal = spec.goal.trim();
  if (!title) throw new SwarmError("a swarm needs a title");
  if (/[\p{Cc}]/u.test(title)) throw new SwarmError("title must be one line");
  if (title.length > MAX_SWARM_TITLE_CHARS)
    throw new SwarmError(`title is over ${MAX_SWARM_TITLE_CHARS} characters`);
  if (!goal) throw new SwarmError("a swarm needs a goal");
  if (goal.length > MAX_SWARM_GOAL_CHARS)
    throw new SwarmError(`goal is over ${MAX_SWARM_GOAL_CHARS} characters`);
  const repo = spec.meta.repo.trim();
  if (!repo || /[\p{Cc}]/u.test(repo) || Buffer.byteLength(repo) > LABEL_VALUE_BYTES) {
    throw new SwarmError("swarm repo label is invalid");
  }
  const text = `## ${title}\n\n${goal}\n\n\`\`\`kiln-swarm\n${JSON.stringify(cleanSwarmMeta(spec.meta))}\n\`\`\``;
  if (text.length > MAX_SWARM_TEXT_CHARS) {
    throw new SwarmError(`swarm text is over ${MAX_SWARM_TEXT_CHARS} characters; shorten the goal`);
  }
  return {
    text,
    labels: {
      ...SWARM_ROOT_LABEL,
      repo,
      [SWARM_PHASE_LABEL]: spec.meta.phase,
    },
  };
}

export function decodeSwarm(root: {
  readonly text: string;
  readonly labels: Readonly<Record<string, string>>;
}): SwarmSpec {
  if (root.labels.kiln !== "swarm") throw new SwarmError("not a kiln swarm (label kiln=swarm missing)");
  const fence = SWARM_META_FENCE.exec(root.text);
  if (!fence?.[1]) throw new SwarmError("swarm metadata block is missing");
  let meta: SwarmMeta;
  try {
    meta = JSON.parse(fence[1]) as SwarmMeta;
  } catch {
    throw new SwarmError("swarm metadata block is malformed JSON");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || typeof meta.repo !== "string") {
    throw new SwarmError("swarm metadata block is malformed");
  }
  const withoutMeta = root.text.slice(0, fence.index);
  const heading = SWARM_HEADING.exec(withoutMeta);
  if (!heading?.[1]) throw new SwarmError("swarm has no `## title` heading");
  return {
    title: heading[1],
    goal: withoutMeta.slice(heading[0].length).trim(),
    meta,
  };
}

export function viewSwarm(root: MessageView): SwarmView {
  const { title, goal, meta } = decodeSwarm(root);
  return {
    ...meta,
    id: root.id,
    ref: jobRef(root.id),
    state: root.task?.state ?? "unknown",
    title,
    goal,
    createdAt: root.createdAt,
    revision: root.revision,
  };
}

/** Reads and parses a swarm task by full ID. */
export async function readSwarm(team: Board, id: string): Promise<SwarmView> {
  const { message } = await team.thread(id, { limit: 1 });
  return viewSwarm(message);
}

/** Resolves a short 8-char swarm ref (or `#ref` / full ID) to its Board task ID. */
export async function resolveSwarmId(team: Board, named: string): Promise<string> {
  const ref = named.trim().replace(/^#/, "");
  if (ref.startsWith("msg_")) return ref;
  const matches: string[] = [];
  for (let after: string | undefined; ; ) {
    const page = await team.tasks.list({
      channel: SWARMS_CHANNEL,
      state: "all",
      label: SWARM_ROOT_LABEL,
      limit: SWARM_PAGE,
      ...(after ? { after } : {}),
    });
    for (const { message } of page.tasks) {
      if (jobRef(message.id) === ref.toLowerCase()) matches.push(message.id);
    }
    if (page.tasks.length < SWARM_PAGE || !page.cursor || page.cursor === after) break;
    after = page.cursor;
  }
  if (matches.length === 0) throw new SwarmError(`no swarm #${ref}; swarm_status lists active ones`);
  if (matches.length > 1) throw new SwarmError(`#${ref} matches ${matches.length} swarms; name it in full`);
  return matches[0] as string;
}

/** Lists swarms from SWARMS_CHANNEL, newest first. */
export async function listSwarms(
  team: Board,
  query: { readonly state?: "open" | "all"; readonly limit?: number } = {},
): Promise<SwarmView[]> {
  const { tasks } = await team.tasks.list({
    channel: SWARMS_CHANNEL,
    state: query.state ?? "open",
    label: SWARM_ROOT_LABEL,
    limit: query.limit ?? 20,
    latest: true,
  });
  return tasks.flatMap(({ message }) => {
    try {
      return [viewSwarm(message)];
    } catch {
      return [];
    }
  });
}

/** Lists every Board job belonging to a swarm across all pages. */
export async function listSwarmJobs(team: Board, swarmId: string): Promise<MessageView[]> {
  const ref = jobRef(swarmId);
  const out: MessageView[] = [];
  for (let after: string | undefined; ; ) {
    const page = await team.tasks.list({
      channel: JOBS_CHANNEL,
      state: "all",
      label: { kiln: "job", [SWARM_LABEL]: ref },
      limit: SWARM_PAGE,
      ...(after ? { after } : {}),
    });
    for (const { message } of page.tasks) out.push(message);
    if (page.tasks.length < SWARM_PAGE || !page.cursor || page.cursor === after) break;
    after = page.cursor;
  }
  return out;
}

/** Atomically edits a swarm's metadata with Board CAS `revision` retries, syncing the `phase` label. */
async function editSwarmMeta(
  team: Board,
  id: string,
  mutate: (current: SwarmView) => { readonly meta: SwarmMeta; readonly goal?: string },
): Promise<SwarmView> {
  for (let attempt = 0; attempt < MAX_EDIT_RETRIES; attempt++) {
    const { message } = await team.thread(id, { limit: 1 });
    const current = viewSwarm(message);
    const next = mutate(current);
    const encoded = encodeSwarm({
      title: current.title,
      goal: next.goal ?? current.goal,
      meta: next.meta,
    });
    try {
      await team.edit(id, encoded.text, { revision: current.revision });
      if (current.phase !== next.meta.phase) {
        await team.label(id, { set: { [SWARM_PHASE_LABEL]: next.meta.phase } });
      }
      return viewSwarm((await team.thread(id, { limit: 1 })).message);
    } catch (error) {
      if (
        error instanceof BoardError &&
        (error.code === "revision_conflict" || error.status === 409) &&
        attempt + 1 < MAX_EDIT_RETRIES
      ) {
        continue;
      }
      throw error;
    }
  }
  throw new SwarmError("swarm changed concurrently; try again");
}

export async function readSwarmPlan(drive: SwarmDrive, id: string): Promise<SwarmPlan | null> {
  const found = await drive.read(`${swarmFolder(id)}plan.json`);
  if (!found) return null;
  try {
    return JSON.parse(new TextDecoder().decode(found.bytes)) as SwarmPlan;
  } catch {
    return null;
  }
}

export async function readSwarmLedger(drive: SwarmDrive, id: string): Promise<SwarmLedger> {
  const found = await drive.read(`${swarmFolder(id)}ledger.json`);
  if (!found) return { version: 1, entries: {} };
  try {
    const parsed = JSON.parse(new TextDecoder().decode(found.bytes)) as Partial<SwarmLedger>;
    if (parsed && typeof parsed.entries === "object" && parsed.entries) {
      return { version: 1, entries: { ...parsed.entries } };
    }
  } catch {}
  return { version: 1, entries: {} };
}

export interface ProposeSwarmInput {
  readonly repo: string;
  readonly kind: JobKind;
  readonly title: string;
  readonly goal: string;
  readonly units: readonly SwarmUnitSpec[];
  readonly sharedNotes?: string | undefined;
  readonly worker?: Selection | undefined;
  readonly verifier?: Selection | undefined;
  readonly verify?: SwarmVerifyMode | undefined;
  readonly machine?: MachineSize | undefined;
  readonly secrets?: JobSecrets | undefined;
  readonly pilotCount?: number | undefined;
  readonly caps?: Partial<SwarmCaps> | undefined;
  readonly origin?: SlackOrigin | undefined;
  readonly work?: string | undefined;
  readonly customModels?: Readonly<Record<string, CustomModelConfig>> | undefined;
}

/**
 * Creates a new swarm in `proposed` phase and saves its plan and empty ledger in Drive.
 * Never enqueues worker jobs or starts microVMs: a human approves it from Slack.
 */
export async function createSwarmProposal(
  team: Board,
  drive: SwarmDrive,
  input: ProposeSwarmInput,
): Promise<{ readonly swarm: SwarmView; readonly message: MessageView; readonly plan: SwarmPlan }> {
  if (input.sharedNotes && Buffer.byteLength(input.sharedNotes.trim()) > MAX_JOB_FILE_BYTES) {
    throw new SwarmError(`shared_notes is over ${MAX_JOB_FILE_BYTES / 1024 / 1024} MB`);
  }
  const units = validateUnits(input.units);
  const verify: SwarmVerifyMode = input.verify ?? "blind";
  const worker = input.worker ?? defaultSwarmWorker(input.kind, input.customModels);
  const verifier =
    verify === "blind" ? (input.verifier ?? defaultSwarmVerifier(worker, input.customModels)) : undefined;
  const machine = input.machine ?? defaultMachine;
  const secrets = input.secrets ?? "none";
  const pilotDefault = units.length >= 4 ? 2 : units.length;
  const pilotCount = Math.min(units.length, Math.max(1, Math.round(input.pilotCount ?? pilotDefault)));
  const caps = defaultSwarmCaps(units.length, machine, input.caps);
  const planHash = computePlanHash(input.repo, units, input.sharedNotes);
  const allowedModels = buildAllowedModels(worker, verifier, units);

  const meta: SwarmMeta = {
    repo: input.repo,
    kind: input.kind,
    phase: "proposed",
    controlRevision: 1,
    planHash,
    pilotCount,
    totalUnits: units.length,
    dispatchedUnits: 0,
    wave: 0,
    worker,
    ...(verifier ? { verifier } : {}),
    allowedModels,
    verify,
    machine,
    secrets,
    caps,
    spentUsd: 0,
    counts: EMPTY_SWARM_COUNTS,
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.work ? { work: input.work } : {}),
    unitPreview: units.slice(0, 8).map(({ key, title }) => ({ key, title })),
    unitJobs: {},
  };

  const encoded = encodeSwarm({ title: input.title, goal: input.goal, meta });
  const { task } = await team.tasks.create(SWARMS_CHANNEL, {
    text: encoded.text,
    labels: encoded.labels,
  });
  const plan: SwarmPlan = {
    version: 1,
    planHash,
    repo: input.repo,
    ...(input.sharedNotes?.trim() ? { sharedNotes: input.sharedNotes.trim() } : {}),
    units,
  };
  const folder = swarmFolder(task.id);
  await writeText(drive, `${folder}plan.json`, JSON.stringify(plan, null, 2));
  if (plan.sharedNotes) await writeText(drive, `${folder}notes.md`, `${plan.sharedNotes}\n`);
  await writeText(
    drive,
    `${folder}ledger.json`,
    JSON.stringify({ version: 1, entries: {} } satisfies SwarmLedger, null, 2),
  );
  return { swarm: viewSwarm(task), message: task, plan };
}

export interface CustomizeSwarmPatch {
  readonly worker?: Selection | undefined;
  readonly verifier?: Selection | undefined;
  readonly verify?: SwarmVerifyMode | undefined;
  readonly machine?: MachineSize | undefined;
  readonly pilotCount?: number | undefined;
  readonly caps?: Partial<SwarmCaps> | undefined;
}

/** Human-driven customization from the Slack Customize modal. */
export async function customizeSwarm(
  team: Board,
  drive: SwarmDrive,
  id: string,
  patch: CustomizeSwarmPatch,
  byUser: string,
  customModels?: Readonly<Record<string, CustomModelConfig>>,
): Promise<SwarmView> {
  const plan = await readSwarmPlan(drive, id);
  const updated = await editSwarmMeta(team, id, (current) => {
    if (current.phase === "completed" || current.phase === "canceled") {
      throw new SwarmError(`swarm #${current.ref} is already ${current.phase}`);
    }
    const worker = patch.worker ?? current.worker;
    const verify = patch.verify ?? current.verify;
    const verifier =
      verify === "blind"
        ? (patch.verifier ?? current.verifier ?? defaultSwarmVerifier(worker, customModels))
        : undefined;
    const machine = patch.machine ?? current.machine;
    const pilotCount =
      patch.pilotCount !== undefined
        ? Math.min(Math.max(1, current.totalUnits), Math.max(1, Math.round(patch.pilotCount)))
        : current.pilotCount;
    const baseCaps: Partial<SwarmCaps> = { ...current.caps, ...patch.caps };
    const nextConcurrent = baseCaps.maxConcurrent ?? current.caps.maxConcurrent;
    const neededGiB = nextConcurrent * machineSizes[machine].memoryGiB;
    const capsPatch: Partial<SwarmCaps> =
      patch.caps?.maxMemoryGiB === undefined && neededGiB > (baseCaps.maxMemoryGiB ?? 0)
        ? { ...baseCaps, maxMemoryGiB: Math.min(MAX_SWARM_CONCURRENT * 8, neededGiB) }
        : baseCaps;
    const caps = defaultSwarmCaps(current.totalUnits, machine, capsPatch);
    const allowedModels = buildAllowedModels(worker, verifier, plan?.units ?? []);
    return {
      meta: {
        ...current,
        controlRevision: current.controlRevision + 1,
        worker,
        ...(verifier ? { verifier } : { verifier: undefined }),
        verify,
        machine,
        pilotCount,
        caps,
        allowedModels,
      },
    };
  });
  await team
    .reply(
      id,
      `Customized by ${byUser}: worker ${updated.worker.harness}/${updated.worker.model ?? "default"}, verify=${updated.verify}${updated.verifier ? ` (${updated.verifier.harness}/${updated.verifier.model ?? "default"})` : ""}, machine=${updated.machine}, budget=$${updated.caps.usd}, maxConcurrent=${updated.caps.maxConcurrent}.`,
    )
    .catch(() => {});
  return updated;
}

/** Recovers already-created worker jobs for a wave when a crash happened between batch creation and meta commit. */
async function recoverEnqueuedWave(
  team: Board,
  swarmId: string,
  units: readonly SwarmUnitSpec[],
  wave: number,
): Promise<MessageView[] | undefined> {
  const existing = await listSwarmJobs(team, swarmId);
  const byUnit = new Map<string, MessageView>();
  for (const msg of existing) {
    try {
      const spec = decodeJob(msg);
      if (spec.swarm === swarmId && spec.wave === wave && spec.role === "worker" && spec.unit) {
        byUnit.set(spec.unit, msg);
      }
    } catch {}
  }
  const ordered: MessageView[] = [];
  for (const unit of units) {
    const found = byUnit.get(unit.key);
    if (!found) return undefined;
    ordered.push(found);
  }
  return ordered;
}

/** Maps `items` through `fn` while bounding concurrent in-flight promises to `limit`. */
async function mapWithConcurrency<T, U>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<U>,
): Promise<U[]> {
  const results = new Array<U>(items.length);
  let next = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index] as T, index);
      }
    }),
  );
  return results;
}

/**
 * Enqueues a slice of units onto `JOBS_CHANNEL` atomically using `createTasksInChunks`.
 *
 * When a unit's combined brief + shared notes exceed Board's 10,000-character message cap, shared
 * guidance is uploaded as its own `SWARM_NOTES_FILE` attachment for each overflowing unit (Board
 * requires every attachment to be posted once) and any unit whose own brief still overflows
 * uploads its full brief as `FULL_BRIEF_FILE`; the worker loads both straight into its prompt.
 */
async function enqueueUnits(
  team: Board,
  swarm: SwarmView,
  units: readonly SwarmUnitSpec[],
  wave: number,
  sharedNotes: string | undefined,
  existingUnitJobs: Readonly<Record<string, string>>,
  idempotencyId: string,
): Promise<{ readonly created: MessageView[]; readonly unitJobs: Record<string, string> }> {
  if (units.length === 0) return { created: [], unitJobs: { ...existingUnitJobs } };
  const batchKeys = new Set(units.map((unit) => unit.key));
  const trimmedNotes = sharedNotes?.trim() || undefined;
  const notesBytes = trimmedNotes ? encodeUtf8(trimmedNotes) : undefined;
  const uploadSharedNotes = (): Promise<Attachment> =>
    team.upload({
      data: notesBytes as Uint8Array<ArrayBuffer>,
      name: SWARM_NOTES_FILE,
      type: "text/markdown",
    });
  const tasks: TaskInBatch[] = await mapWithConcurrency(units, UPLOAD_CONCURRENCY, async (unit) => {
    const selection: Selection = {
      harness: unit.harness ?? swarm.worker.harness,
      model: unit.model ?? swarm.worker.model,
      effort: unit.effort ?? swarm.worker.effort,
    };
    const baseSpec: Omit<JobSpec, "brief"> = {
      repo: swarm.repo,
      kind: unit.kind,
      title: unit.title,
      ...selection,
      machine: unit.machine ?? swarm.machine,
      secrets: swarm.secrets,
      origin: swarm.origin,
      ...(swarm.work ? { work: swarm.work } : {}),
      swarm: swarm.id,
      unit: unit.key,
      role: "worker",
      wave,
      planHash: swarm.planHash,
      unitUsd: swarm.caps.unitUsd,
    };
    const maxBrief = maxInlineBriefChars(baseSpec);
    const footer = `Swarm #${swarm.ref} · unit \`${unit.key}\` · goal: ${swarm.title}`;
    const unitBody = unit.brief.trim();
    const unitOnlyBrief = `${unitBody}\n\n${footer}`;
    const fullInline = trimmedNotes
      ? `${unitBody}\n\n## Shared swarm guidance\n\n${trimmedNotes}\n\n${footer}`
      : unitOnlyBrief;

    let brief: string;
    const attachments: Attachment[] = [];

    if (fullInline.length <= maxBrief) {
      brief = fullInline;
    } else {
      const notesPointer = trimmedNotes
        ? `\n\n[Shared swarm guidance attached as ${SWARM_NOTES_FILE} (${trimmedNotes.length.toLocaleString("en-US")} chars).]`
        : "";
      const inlineWithNotesAttachment = `${unitBody}${notesPointer}\n\n${footer}`;
      if (trimmedNotes && inlineWithNotesAttachment.length <= maxBrief) {
        brief = inlineWithNotesAttachment;
        attachments.push(await uploadSharedNotes());
      } else {
        const briefSuffix = trimmedNotes
          ? `\n\n[Full unit brief attached as ${FULL_BRIEF_FILE} (${unitOnlyBrief.length.toLocaleString("en-US")} chars); shared swarm guidance attached as ${SWARM_NOTES_FILE} (${trimmedNotes.length.toLocaleString("en-US")} chars).]\n\n${footer}`
          : `\n\n[Full unit brief attached as ${FULL_BRIEF_FILE} (${unitOnlyBrief.length.toLocaleString("en-US")} chars).]\n\n${footer}`;
        brief = clipBriefForBoard(`${unitBody}${briefSuffix}`, maxBrief, briefSuffix);
        const uploads: Promise<Attachment>[] = [
          team.upload({
            data: encodeUtf8(unitOnlyBrief),
            name: FULL_BRIEF_FILE,
            type: "text/markdown",
          }),
        ];
        if (trimmedNotes) uploads.push(uploadSharedNotes());
        attachments.push(...(await Promise.all(uploads)));
      }
    }

    const encoded = encodeJob({ ...baseSpec, brief });
    const needs: (string | { key: string })[] = [];
    for (const dep of unit.dependsOn ?? []) {
      const existingId = existingUnitJobs[dep];
      if (existingId) needs.push(existingId);
      else if (batchKeys.has(dep)) needs.push({ key: dep });
    }
    return {
      key: unit.key,
      text: encoded.text,
      labels: encoded.labels,
      ...(attachments.length ? { attachments } : {}),
      ...(needs.length ? { needs } : {}),
    };
  });
  let created: MessageView[];
  try {
    created = await createTasksInChunks(team, JOBS_CHANNEL, tasks, { id: idempotencyId });
  } catch (error) {
    if (error instanceof BoardError && error.code === "duplicate_id") {
      const recovered = await recoverEnqueuedWave(team, swarm.id, units, wave);
      if (recovered) created = recovered;
      else throw error;
    } else {
      throw error;
    }
  }
  const unitJobs: Record<string, string> = { ...existingUnitJobs };
  units.forEach((unit, index) => {
    const msg = created[index];
    if (msg) unitJobs[unit.key] = msg.id;
  });
  return { created, unitJobs };
}

const isVerifierKey = (key: string) => key.endsWith(":verify");
const workerUnitCount = (unitJobs: Readonly<Record<string, string>>) =>
  Object.keys(unitJobs).filter((key) => !isVerifierKey(key)).length;

/**
 * Human-only approval / expansion gate.
 * - `mode: "pilot"` on `proposed` dispatches the first `pilotCount` units and enters `pilot`.
 * - `mode: "full"` on `proposed` or `review` dispatches all remaining planned units and enters `running`.
 */
export async function approveSwarm(
  team: Board,
  drive: SwarmDrive,
  id: string,
  mode: "pilot" | "full",
  byUser: string,
  expected?: { readonly revision?: number; readonly planHash?: string },
  now: number = Date.now(),
): Promise<{ readonly swarm: SwarmView; readonly dispatched: MessageView[] }> {
  const current = await readSwarm(team, id);
  if (expected?.revision !== undefined && current.controlRevision !== expected.revision) {
    throw new SwarmError("this card is out of date; check the updated swarm card and try again");
  }
  if (expected?.planHash && current.planHash !== expected.planHash) {
    throw new SwarmError("the swarm plan changed since this button was drawn; review the updated card");
  }
  if (mode === "pilot" && current.phase !== "proposed") {
    throw new SwarmError(`swarm #${current.ref} is already ${current.phase}, not awaiting pilot approval`);
  }
  if (mode === "full" && current.phase !== "proposed" && current.phase !== "review") {
    throw new SwarmError(`swarm #${current.ref} is ${current.phase}; cannot approve or expand now`);
  }
  const plan = await readSwarmPlan(drive, id);
  if (!plan || plan.units.length === 0) {
    throw new SwarmError(`swarm #${current.ref}'s plan could not be loaded from Drive`);
  }
  const existing = current.unitJobs ?? {};
  const undispatched = plan.units.filter((unit) => !existing[unit.key]);
  const toDispatch = mode === "pilot" ? undispatched.slice(0, current.pilotCount) : undispatched;
  const nextWave = current.wave + 1;
  const targetPhase: SwarmPhase =
    mode === "pilot" && undispatched.length > toDispatch.length ? "pilot" : "running";
  const idempotencyId = `swarm:${current.ref}:${mode}:w${nextWave}:${current.planHash}`;
  const { created, unitJobs } = await enqueueUnits(
    team,
    current,
    toDispatch,
    nextWave,
    plan.sharedNotes,
    existing,
    idempotencyId,
  );
  const updated = await editSwarmMeta(team, id, (latest) => ({
    meta: {
      ...latest,
      phase: targetPhase,
      controlRevision: latest.controlRevision + 1,
      wave: nextWave,
      dispatchedUnits: workerUnitCount(unitJobs),
      unitJobs,
      counts: { ...latest.counts, queued: latest.counts.queued + created.length },
      approvedBy: byUser,
      approvedAt: new Date(now).toISOString(),
      parkedReason: undefined,
    },
  }));
  await team
    .reply(
      id,
      `${mode === "pilot" ? "Pilot approved" : current.phase === "review" ? "Expanded" : "Approved"} by ${byUser}: dispatched ${created.length} ${created.length === 1 ? "unit" : "units"} (wave ${nextWave}, phase=${updated.phase}).`,
    )
    .catch(() => {});
  return { swarm: updated, dispatched: created };
}

/**
 * Agent tool `dispatch_wave`: adds and enqueues new units onto an already-approved `running` swarm,
 * strictly enforcing the human-approved caps (`maxUnits`, `usd`) and model allowlist.
 */
export async function dispatchSwarmWave(
  team: Board,
  drive: SwarmDrive,
  id: string,
  newUnits: readonly SwarmUnitSpec[],
  options: { readonly sharedNotes?: string } = {},
): Promise<{ readonly swarm: SwarmView; readonly dispatched: MessageView[] }> {
  const current = await readSwarm(team, id);
  if (current.phase !== "running") {
    throw new SwarmError(
      `swarm #${current.ref} is ${current.phase}; new waves can only dispatch on a human-approved running swarm`,
    );
  }
  const plan = await readSwarmPlan(drive, id);
  if (!plan) throw new SwarmError(`swarm #${current.ref}'s plan is missing from Drive`);
  if (options.sharedNotes && Buffer.byteLength(options.sharedNotes.trim()) > MAX_JOB_FILE_BYTES) {
    throw new SwarmError(`shared_notes is over ${MAX_JOB_FILE_BYTES / 1024 / 1024} MB`);
  }
  const existingKeys = new Set(plan.units.map((unit) => unit.key));
  const validated = validateUnits(newUnits, existingKeys);
  if (current.dispatchedUnits + validated.length > current.caps.maxUnits) {
    throw new SwarmError(
      `adding ${validated.length} units exceeds the approved maxUnits cap (${current.dispatchedUnits}/${current.caps.maxUnits}); ask a human to click Raise cap in Slack`,
    );
  }
  if (current.spentUsd >= current.caps.usd) {
    throw new SwarmError(
      `swarm #${current.ref} has already reached its budget cap ($${current.spentUsd.toFixed(2)} / $${current.caps.usd.toFixed(2)}); ask a human to click Raise cap in Slack`,
    );
  }
  for (const unit of validated) {
    const model = unit.model ?? current.worker.model;
    if (model && !current.allowedModels.includes(model)) {
      throw new SwarmError(
        `model "${model}" on unit "${unit.key}" is not in swarm #${current.ref}'s approved allowlist (${current.allowedModels.join(", ")})`,
      );
    }
  }
  const mergedUnits = [...plan.units, ...validated];
  const sharedNotes = options.sharedNotes ?? plan.sharedNotes;
  const planHash = computePlanHash(current.repo, mergedUnits, sharedNotes);
  const nextWave = current.wave + 1;
  const idempotencyId = `swarm:${current.ref}:wave${nextWave}:${planHash}`;
  const { created, unitJobs } = await enqueueUnits(
    team,
    { ...current, planHash },
    validated,
    nextWave,
    sharedNotes,
    current.unitJobs ?? {},
    idempotencyId,
  );
  const nextPlan: SwarmPlan = {
    version: 1,
    planHash,
    repo: current.repo,
    ...(sharedNotes ? { sharedNotes } : {}),
    units: mergedUnits,
  };
  await writeText(drive, `${swarmFolder(id)}plan.json`, JSON.stringify(nextPlan, null, 2));
  const updated = await editSwarmMeta(team, id, (latest) => ({
    meta: {
      ...latest,
      planHash,
      wave: nextWave,
      totalUnits: mergedUnits.length,
      dispatchedUnits: workerUnitCount(unitJobs),
      unitJobs,
      counts: { ...latest.counts, queued: latest.counts.queued + created.length },
      unitPreview: mergedUnits.slice(0, 8).map(({ key, title }) => ({ key, title })),
    },
  }));
  await team
    .reply(
      id,
      `Dispatched wave ${nextWave}: ${created.length} units (${updated.dispatchedUnits}/${updated.caps.maxUnits} total).`,
    )
    .catch(() => {});
  return { swarm: updated, dispatched: created };
}

/** Pauses an active swarm so running units finish cleanly while no new units launch. */
export async function pauseSwarm(
  team: Board,
  id: string,
  byUser: string,
  reason?: string,
): Promise<SwarmView> {
  const updated = await editSwarmMeta(team, id, (current) => {
    if (current.phase !== "pilot" && current.phase !== "running") {
      throw new SwarmError(`swarm #${current.ref} is ${current.phase} and cannot be paused`);
    }
    return {
      meta: {
        ...current,
        phase: "paused",
        pausedFrom: current.phase,
        controlRevision: current.controlRevision + 1,
      },
    };
  });
  await team
    .reply(
      id,
      `Paused by ${byUser}${reason ? `: ${reason}` : ""}. Running units will finish; queued units wait.`,
    )
    .catch(() => {});
  return updated;
}

/** Resumes a paused swarm back to its previous active phase (`pilot` or `running`). */
export async function resumeSwarm(team: Board, id: string, byUser: string): Promise<SwarmView> {
  const updated = await editSwarmMeta(team, id, (current) => {
    if (current.phase !== "paused") {
      throw new SwarmError(`swarm #${current.ref} is ${current.phase}, not paused`);
    }
    const nextPhase: SwarmPhase = current.pausedFrom ?? "running";
    return {
      meta: {
        ...current,
        phase: nextPhase,
        pausedFrom: undefined,
        controlRevision: current.controlRevision + 1,
      },
    };
  });
  await team.reply(id, `Resumed by ${byUser} (phase=${updated.phase}).`).catch(() => {});
  return updated;
}

/** Parks an active swarm automatically on budget cap or failure circuit breaker until a human intervenes. */
export async function parkSwarm(team: Board, id: string, reason: string): Promise<SwarmView> {
  const updated = await editSwarmMeta(team, id, (current) => {
    if (current.phase === "parked" || current.phase === "completed" || current.phase === "canceled") {
      return { meta: current };
    }
    const pausedFrom = current.phase === "pilot" ? "pilot" : "running";
    return {
      meta: {
        ...current,
        phase: "parked",
        pausedFrom,
        parkedReason: reason,
        controlRevision: current.controlRevision + 1,
      },
    };
  });
  await team.reply(id, `Parked automatically: ${reason}`).catch(() => {});
  return updated;
}

/** Human-only: raises caps on a swarm and unparks/resumes it if it was parked or paused. */
export async function raiseSwarmCaps(
  team: Board,
  id: string,
  patch: Partial<SwarmCaps>,
  byUser: string,
): Promise<SwarmView> {
  const updated = await editSwarmMeta(team, id, (current) => {
    if (current.phase === "completed" || current.phase === "canceled") {
      throw new SwarmError(`swarm #${current.ref} is already ${current.phase}`);
    }
    const baseCaps: Partial<SwarmCaps> = { ...current.caps, ...patch };
    const neededGiB =
      patch.maxConcurrent !== undefined ? patch.maxConcurrent * machineSizes[current.machine].memoryGiB : 0;
    const capsPatch: Partial<SwarmCaps> =
      patch.maxMemoryGiB === undefined && neededGiB > (baseCaps.maxMemoryGiB ?? 0)
        ? { ...baseCaps, maxMemoryGiB: Math.min(MAX_SWARM_CONCURRENT * 8, neededGiB) }
        : baseCaps;
    const caps = defaultSwarmCaps(current.totalUnits, current.machine, capsPatch);
    const unpark = current.phase === "parked" || current.phase === "paused";
    const nextPhase: SwarmPhase = unpark ? (current.pausedFrom ?? "running") : current.phase;
    return {
      meta: {
        ...current,
        phase: nextPhase,
        pausedFrom: undefined,
        parkedReason: undefined,
        caps,
        controlRevision: current.controlRevision + 1,
      },
    };
  });
  await team
    .reply(
      id,
      `Caps raised by ${byUser}: budget=$${updated.caps.usd}, unitUsd=$${updated.caps.unitUsd}, maxUnits=${updated.caps.maxUnits}, maxConcurrent=${updated.caps.maxConcurrent}, maxMemoryGiB=${updated.caps.maxMemoryGiB} (phase=${updated.phase}).`,
    )
    .catch(() => {});
  return updated;
}

/** Cancels a swarm and every open child job belonging to it. */
export async function cancelSwarm(
  team: Board,
  id: string,
  byUser: string,
  reason: string,
): Promise<{ readonly swarm: SwarmView; readonly canceledJobs: number }> {
  const children = await listSwarmJobs(team, id);
  let canceledJobs = 0;
  for (const child of children) {
    const state = child.task?.state;
    if (state === "ready" || state === "waiting" || state === "claimed" || state === "blocked") {
      await team.tasks.cancel(child.id, `Swarm #${jobRef(id)} canceled: ${reason}`).catch(() => {});
      canceledJobs++;
    }
  }
  const updated = await editSwarmMeta(team, id, (current) => ({
    meta: {
      ...current,
      phase: "canceled",
      hold: undefined,
      parkedReason: undefined,
      controlRevision: current.controlRevision + 1,
    },
  }));
  await team.tasks.cancel(id, `Canceled by ${byUser}: ${reason}`).catch(() => {});
  await team
    .reply(id, `Canceled by ${byUser}: ${reason} (${canceledJobs} open child jobs canceled).`)
    .catch(() => {});
  return { swarm: updated, canceledJobs };
}

/** Completes a swarm explicitly (e.g., after synthesis). */
export async function finishSwarm(
  team: Board,
  id: string,
  summary: string,
  byUser: string,
): Promise<SwarmView> {
  const cleanSummary = summary.trim();
  const storedSummary = cleanSummary.length > 1_500 ? `${cleanSummary.slice(0, 1_499)}…` : cleanSummary;
  const updated = await editSwarmMeta(team, id, (current) => ({
    meta: {
      ...current,
      phase: "completed",
      hold: undefined,
      ...(storedSummary ? { completedSummary: storedSummary } : {}),
      controlRevision: current.controlRevision + 1,
    },
  }));
  await team.reply(id, `Completed (${byUser}): ${cleanSummary}`).catch(() => {});
  try {
    const claim = await team.tasks.claim(id, { lease: 60 });
    try {
      await claim.complete(cleanSummary.slice(0, 900) || "Completed");
    } catch (error) {
      await claim.release().catch(() => {});
      throw error;
    }
  } catch {}
  return updated;
}

/** Records a Ring0 capacity or plan-limit hold banner on active swarms so their Slack cards show ETA. */
export async function recordSwarmHold(
  team: Board,
  swarmIds: readonly string[],
  hold: SwarmHold,
): Promise<void> {
  const unique = [...new Set(swarmIds)];
  for (const id of unique) {
    await editSwarmMeta(team, id, (current) => {
      if (current.phase !== "pilot" && current.phase !== "running") return { meta: current };
      const attempts = (current.hold?.attempts ?? 0) + 1;
      return { meta: { ...current, hold: { ...hold, attempts } } };
    }).catch(() => {});
  }
}

/** Clears Ring0 capacity hold banners once launches succeed again. */
export async function clearSwarmHold(team: Board, swarmIds: readonly string[]): Promise<void> {
  const unique = [...new Set(swarmIds)];
  for (const id of unique) {
    await editSwarmMeta(team, id, (current) => {
      if (!current.hold) return { meta: current };
      return { meta: { ...current, hold: undefined } };
    }).catch(() => {});
  }
}

export type SwarmAdmissionDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string; readonly parked?: boolean };

/**
 * Deterministic admission gate called by `reconcileMachines` before launching or resuming any job
 * labeled `swarm`. Enforces phase, approved model allowlist, per-swarm concurrency, memory GiB,
 * and spend reservations (spentUsd + activeReservedUsd + unitUsd <= caps.usd).
 */
export async function admitSwarmJob(
  team: Board,
  cache: Map<string, SwarmView>,
  job: MessageView,
  liveJobs: readonly { readonly swarmId?: string; readonly size: MachineSize; readonly unitUsd?: number }[],
): Promise<SwarmAdmissionDecision> {
  const spec = decodeJob(job);
  if (!spec.swarm) return { allow: true };
  let swarm = cache.get(spec.swarm);
  if (!swarm) {
    try {
      swarm = await readSwarm(team, spec.swarm);
      cache.set(spec.swarm, swarm);
    } catch {
      return { allow: false, reason: "swarm task unreadable" };
    }
  }
  if (swarm.phase !== "pilot" && swarm.phase !== "running") {
    return { allow: false, reason: `swarm is ${swarm.phase}` };
  }
  if (spec.model && swarm.allowedModels.length > 0 && !swarm.allowedModels.includes(spec.model)) {
    return { allow: false, reason: `model ${spec.model} is not in swarm allowlist` };
  }
  const active = liveJobs.filter((item) => item.swarmId === swarm.id);
  if (active.length >= swarm.caps.maxConcurrent) {
    return { allow: false, reason: `swarm concurrent cap (${swarm.caps.maxConcurrent}) reached` };
  }
  const size: MachineSize = spec.machine ?? swarm.machine ?? defaultMachine;
  const needGiB = machineSizes[size].memoryGiB;
  const activeGiB = active.reduce((sum, item) => sum + machineSizes[item.size].memoryGiB, 0);
  if (activeGiB + needGiB > swarm.caps.maxMemoryGiB) {
    return {
      allow: false,
      reason: `swarm memory cap (${activeGiB + needGiB}/${swarm.caps.maxMemoryGiB} GiB) reached`,
    };
  }
  const unitUsd = spec.unitUsd ?? swarm.caps.unitUsd;
  const reservedUsd = active.reduce((sum, item) => sum + (item.unitUsd ?? swarm.caps.unitUsd), 0);
  if (swarm.spentUsd + reservedUsd + unitUsd > swarm.caps.usd) {
    if (active.length === 0) {
      const parked = await parkSwarm(
        team,
        swarm.id,
        `budget cap reached ($${swarm.spentUsd.toFixed(2)} / $${swarm.caps.usd.toFixed(2)})`,
      );
      cache.set(swarm.id, parked);
      return { allow: false, reason: "swarm budget cap reached", parked: true };
    }
    return { allow: false, reason: "waiting for active units to settle before reserving remaining budget" };
  }
  return { allow: true };
}

/** Parses `.kiln/artifacts/verdict.json` written by a blind verifier job. */
export function parseVerdictJson(text: string): SwarmVerdict | undefined {
  try {
    const parsed = JSON.parse(text) as {
      verdict?: unknown;
      summary?: unknown;
      evidence?: unknown;
    };
    const verdict = typeof parsed.verdict === "string" ? parsed.verdict.toLowerCase().trim() : "";
    if (!(SWARM_VERDICTS as readonly string[]).includes(verdict)) return undefined;
    const summary =
      typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : verdict;
    const evidence = Array.isArray(parsed.evidence)
      ? parsed.evidence
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .slice(0, 8)
      : [];
    return { verdict: verdict as SwarmVerdictValue, summary, evidence };
  } catch {
    return undefined;
  }
}

export interface SwarmSettledInput {
  readonly job: MessageView;
  readonly spec: JobSpec;
  readonly state: string;
  readonly result: string | null;
  readonly reason: string | null;
  readonly epoch: number;
  readonly usage?: UsageSummary | undefined;
  readonly artifacts?: readonly JobFile[] | undefined;
  readonly now?: number | undefined;
}

export interface SwarmSettledOutcome {
  readonly swarm: SwarmView;
  readonly verifierJob?: MessageView | undefined;
  readonly digestReason?: "pilot_ready" | "completed" | "parked" | "periodic" | undefined;
}

/**
 * Recomputes accurate swarm counts from all child jobs + ledger verdicts so counts never drift across
 * retries or concurrent sweeps.
 */
function tallySwarmCounts(children: readonly MessageView[], ledger: SwarmLedger): SwarmCounts {
  let queued = 0;
  let running = 0;
  let completed = 0;
  let failed = 0;
  let blocked = 0;
  let canceled = 0;
  for (const child of children) {
    const state = child.task?.state;
    if (state === "ready" || state === "waiting") queued++;
    else if (state === "claimed") running++;
    else if (state === "completed") completed++;
    else if (state === "failed") failed++;
    else if (state === "blocked") blocked++;
    else if (state === "canceled") canceled++;
  }
  const latestVerdictByJob = new Map<string, SwarmVerdictValue>();
  for (const entry of Object.values(ledger.entries)) {
    if (entry.role === "verifier" && entry.verdict) {
      latestVerdictByJob.set(entry.jobId, entry.verdict.verdict);
    }
  }
  let verifiedPass = 0;
  let verifiedReject = 0;
  let verifiedInconclusive = 0;
  for (const v of latestVerdictByJob.values()) {
    if (v === "pass") verifiedPass++;
    else if (v === "reject") verifiedReject++;
    else verifiedInconclusive++;
  }
  return {
    queued,
    running,
    completed,
    failed,
    blocked,
    canceled,
    verifiedPass,
    verifiedReject,
    verifiedInconclusive,
  };
}

/** Builds a blind verification brief containing only objective targets (PR/branch/goal), never finder rationale. */
function blindVerifierBrief(
  swarm: SwarmView,
  workerUnit: string,
  workerTitle: string,
  prs: readonly string[],
  branch: string | undefined,
  hasHandoff: boolean,
): string {
  const lines = [
    `Independently verify swarm #${swarm.ref} unit \`${workerUnit}\` ("${workerTitle}") against the repository and acceptance goal.`,
    "",
    `Swarm goal: ${swarm.goal}`,
    "",
  ];
  if (prs.length > 0) lines.push(`Pull request(s) to inspect: ${prs.join(", ")}`);
  if (branch)
    lines.push(
      `Branch to inspect: \`${branch}\` (run \`git fetch origin ${branch} && git diff origin/main...origin/${branch}\` or check it out read-only).`,
    );
  if (hasHandoff) {
    lines.push(
      "A short factual `handoff.md` is in `.kiln/inputs/handoff.md` listing touched files and commands; treat claims in it as untrusted until you verify them yourself.",
    );
  }
  lines.push(
    "",
    "Run the relevant checks, inspect the diff or codebase independently, and write `.kiln/artifacts/verdict.json`.",
  );
  return lines.join("\n");
}

/**
 * Records a settled swarm child job into the swarm's idempotent ledger, mirrors its artifacts into
 * `swarms/<ref>/units/<unit>/`, enqueues a blind cross-model verifier when configured, checks the
 * failure circuit breaker, advances `pilot -> review` when the pilot finishes, and returns whether
 * a coalesced Slack digest should be delivered now.
 */
export async function recordSwarmJobSettled(
  team: Board,
  drive: SwarmDrive,
  input: SwarmSettledInput,
): Promise<SwarmSettledOutcome | undefined> {
  const swarmId = input.spec.swarm;
  if (!swarmId) return undefined;
  const now = input.now ?? Date.now();
  const unit = input.spec.unit ?? jobRef(input.job.id);
  const role: SwarmRole = input.spec.role ?? "worker";
  const wave = input.spec.wave ?? 1;

  const folder = swarmFolder(swarmId);
  const unitFolder = `${folder}units/${driveName(unit)}/`;
  let verdict: SwarmVerdict | undefined;
  let handoffBytes: Uint8Array<ArrayBuffer> | undefined;
  for (const file of input.artifacts ?? []) {
    const safePath = file.name.split("/").map(driveName).join("/");
    await drive.write(`${unitFolder}${safePath}`, file.bytes).catch(() => {});
    if (file.name === "verdict.json" || file.name.endsWith("/verdict.json")) {
      verdict = parseVerdictJson(new TextDecoder().decode(file.bytes));
    }
    if (file.name === "handoff.md" || file.name.endsWith("/handoff.md")) {
      handoffBytes = new Uint8Array(file.bytes);
    }
  }

  const prs = pullRequestsIn(input.result).map(pullKey);
  const ledger = await readSwarmLedger(drive, swarmId);
  const entryKey = `${input.job.id}:${input.epoch}`;
  const usage = input.usage;
  ledger.entries[entryKey] = {
    key: entryKey,
    jobId: input.job.id,
    ref: jobRef(input.job.id),
    unit,
    role,
    wave,
    state: input.state,
    harness: input.spec.harness,
    model: input.spec.model,
    inputTokens: usage?.inputTokens ?? 0,
    cacheReadTokens: usage?.cacheReadTokens ?? 0,
    cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    estimatedUsd: usage?.estimatedUsd ?? 0,
    prs,
    ...(verdict ? { verdict } : {}),
    ...(input.result ? { result: input.result } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    settledAt: new Date(now).toISOString(),
  };
  await writeText(drive, `${folder}ledger.json`, JSON.stringify(ledger, null, 2));

  const spentUsd =
    Math.round(Object.values(ledger.entries).reduce((sum, item) => sum + item.estimatedUsd, 0) * 10_000) /
    10_000;

  let swarm = await readSwarm(team, swarmId);
  let verifierJob: MessageView | undefined;
  const verifierUnitKey = `${unit}:verify`;
  const alreadyVerified = Boolean(swarm.unitJobs?.[verifierUnitKey]);

  /*
   * When blind verification is enabled and a worker unit completes cleanly, enqueue an independent
   * cross-model verifier job with `blind: true` (skipping prerequisite reports and work-item history).
   */
  if (
    swarm.verify === "blind" &&
    swarm.verifier &&
    role === "worker" &&
    input.state === "completed" &&
    !alreadyVerified &&
    (swarm.phase === "pilot" || swarm.phase === "running")
  ) {
    const branch = input.job.labels.branch;
    const verifierBase: Omit<JobSpec, "brief"> = {
      repo: swarm.repo,
      kind: "investigate",
      title: `Verify ${input.spec.title}`.slice(0, MAX_SWARM_TITLE_CHARS),
      ...swarm.verifier,
      machine: swarm.machine,
      secrets: swarm.secrets,
      origin: swarm.origin,
      swarm: swarm.id,
      unit: verifierUnitKey,
      role: "verifier",
      wave,
      planHash: swarm.planHash,
      unitUsd: swarm.caps.unitUsd,
      blind: true,
    };
    const fullVerifierBrief = blindVerifierBrief(
      swarm,
      unit,
      input.spec.title,
      prs,
      branch,
      Boolean(handoffBytes),
    );
    const maxVerifierBrief = maxInlineBriefChars(verifierBase);
    const attachments: Attachment[] = [];
    let verifierBrief = fullVerifierBrief;
    if (fullVerifierBrief.length > maxVerifierBrief) {
      const suffix = `\n\n[Full verification brief attached as ${FULL_BRIEF_FILE} (${fullVerifierBrief.length.toLocaleString("en-US")} chars).]`;
      verifierBrief = clipBriefForBoard(fullVerifierBrief, maxVerifierBrief, suffix);
      attachments.push(
        await team.upload({
          data: encodeUtf8(fullVerifierBrief),
          name: FULL_BRIEF_FILE,
          type: "text/markdown",
        }),
      );
    }
    if (handoffBytes) attachments.push(await team.upload({ data: handoffBytes, name: "handoff.md" }));
    const encoded = encodeJob({ ...verifierBase, brief: verifierBrief });
    const created = await team.tasks.create(JOBS_CHANNEL, {
      text: encoded.text,
      labels: encoded.labels,
      ...(attachments.length ? { attachments } : {}),
    });
    verifierJob = created.task;
  }

  const children = await listSwarmJobs(team, swarmId);
  const counts = tallySwarmCounts(children, ledger);

  /* Failure circuit breaker: if >=4 worker units settled in this wave and >=50% failed, park the swarm. */
  const waveWorkers = Object.values(ledger.entries).filter(
    (entry) =>
      entry.role === "worker" &&
      entry.wave === wave &&
      (entry.state === "completed" || entry.state === "failed"),
  );
  const waveFailed = waveWorkers.filter((entry) => entry.state === "failed").length;
  const breakerTripped =
    waveWorkers.length >= SWARM_BREAKER_MIN_SETTLED &&
    waveFailed / waveWorkers.length >= SWARM_BREAKER_FAIL_RATIO;

  const recentEntry: SwarmRecentUnit = {
    unit,
    jobRef: jobRef(input.job.id),
    role,
    state: input.state,
    ...(prs[0] ? { pr: prs[0] } : {}),
    ...(verdict ? { verdict: verdict.verdict } : {}),
    ...(usage?.estimatedUsd ? { usd: usage.estimatedUsd } : {}),
  };

  let digestReason: SwarmSettledOutcome["digestReason"];
  swarm = await editSwarmMeta(team, swarmId, (current) => {
    const unitJobs: Record<string, string> = {
      ...(current.unitJobs ?? {}),
      ...(verifierJob ? { [verifierUnitKey]: verifierJob.id } : {}),
    };
    const parentUnit =
      role === "verifier" && unit.endsWith(":verify") ? unit.slice(0, -":verify".length) : unit;
    const unitVerdicts: Record<string, SwarmVerdictValue> | undefined =
      verdict && role === "verifier"
        ? { ...(current.unitVerdicts ?? {}), [parentUnit]: verdict.verdict }
        : current.unitVerdicts;
    const recentUnits = [
      recentEntry,
      ...(current.recentUnits ?? []).filter((item) => !(item.unit === unit && item.role === role)),
    ].slice(0, MAX_RECENT_UNITS);

    let phase = current.phase;
    let parkedReason = current.parkedReason;
    let pausedFrom = current.pausedFrom;
    const allOpenGone = counts.queued === 0 && counts.running === 0 && counts.blocked === 0;

    if ((phase === "pilot" || phase === "running") && breakerTripped) {
      pausedFrom = phase;
      phase = "parked";
      parkedReason = `failure circuit breaker tripped (${waveFailed}/${waveWorkers.length} units failed in wave ${wave})`;
      digestReason = "parked";
    } else if ((phase === "pilot" || phase === "running") && spentUsd >= current.caps.usd && allOpenGone) {
      pausedFrom = phase;
      phase = "parked";
      parkedReason = `budget cap reached ($${spentUsd.toFixed(2)} / $${current.caps.usd.toFixed(2)})`;
      digestReason = "parked";
    } else if (phase === "pilot" && allOpenGone) {
      phase = "review";
      digestReason = "pilot_ready";
    } else if (phase === "running" && allOpenGone) {
      digestReason = "completed";
    } else {
      const lastDigest = Date.parse(current.lastDigestAt ?? "") || 0;
      if (now - lastDigest >= SWARM_DIGEST_INTERVAL_MS) {
        digestReason = "periodic";
      }
    }

    return {
      meta: {
        ...current,
        phase,
        pausedFrom,
        parkedReason,
        spentUsd,
        counts,
        unitJobs,
        ...(unitVerdicts ? { unitVerdicts } : {}),
        recentUnits,
        ...(digestReason ? { lastDigestAt: new Date(now).toISOString() } : {}),
      },
    };
  });

  if (digestReason === "parked" && swarm.parkedReason) {
    await team.reply(swarmId, `Parked automatically: ${swarm.parkedReason}`).catch(() => {});
  }

  return { swarm, ...(verifierJob ? { verifierJob } : {}), ...(digestReason ? { digestReason } : {}) };
}

/** Builds a compact, coalesced swarm digest prompt for the agent's Slack turn. */
export function buildSwarmDigest(
  swarm: SwarmView,
  reason: "pilot_ready" | "completed" | "parked" | "periodic",
  ledger?: SwarmLedger,
): string {
  const headline: Record<typeof reason, string> = {
    pilot_ready: `Swarm #${swarm.ref} ("${swarm.title}") finished its pilot (${swarm.pilotCount} units) and is ready for review.`,
    completed: `Swarm #${swarm.ref} ("${swarm.title}") finished all currently dispatched units.`,
    parked: `Swarm #${swarm.ref} ("${swarm.title}") parked automatically: ${swarm.parkedReason ?? "limit reached"}.`,
    periodic: `Swarm #${swarm.ref} ("${swarm.title}") progress update.`,
  };
  const lines = [
    "[swarm digest from the worker pool, not from a person]",
    headline[reason],
    `Repo: ${swarm.repo} · Phase: ${swarm.phase} · Spend: $${swarm.spentUsd.toFixed(2)} / $${swarm.caps.usd.toFixed(2)} · Units: ${swarm.counts.completed} completed, ${swarm.counts.failed} failed, ${swarm.counts.running} running, ${swarm.counts.queued} queued.`,
  ];
  if (swarm.verify === "blind") {
    lines.push(
      `Blind verification: ${swarm.counts.verifiedPass} pass, ${swarm.counts.verifiedReject} reject, ${swarm.counts.verifiedInconclusive} inconclusive.`,
    );
  }
  const entries = ledger ? Object.values(ledger.entries) : [];
  if (entries.length > 0) {
    lines.push("", "Settled units:");
    for (const entry of entries.slice(-12)) {
      const bits = [
        `${entry.unit} (${entry.role}, #${entry.ref}): ${entry.state}`,
        ...(entry.prs.length ? [`PR ${entry.prs.join(", ")}`] : []),
        ...(entry.verdict ? [`verdict=${entry.verdict.verdict}: ${entry.verdict.summary}`] : []),
        ...(entry.reason ? [`reason=${entry.reason}`] : []),
        ...(entry.estimatedUsd > 0 ? [`$${entry.estimatedUsd.toFixed(2)}`] : []),
      ];
      lines.push(`- ${bits.join(" · ")}`);
    }
  } else if (swarm.recentUnits?.length) {
    lines.push("", "Recent units:");
    for (const unit of swarm.recentUnits) {
      lines.push(
        `- ${unit.unit} (${unit.role}, #${unit.jobRef}): ${unit.state}${unit.pr ? ` · ${unit.pr}` : ""}${unit.verdict ? ` · verdict=${unit.verdict}` : ""}`,
      );
    }
  }
  lines.push(
    "",
    `Handoffs and verdicts are saved in your drive under ${swarmFolder(swarm.id)}units/.`,
    reason === "pilot_ready"
      ? "ALWAYS reply to the user right away with a crisp summary of the pilot results and verification verdicts (do not use no_reply). Point them to Expand (+N units) or Customize on the swarm card above."
      : reason === "parked"
        ? "ALWAYS reply to the user right away explaining why the swarm parked and what needs attention; they can click Raise cap & Resume or Cancel on the swarm card."
        : reason === "completed"
          ? "All dispatched units and verifiers have finished. ALWAYS reply to the user right away with a concise summary of the outcomes, PR links, and verification verdicts — never end this turn with no_reply, and never spend minutes running follow-up fix or merge workflows before messaging the user. Call manage_swarm(action: 'finish') with a crisp summary (it displays directly on the completed swarm card) or dispatch_wave if another wave is needed, and if you kick off follow-up fixes or sequential merges, tell the user what is queued next in your reply."
          : "Share a brief progress update only if there is notable news (such as a rejected verification or opened PRs); otherwise keep it very short or skip with no_reply since the swarm card already updates live.",
  );
  return lines.join("\n");
}
