/**
 * The job contract between the agent (who posts jobs) and workers (who claim
 * them). A job is a Vercel Board task in JOBS_CHANNEL: its root text is the
 * brief, and its labels carry everything a worker routes and runs on.
 */

import {
  defaultMachine,
  defaultModels,
  defaultSelection,
  EFFORTS,
  type Effort,
  enabledHarnesses,
  HARNESSES,
  type Harness,
  harnessEfforts,
  type JobKind,
  KINDS,
  MACHINE_SIZES,
  type MachineSize,
  type Selection,
} from "./config.ts";
import type { RepoConfig } from "./deployment.ts";
import type { PullBranch, SiblingPull } from "./github-pulls.ts";
import { type CustomModelConfig, resolveModelSpec } from "./models.ts";
import { JOB_SECRETS, type JobSecrets } from "./secrets.ts";

export { type JobKind, KINDS };

export const JOBS_CHANNEL = "jobs";

/**
 * The most labels Board keeps on a message; it refuses a write that would make one more. Its own `board.`
 * labels don't count. A job's labels are budgeted to fit at every point of its life (test/job-labels.test.ts):
 * past it, a worker can't settle its run and the job runs again.
 */
export const MAX_JOB_LABELS = 16;
/**
 * A job's harness, effort, and model in one label: `claude/high/opus`, or `pi/max` for the CLI's default
 * model. The model goes last, since an AI Gateway ID has a slash of its own. Jobs from before it have
 * `harness`, `effort`, and `model` labels instead.
 */
export const RUNS_LABEL = "runs";

/** Set by a worker when it settles a job; cleared by the agent once the result reached Slack. */
export const REPORT_LABEL = "report";
export const REPORT_PENDING = "pending";
/** Label on a job paused until its repo has these secrets: their names, comma-separated. */
export const NEEDS_SECRETS_LABEL = "needs_secrets";
/** The block kind of a job paused for secrets; a job paused for an answer is `needs_input`. */
export const NEEDS_SECRET_KIND = "needs_secret";

/**
 * The job's machine holds work to continue from: its clone, uncommitted changes and all. The value is
 * the coding CLI's session to continue, or `disk` when the CLI keeps none. The worker sets it when a
 * job pauses, or fails after real work; the agent then stops the machine instead of deleting it, and
 * resumes it when the job is ready again.
 */
export const RESUME_LABEL = "resume";
export const RESUME_DISK = "disk";
/** The job's branch, chosen on its first run, so every later run pushes to the same one. */
export const BRANCH_LABEL = "branch";
/** A queued job with this label starts before older ones, after jobs with work to continue. */
export const PRIORITY_LABEL = "priority";
/** The open pull request a change job adds to: `<repo key>#<number>@<head sha>`; the branch is BRANCH_LABEL. */
export const CONTINUES_LABEL = "continues";
/**
 * The open pull requests in a project's other repos from the continued pull request's branch, which the job
 * adds to as well: `<repo key>#<number>`, comma-separated. Set by start_job, for the worker's prompt.
 */
export const ALSO_CONTINUES_LABEL = "also-continues";
/**
 * The open pull request a change job's own pull request is stacked on: `<repo key>#<number>@<head sha>:<branch>`.
 * The job's branch starts from that branch and its pull request targets it. Git refuses `:` in a branch name,
 * so the first one after the head ends it. Removed once the agent restacks the job's pull request after that
 * one merges or closes, or by the worker when that one merged before the job's own pull request opened.
 */
export const STACKED_ON_LABEL = "stacked-on";
/** Value of PRIORITY_LABEL for jobs started with `priority: true` (FIFO behind explicit `prioritize_job` bumps). */
export const PRIORITY_HIGH = "high";
/** Prefix of PRIORITY_LABEL for jobs explicitly moved to the front with `prioritize_job` (newest bump first). */
export const PRIORITY_TOP_PREFIX = "top:";

/** Encodes a `prioritize_job` bump so the most recently bumped job takes the very head of the queue. */
export function encodePriorityTop(now: number = Date.now()): string {
  return `${PRIORITY_TOP_PREFIX}${new Date(now).toISOString()}`;
}

/** Whether a job carries any priority (started with `priority: true` or bumped with `prioritize_job`). */
export function hasPriority(labels: Readonly<Record<string, string>>): boolean {
  const value = labels[PRIORITY_LABEL];
  return value === PRIORITY_HIGH || Boolean(value?.startsWith(PRIORITY_TOP_PREFIX));
}

/** When a job was explicitly bumped with `prioritize_job`, or undefined if not bumped. */
export function prioritizedAtOf(labels: Readonly<Record<string, string>>): string | undefined {
  const value = labels[PRIORITY_LABEL];
  return value?.startsWith(PRIORITY_TOP_PREFIX)
    ? value.slice(PRIORITY_TOP_PREFIX.length) || undefined
    : undefined;
}

/**
 * Comparator for queued `ready` jobs, shared by the launcher and queue inspection tools:
 * 1. Jobs continuing kept work (`hasKept`), oldest first.
 * 2. Jobs bumped with `prioritize_job` (`top:<iso>`), most recently bumped first.
 * 3. Jobs started with `priority: true` (`high`), oldest first.
 * 4. Ordinary queued jobs, oldest first.
 */
export function compareQueuedJobs(
  a: { readonly createdAt: string; readonly labels: Readonly<Record<string, string>> },
  b: { readonly createdAt: string; readonly labels: Readonly<Record<string, string>> },
  hasKept: (job: {
    readonly createdAt: string;
    readonly labels: Readonly<Record<string, string>>;
  }) => boolean = (job) => job.labels[RESUME_LABEL] !== undefined,
): number {
  const keptDiff = Number(hasKept(b)) - Number(hasKept(a));
  if (keptDiff !== 0) return keptDiff;
  const aTop = prioritizedAtOf(a.labels);
  const bTop = prioritizedAtOf(b.labels);
  if (aTop !== undefined || bTop !== undefined) {
    if (aTop === undefined) return 1;
    if (bTop === undefined) return -1;
    const bumpDiff = bTop.localeCompare(aTop);
    if (bumpDiff !== 0) return bumpDiff;
  }
  const highDiff = Number(hasPriority(b.labels)) - Number(hasPriority(a.labels));
  if (highDiff !== 0) return highDiff;
  return a.createdAt.localeCompare(b.createdAt);
}
/** Short reference of the swarm (lib/swarms.ts) a child job belongs to, for fast Board filtering. */
export const SWARM_LABEL = "swarm";
/** A job's role inside a swarm: ordinary worker unit, or independent blind verifier. */
export const SWARM_ROLES = ["worker", "verifier"] as const;
export type SwarmRole = (typeof SWARM_ROLES)[number];

/** Which of its project's secret groups a job's machine gets; absent means none. */
export const SECRETS_LABEL = "secrets";
/** A job blocked with this kind waits for the inference endpoint, not for a person. */
export const INFERENCE_KIND = "inference";
/** When the agent next checks whether the endpoint is back, as an ISO time. */
export const WAIT_UNTIL_LABEL = "wait-until";
/** When the job first waited for inference, as an ISO time; it gives up after a day. */
export const WAIT_SINCE_LABEL = "wait-since";
/** The model the endpoint refused, to check again on. */
export const WAIT_MODEL_LABEL = "wait-model";
/** The Slack message, `channel:ts`, that told the job's asker inference is rate limited. */
export const NOTICE_LABEL = "notice";
/** Until when a failed job's stopped machine is kept for retry_job, as an ISO time. */
export const KEPT_UNTIL_LABEL = "kept-until";
/** When the agent last resumed the job's machine, as an ISO time. */
export const RESUMED_AT_LABEL = "resumed-at";
/**
 * The machines in a row that never got the job's worker through a run, with what the last one said when it said
 * anything (its setup error, or its worker's last error): `2` or `2: <error>` (failedStartsOf in lib/machines.ts).
 */
export const FAILED_STARTS_LABEL = "failed-starts";
/**
 * Labels about one run, cleared when it settles: a priority is spent once the job has started, and the failed
 * starts and the last resume belong to the run that ended. Clearing them keeps a settled job's labels in budget.
 */
export const RUN_LABELS: readonly string[] = [PRIORITY_LABEL, FAILED_STARTS_LABEL, RESUMED_AT_LABEL];
/** Until when a job that asked a question waits on its running machine for the answer, as an ISO time. */
export const ANSWER_WAIT_LABEL = "answer-wait";
/**
 * A reply on a job's thread that steers it: new instructions from a person, labeled with when the worker acts
 * on them. A label on the reply, not the job, so it costs the job's own labels nothing.
 */
export const STEER_LABEL = "steer";
/** `next`: once the coding CLI finishes, the worker continues its session with the steer. `now`: it stops the CLI and continues at once. */
export const STEER_WHEN = ["next", "now"] as const;
export type SteerWhen = (typeof STEER_WHEN)[number];
export const STEER_PREFIX = "Steer from Slack:\n\n";
/** How often a running job's worker looks for steers. */
export const STEER_POLL_MS = 30_000;

export const MAX_BRIEF_CHARS = 9_000;
export const MAX_TITLE_CHARS = 120;
/** Board refuses message texts longer than this (10,000 characters). */
export const MAX_JOB_TEXT_CHARS = 10_000;
/** Most prerequisite jobs a single job may wait on (Board's local limit). */
export const MAX_JOB_NEEDS = 20;
/**
 * Files travel with a job both ways through Board attachments: the agent's in, the worker's
 * artifacts out. The same limits each way, sized to what Slack hands the agent (eve's 25 MB).
 */
export const MAX_JOB_FILES = 10;
/**
 * How much of a worker's report reaches the agent in its job update. A longer report is attached
 * whole as FULL_REPORT_FILE, which lands in the agent's drive with the job's other files.
 */
export const REPORT_INLINE_CHARS = 6_000;
export const FULL_REPORT_FILE = "full-report.md";
/**
 * When a job's brief exceeds Board's 10,000-character message cap (including heading and metadata fence),
 * the full brief is attached under this name and loaded into the worker's prompt automatically.
 */
export const FULL_BRIEF_FILE = "kiln-brief.md";
/**
 * Shared swarm guidance attached per overflowing unit task when appending it inline would exceed
 * Board's message cap, loaded into each unit worker's prompt automatically.
 */
export const SWARM_NOTES_FILE = "kiln-swarm-notes.md";
export const MAX_JOB_FILE_BYTES = 25 * 1024 * 1024;

/**
 * A returned file's attachment name. The board keeps only the last part of a name with a "/", so a file
 * from a subfolder of the artifacts folder travels with its slashes encoded, and artifactPath restores them.
 */
export const artifactName = (path: string) => path.replaceAll("%", "%25").replaceAll("/", "%2F");
export const artifactPath = (name: string) => name.replaceAll("%2F", "/").replaceAll("%25", "%");

export interface SlackOrigin {
  readonly channelId: string;
  readonly threadTs: string;
  /** Who asked, so the job's report reaches the thread as them; see Asker. */
  readonly asker?: Asker;
}

/**
 * The identity of the person behind the turn that started a job (or, when that turn runs as the app, the
 * person who started its session): no credentials, and of Slack's attributes only the
 * user ID. The job's report runs as them, because eve lets only a person, not the app, set a schedule,
 * and a report is where the agent most often needs one ("merge it once CI is green").
 */
export interface Asker {
  readonly authenticator: string;
  readonly principalType: string;
  readonly principalId: string;
  readonly issuer?: string;
  readonly subject?: string;
  readonly userId?: string;
}

/** The asker behind a turn's auth, or undefined when the turn runs as the app or as no one. */
export function askerOf(
  auth:
    | {
        readonly authenticator: string;
        readonly principalType: string;
        readonly principalId: string;
        readonly issuer?: string;
        readonly subject?: string;
        readonly attributes?: Readonly<Record<string, unknown>>;
      }
    | null
    | undefined,
): Asker | undefined {
  if (!auth || auth.principalType === "runtime" || auth.principalType === "anonymous") return undefined;
  const userId = auth.attributes?.user_id;
  return {
    authenticator: auth.authenticator,
    principalType: auth.principalType,
    principalId: auth.principalId,
    ...(auth.issuer ? { issuer: auth.issuer } : {}),
    ...(auth.subject ? { subject: auth.subject } : {}),
    ...(typeof userId === "string" && userId ? { userId } : {}),
  };
}

/**
 * The asker for a job started in a session: the person behind the current turn, or, when it runs as the app
 * (a job update, a scheduled turn), the person who started the session. Without the fallback, a job started
 * from a report on a job with no person would have none either, and so would every job after it.
 */
export function askerOfSession(auth: {
  readonly current: Parameters<typeof askerOf>[0];
  readonly initiator: Parameters<typeof askerOf>[0];
}): Asker | undefined {
  return askerOf(auth.current) ?? askerOf(auth.initiator);
}

/** The auth a report runs as: the asker's identity, with their Slack user ID as its one attribute. */
export function askerAuth(
  asker: Asker,
): Omit<Asker, "userId"> & { readonly attributes: Record<string, string> } {
  const { userId, ...identity } = asker;
  const attributes: Record<string, string> = userId ? { user_id: userId } : {};
  return { ...identity, attributes };
}

function decodeAsker(value: string | undefined): Asker | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as Partial<Asker>;
    if (typeof parsed.authenticator !== "string" || typeof parsed.principalType !== "string")
      return undefined;
    if (typeof parsed.principalId !== "string") return undefined;
    return parsed as Asker;
  } catch {
    return undefined;
  }
}

export interface JobSpec extends Selection {
  readonly repo: string;
  readonly kind: JobKind;
  readonly title: string;
  readonly brief: string;
  readonly origin: SlackOrigin | undefined;
  /** Starts before older queued jobs: for a job that can't wait its turn. */
  readonly priority?: boolean | undefined;
  /** The secret group its machine gets. Default: none. */
  readonly secrets?: JobSecrets | undefined;
  /** The size of its machine, fixed when the job is posted. A job from before sizes gets the default. */
  readonly machine?: MachineSize | undefined;
  /** A change job that adds to this open pull request, on its branch, instead of opening its own. */
  readonly continues?: PullBranch | undefined;
  /** Open pull requests in the project's other repos from the same branch, which the job adds to as well. */
  readonly alsoContinues?: readonly SiblingPull[] | undefined;
  /**
   * When false on a continuing project job, sibling repos start from their base branch rather than checking
   * out the same branch name from GitHub. Defaults to true.
   */
  readonly continueSiblings?: boolean | undefined;
  /** A change job whose branch starts from this open pull request's, and whose own pull request targets it. */
  readonly stackedOn?: PullBranch | undefined;
  /** The Board ID of the durable work item (lib/work.ts) this job advances, when part of one. */
  readonly work?: string | undefined;
  /** The Board ID of the swarm (lib/swarms.ts) this job belongs to, when part of one. */
  readonly swarm?: string | undefined;
  /** Unique unit key within the swarm (e.g. `u1-auth` or `u1-auth:verify`). */
  readonly unit?: string | undefined;
  /** Whether this swarm job is a regular worker or a blind cross-model verifier. */
  readonly role?: SwarmRole | undefined;
  /** 1-based dispatch wave number inside the swarm. */
  readonly wave?: number | undefined;
  /** Digest of the approved swarm plan that authorized this job. */
  readonly planHash?: string | undefined;
  /** Per-unit USD budget soft-cap checked by the worker mid-run and reserved by the launcher. */
  readonly unitUsd?: number | undefined;
  /** When true, the worker omits prerequisite reports and work-item history so verification stays blind. */
  readonly blind?: boolean | undefined;
}

export class JobError extends Error {
  override readonly name = "JobError";
}

export interface SelectionRequest {
  readonly harness?: Harness | undefined;
  readonly model?: string | undefined;
  readonly effort?: Effort | undefined;
}

/**
 * Which harness serves a model name, or undefined when the name says nothing.
 * Checks the built-in and deployment model catalog first (so OpenAI-compatible endpoint models such as
 * `deepseek/deepseek-v4.1-flash-1214` route to Pi), then Claude aliases, then bare GPT/Codex models on Pi,
 * then remaining `provider/model` AI Gateway IDs on OpenCode.
 */
export function inferHarness(
  model: string,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): Harness | undefined {
  const known = resolveModelSpec(model, custom);
  if (known) return known.harness;
  const name = model.toLowerCase();
  if (name.includes("/")) return "opencode";
  if (/(claude|opus|sonnet|haiku|fable|mythos)/.test(name)) return "claude";
  if (/(deepseek|gemini|kimi|glm|qwen|grok|mistral|llama|luna)/.test(name)) return "opencode";
  if (/(gpt|codex|^o\d)/.test(name)) return "pi";
  return undefined;
}

function checkModel(harness: Harness, model: string | undefined): void {
  if (harness === "opencode" && model !== undefined && !model.includes("/")) {
    throw new JobError(
      `opencode needs an AI Gateway model ID such as openai/gpt-6-luna-fast, not "${model}"`,
    );
  }
}

/**
 * Resolves what a job runs on. Precedence, field by field: what was asked for,
 * then the repo's or project's defaults, then the global defaults. A model always belongs to
 * the harness that runs it, so a named model picks its harness, and a named
 * harness without a model gets that harness's default model.
 */
export function resolveSelection(
  repoKey: string,
  kind: JobKind,
  request: SelectionRequest,
  registry: Readonly<Record<string, Pick<RepoConfig, "defaults">>>,
  enabled: readonly Harness[] = enabledHarnesses,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): Selection {
  const repo = registry[repoKey];
  if (!repo) {
    const known = Object.keys(registry);
    throw new JobError(
      `unknown repo or project "${repoKey}"; ${known.length ? `known: ${known.join(", ")}` : "kiln.config.yaml names no repos"}`,
    );
  }
  const repoDefaults = repo.defaults?.[kind] ?? {};
  const global = defaultSelection[kind];
  const effortFor = (harness: Harness) =>
    request.effort ??
    repoDefaults.effort ??
    (harness === global.harness ? undefined : harnessEfforts[harness]?.[kind]) ??
    global.effort;
  const defaultModelFor = (harness: Harness) =>
    repoDefaults.harness === harness && repoDefaults.model !== undefined
      ? repoDefaults.model
      : global.harness === harness
        ? global.model
        : defaultModels[harness];

  let selection: Selection;
  if (request.model) {
    const known = resolveModelSpec(request.model, custom);
    const inferred = inferHarness(request.model, custom);
    /*
     * Pi can run any OpenAI-compatible `vendor/model` served on INFERENCE_BASE_URL when explicitly requested,
     * and OpenCode can run any `vendor/model` when enabled; still refuse obvious cross-harness mismatches
     * such as asking Pi to run Claude's `opus` alias or asking Claude to run a Pi model.
     */
    const compatible =
      !request.harness ||
      !inferred ||
      request.harness === inferred ||
      (request.harness === "pi" && request.model.includes("/")) ||
      (request.harness === "opencode" && request.model.includes("/"));
    if (!compatible && inferred) {
      throw new JobError(`model "${request.model}" runs on ${inferred}, not ${request.harness}`);
    }
    const harness = request.harness ?? inferred;
    if (!harness) {
      throw new JobError(`can't tell which harness runs model "${request.model}"; name the harness too`);
    }
    const canonicalModel = known && harness === known.harness ? known.id : request.model;
    selection = { harness, model: canonicalModel, effort: effortFor(harness) };
  } else {
    const harness = request.harness ?? repoDefaults.harness ?? global.harness;
    selection = {
      harness,
      model: request.harness ? defaultModelFor(harness) : (repoDefaults.model ?? defaultModelFor(harness)),
      effort: effortFor(harness),
    };
  }
  if (!enabled.includes(selection.harness)) {
    throw new JobError(
      `${selection.harness}${selection.model ? ` (${selection.model})` : ""} is off: workers run ${enabled.join(", ")} only; enabledHarnesses in lib/config.ts`,
    );
  }
  checkModel(selection.harness, selection.model);
  return selection;
}

const LABEL_VALUE_BYTES = 256;

function labelValue(name: string, value: string): string {
  if (/[\p{Cc}]/u.test(value)) throw new JobError(`${name} must be one line`);
  if (Buffer.byteLength(value) > LABEL_VALUE_BYTES) throw new JobError(`${name} is too long for a label`);
  return value;
}

export interface EncodedJob {
  readonly text: string;
  readonly labels: Record<string, string>;
}

/**
 * Static job spec stored in a trailing fenced JSON block in the job's root text rather than in Board labels.
 * Board limits a message to 16 labels of 256 bytes each; only filterable and mutable runtime state stays in
 * labels. Legacy jobs without this block still decode from labels.
 */
interface JobMeta {
  readonly kind: JobKind;
  readonly harness: Harness;
  readonly effort: Effort;
  readonly model?: string;
  readonly origin?: SlackOrigin;
  readonly secrets?: JobSecrets;
  readonly machine?: MachineSize;
  readonly continues?: PullBranch;
  readonly alsoContinues?: readonly SiblingPull[];
  readonly continueSiblings?: boolean;
  readonly work?: string;
  readonly swarm?: string;
  readonly unit?: string;
  readonly role?: SwarmRole;
  readonly wave?: number;
  readonly planHash?: string;
  readonly unitUsd?: number;
  readonly blind?: boolean;
}

const JOB_META_FENCE = /\n\n```kiln-job\n([^\n]+)\n```$/;

function parseJobMeta(raw: string): Partial<JobMeta> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new JobError("job metadata block is malformed JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new JobError("job metadata block must be an object");
  }
  return parsed as Partial<JobMeta>;
}

function validPullBranch(value: unknown): PullBranch {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new JobError("job metadata continues is malformed");
  const { repo, number, head, branch } = value as Partial<PullBranch>;
  if (
    typeof repo !== "string" ||
    !repo ||
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number <= 0 ||
    typeof head !== "string" ||
    !/^[0-9a-f]{7,40}$/.test(head) ||
    typeof branch !== "string" ||
    !branch
  ) {
    throw new JobError("job metadata continues is malformed");
  }
  return { repo, number, head, branch };
}

function validSiblings(value: unknown): SiblingPull[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new JobError("job metadata alsoContinues is malformed");
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new JobError("job metadata alsoContinues is malformed");
    const { repo, number, head } = item as Partial<SiblingPull>;
    if (
      typeof repo !== "string" ||
      !repo ||
      typeof number !== "number" ||
      !Number.isInteger(number) ||
      number <= 0 ||
      (head !== undefined && (typeof head !== "string" || !/^[0-9a-f]{7,40}$/.test(head)))
    )
      throw new JobError("job metadata alsoContinues is malformed");
    return { repo, number, ...(head ? { head } : {}) };
  });
}

function validOrigin(value: unknown): SlackOrigin | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new JobError("job metadata origin is malformed");
  const { channelId, threadTs, asker } = value as Partial<SlackOrigin>;
  if (typeof channelId !== "string" || !channelId || typeof threadTs !== "string" || !threadTs)
    throw new JobError("job metadata origin is malformed");
  const cleanAsker =
    asker &&
    typeof asker === "object" &&
    typeof asker.authenticator === "string" &&
    typeof asker.principalType === "string" &&
    typeof asker.principalId === "string"
      ? asker
      : undefined;
  return { channelId, threadTs, ...(cleanAsker ? { asker: cleanAsker } : {}) };
}

export function encodeJob(spec: JobSpec): EncodedJob {
  const title = spec.title.trim();
  const brief = spec.brief.trim();
  if (!title) throw new JobError("a job needs a title");
  if (/[\p{Cc}]/u.test(title)) throw new JobError("title must be one line");
  if (title.length > MAX_TITLE_CHARS) throw new JobError(`title is over ${MAX_TITLE_CHARS} characters`);
  if (!brief) throw new JobError("a job needs a brief");
  if (brief.length > MAX_BRIEF_CHARS) throw new JobError(`brief is over ${MAX_BRIEF_CHARS} characters`);

  if (spec.model !== undefined && /\s/.test(spec.model)) throw new JobError("a model name has no spaces");
  if (spec.model !== undefined && Buffer.byteLength(spec.model) > LABEL_VALUE_BYTES)
    throw new JobError("model is too long");
  if (spec.work !== undefined && (!spec.work.trim() || /\s/.test(spec.work)))
    throw new JobError("work must be a work item ID");
  if (spec.swarm !== undefined && (!spec.swarm.trim() || /\s/.test(spec.swarm)))
    throw new JobError("swarm must be a swarm ID");

  const labels: Record<string, string> = {
    kiln: "job",
    repo: labelValue("repo", spec.repo),
  };
  if (spec.swarm) labels[SWARM_LABEL] = labelValue(SWARM_LABEL, jobRef(spec.swarm));
  if (spec.priority) labels[PRIORITY_LABEL] = PRIORITY_HIGH;
  if (spec.continues) {
    if (spec.kind !== "change") throw new JobError("only a change job continues a pull request");
    labels[BRANCH_LABEL] = labelValue("branch", spec.continues.branch);
  }
  if (spec.stackedOn) {
    if (spec.kind !== "change") throw new JobError("only a change job stacks on a pull request");
    if (spec.continues) throw new JobError("a job continues a pull request or stacks on one, not both");
    labels[STACKED_ON_LABEL] = labelValue("stacked-on pull request", encodeStackedOn(spec.stackedOn));
  }
  const meta: JobMeta = {
    kind: spec.kind,
    harness: spec.harness,
    effort: spec.effort,
    ...(spec.model !== undefined ? { model: spec.model } : {}),
    ...(spec.origin ? { origin: spec.origin } : {}),
    ...(spec.secrets && spec.secrets !== "none" ? { secrets: spec.secrets } : {}),
    ...(spec.machine ? { machine: spec.machine } : {}),
    ...(spec.continues ? { continues: spec.continues } : {}),
    ...(spec.continues && spec.alsoContinues?.length ? { alsoContinues: spec.alsoContinues } : {}),
    ...(spec.continues && spec.continueSiblings === false ? { continueSiblings: false } : {}),
    ...(spec.work ? { work: spec.work } : {}),
    ...(spec.swarm ? { swarm: spec.swarm } : {}),
    ...(spec.unit ? { unit: spec.unit } : {}),
    ...(spec.role ? { role: spec.role } : {}),
    ...(spec.wave !== undefined ? { wave: spec.wave } : {}),
    ...(spec.planHash ? { planHash: spec.planHash } : {}),
    ...(spec.unitUsd !== undefined ? { unitUsd: spec.unitUsd } : {}),
    ...(spec.blind ? { blind: true } : {}),
  };
  const text = `## ${title}\n\n${brief}\n\n\`\`\`kiln-job\n${JSON.stringify(meta)}\n\`\`\``;
  if (text.length > MAX_JOB_TEXT_CHARS)
    throw new JobError(`job text is over ${MAX_JOB_TEXT_CHARS} characters; shorten the brief`);
  return { text, labels };
}

/**
 * Exact maximum characters `spec.brief` may hold while staying within both MAX_BRIEF_CHARS and
 * MAX_JOB_TEXT_CHARS once the title heading and `kiln-job` JSON metadata fence are accounted for.
 */
export function maxInlineBriefChars(spec: Omit<JobSpec, "brief">): number {
  const probe = encodeJob({ ...spec, brief: "x" });
  const overhead = probe.text.length - 1;
  return Math.max(0, Math.min(MAX_BRIEF_CHARS, MAX_JOB_TEXT_CHARS - overhead));
}

/**
 * Clips `full` so that `clipped + suffix` fits strictly within `limit` characters, preferring a
 * paragraph or line break near the cut so the inline Board preview stays readable.
 */
export function clipBriefForBoard(full: string, limit: number, suffix: string): string {
  const text = full.trim();
  if (text.length <= limit) return text;
  if (suffix.length >= limit) return suffix.slice(0, limit).trim() || "…";
  const budget = limit - suffix.length - 1;
  if (budget <= 0) return suffix.trim() || "…";
  const slice = text.slice(0, budget);
  const cut = Math.max(slice.lastIndexOf("\n\n"), slice.lastIndexOf("\n"));
  const head = (cut > budget * 0.6 ? slice.slice(0, cut) : slice).trimEnd();
  return `${head}…${suffix}`;
}

/** Harnesses kiln no longer runs, and the one that runs their jobs now: jobs started on Codex run on Pi. */
const RETIRED_HARNESSES: ReadonlyMap<string, Harness> = new Map([["codex", "pi"]]);

/** A job's text starts with its title as a heading, then its brief. */
const JOB_HEADING = /^## (.+)\n\n/;

/** A job's title, from its text's heading; jobs from before that kept it in a `title` label as well. */
export function jobTitle(root: {
  readonly text: string;
  readonly labels: Readonly<Record<string, string>>;
}): string | undefined {
  return JOB_HEADING.exec(root.text)?.[1] ?? root.labels.title;
}

/** A job's harness, effort, and model, from labels (legacy) or its metadata block. */
function decodeRuns(
  labels: Readonly<Record<string, string>>,
  meta?: Partial<JobMeta>,
): Pick<JobSpec, "harness" | "effort" | "model"> {
  if (labels[RUNS_LABEL] !== undefined || labels.harness !== undefined) {
    const [harness, effort, ...model] =
      labels[RUNS_LABEL] !== undefined
        ? labels[RUNS_LABEL].split("/")
        : [labels.harness, labels.effort, ...(labels.model ? [labels.model] : [])];
    return {
      harness: oneOf("harness", RETIRED_HARNESSES.get(harness ?? "") ?? harness, HARNESSES),
      effort: oneOf("effort", effort, EFFORTS),
      model: model.length > 0 ? model.join("/") : undefined,
    };
  }
  const rawHarness = typeof meta?.harness === "string" ? meta.harness : undefined;
  const rawEffort = typeof meta?.effort === "string" ? meta.effort : undefined;
  const rawModel = typeof meta?.model === "string" && meta.model ? meta.model : undefined;
  return {
    harness: oneOf("harness", RETIRED_HARNESSES.get(rawHarness ?? "") ?? rawHarness, HARNESSES),
    effort: oneOf("effort", rawEffort, EFFORTS),
    model: rawModel,
  };
}

function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[]): T {
  if (value !== undefined && (allowed as readonly string[]).includes(value)) return value as T;
  throw new JobError(`label ${name}=${value ?? "(missing)"} is not one of ${allowed.join(", ")}`);
}

/** Reads a job back from a task's root. Throws JobError when the task is not a well-formed job. */
export function decodeJob(root: {
  readonly text: string;
  readonly labels: Readonly<Record<string, string>>;
}): JobSpec {
  const { labels } = root;
  if (labels.kiln !== "job") throw new JobError("not a kiln job (label kiln=job missing)");
  const repo = labels.repo;
  if (!repo) throw new JobError("label repo is missing");
  const fence = JOB_META_FENCE.exec(root.text);
  const meta = fence ? parseJobMeta(fence[1] as string) : undefined;
  const withoutMeta = fence ? root.text.slice(0, fence.index) : root.text;
  const heading = JOB_HEADING.exec(withoutMeta);
  const title = jobTitle({ text: withoutMeta, labels });
  if (!title) throw new JobError("the job's text has no `## title` heading");
  const runs = decodeRuns(labels, meta);

  let origin: SlackOrigin | undefined = validOrigin(meta?.origin);
  if (labels.slack) {
    const [channelId, threadTs, ...rest] = labels.slack.split("/");
    if (!channelId || !threadTs || rest.length > 0)
      throw new JobError(`label slack=${labels.slack} is malformed`);
    const asker = decodeAsker(labels.asker) ?? origin?.asker;
    origin = { channelId, threadTs, ...(asker ? { asker } : {}) };
  }

  let continues: PullBranch | undefined;
  let alsoContinues: SiblingPull[] = [];
  if (labels[CONTINUES_LABEL]) {
    const match = /^([\w.-]+)#(\d+)@([0-9a-f]{7,40})$/.exec(labels[CONTINUES_LABEL]);
    const branch = labels[BRANCH_LABEL];
    if (!match || !branch)
      throw new JobError(`label ${CONTINUES_LABEL}=${labels[CONTINUES_LABEL]} is malformed`);
    continues = { repo: match[1] as string, number: Number(match[2]), head: match[3] as string, branch };
    alsoContinues = decodeAlsoContinues(labels[ALSO_CONTINUES_LABEL]);
  } else if (meta?.continues !== undefined) {
    continues = validPullBranch(meta.continues);
    if (!labels[BRANCH_LABEL]) throw new JobError(`label ${BRANCH_LABEL} is missing for continued job`);
    alsoContinues = validSiblings(meta.alsoContinues);
  }

  const continueSiblings = meta?.continueSiblings === false ? false : undefined;
  const stackedOn = labels[STACKED_ON_LABEL] ? decodeStackedOn(labels[STACKED_ON_LABEL]) : undefined;
  const work = typeof meta?.work === "string" && meta.work ? meta.work : undefined;
  const swarm = typeof meta?.swarm === "string" && meta.swarm ? meta.swarm : undefined;
  const unit = typeof meta?.unit === "string" && meta.unit ? meta.unit : undefined;
  const role = meta?.role === undefined ? undefined : oneOf("role", String(meta.role), SWARM_ROLES);
  const wave =
    typeof meta?.wave === "number" && Number.isInteger(meta.wave) && meta.wave > 0 ? meta.wave : undefined;
  const planHash = typeof meta?.planHash === "string" && meta.planHash ? meta.planHash : undefined;
  const unitUsd =
    typeof meta?.unitUsd === "number" && Number.isFinite(meta.unitUsd) && meta.unitUsd > 0
      ? meta.unitUsd
      : undefined;
  const blind = meta?.blind === true ? true : undefined;

  const brief = heading ? withoutMeta.slice(heading[0].length) : withoutMeta;
  const rawKind = labels.kind ?? (typeof meta?.kind === "string" ? meta.kind : undefined);
  const rawSecrets = labels[SECRETS_LABEL] ?? (typeof meta?.secrets === "string" ? meta.secrets : undefined);
  const machine =
    meta?.machine === undefined ? undefined : oneOf("machine", String(meta.machine), MACHINE_SIZES);

  return {
    repo,
    title,
    brief,
    origin,
    kind: oneOf("kind", rawKind, KINDS),
    ...runs,
    secrets: rawSecrets === undefined ? "none" : oneOf(SECRETS_LABEL, rawSecrets, JOB_SECRETS),
    ...(machine ? { machine } : {}),
    ...(continues ? { continues } : {}),
    ...(alsoContinues.length ? { alsoContinues } : {}),
    ...(continueSiblings === false ? { continueSiblings } : {}),
    ...(stackedOn ? { stackedOn } : {}),
    ...(work ? { work } : {}),
    ...(swarm ? { swarm } : {}),
    ...(unit ? { unit } : {}),
    ...(role ? { role } : {}),
    ...(wave !== undefined ? { wave } : {}),
    ...(planHash ? { planHash } : {}),
    ...(unitUsd !== undefined ? { unitUsd } : {}),
    ...(blind ? { blind: true } : {}),
  };
}

/** Reads an `also-continues` label back. Throws JobError when it is malformed. */
function decodeAlsoContinues(value: string | undefined): SiblingPull[] {
  if (!value) return [];
  return value.split(",").map((part) => {
    const match = /^([\w.-]+)#(\d+)$/.exec(part);
    if (!match) throw new JobError(`label ${ALSO_CONTINUES_LABEL}=${value} is malformed`);
    return { repo: match[1] as string, number: Number(match[2]) };
  });
}

export function encodeStackedOn(pull: PullBranch): string {
  return `${pull.repo}#${pull.number}@${pull.head}:${pull.branch}`;
}

/** Reads a `stacked-on` label back. Throws JobError when it is malformed. */
export function decodeStackedOn(value: string): PullBranch {
  const match = /^([\w.-]+)#(\d+)@([0-9a-f]{7,40}):(.+)$/.exec(value);
  if (!match) throw new JobError(`label ${STACKED_ON_LABEL}=${value} is malformed`);
  return {
    repo: match[1] as string,
    number: Number(match[2]),
    head: match[3] as string,
    branch: match[4] as string,
  };
}

/**
 * What a failed job's reason starts with when its machine's kernel killed processes for want of memory during
 * the run (worker/job.ts). The job's report tells the agent what that takes (reportMessage).
 */
export const OUT_OF_MEMORY = "its machine ran out of memory";

/**
 * The size of a job's machine: what was asked for, then the repo's or project's own (`machine` in
 * kiln.config.yaml), then the global default.
 */
export function resolveMachine(
  repoKey: string,
  requested: MachineSize | undefined,
  registry: Readonly<Record<string, Pick<RepoConfig, "machine">>>,
): MachineSize {
  return requested ?? registry[repoKey]?.machine ?? defaultMachine;
}

/** `claude opus/high`, or `opencode default/xhigh` when the CLI picks the model. */
export function describeSelection(selection: Selection): string {
  return `${selection.harness} ${selection.model ?? "default"}/${selection.effort}`;
}

/** A job's short reference for people and the model, as in #b799fe5c: the first block of its board ID. */
export function jobRef(id: string): string {
  return /^msg_([0-9a-f]{8})-/.exec(id)?.[1] ?? id;
}

/** The longest description a branch name gets, cut at a word. */
const BRANCH_WORDS_MAX = 40;

/**
 * A job's branch: its owner, then a few words of its title, as in `octocat/add-a-christmas-theme`.
 * The owner is whoever pushes it. Not unique on its own: the worker adds the job's reference when the
 * name is taken (`jobBranchTaken`).
 */
export function jobBranch(owner: string, title: string): string {
  const words = title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  let slug = "";
  for (const word of words) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > BRANCH_WORDS_MAX) break;
    slug = next;
  }
  slug ||= (words[0] ?? "").slice(0, BRANCH_WORDS_MAX);
  return `${owner}/${slug || "job"}`;
}

/** The branch for a job whose name (`jobBranch`) is already someone else's branch. */
export function jobBranchTaken(name: string, taskId: string): string {
  return `${name}-${jobRef(taskId)}`;
}
