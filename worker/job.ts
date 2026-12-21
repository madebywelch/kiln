/**
 * One job, from a held claim to a settled task: clone, branch, run the
 * harness, push and open a draft PR (for changes), report, settle.
 */

import type { Dirent } from "node:fs";
import { access, appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import type { Attachment, Board, ClaimedTask, MessageView } from "@vercel/board";
import {
  defaultPromptCacheTtl,
  endpointHarnesses,
  keptMachineDays,
  type PromptCacheTtl,
} from "../lib/config.ts";
import { AGENT_SECRET_PREFIX, agentName, type McpServer, type RepoConfig } from "../lib/deployment.ts";
import { type Inference, inferenceHost, rateLimitOf } from "../lib/inference.ts";
import {
  ANSWER_WAIT_LABEL,
  artifactName,
  artifactPath,
  BRANCH_LABEL,
  decodeJob,
  describeSelection,
  FULL_BRIEF_FILE,
  FULL_REPORT_FILE,
  INFERENCE_KIND,
  type JobSpec,
  jobBranch,
  jobBranchTaken,
  jobRef,
  jobTitle,
  MAX_JOB_FILE_BYTES,
  MAX_JOB_FILES,
  NEEDS_SECRET_KIND,
  NEEDS_SECRETS_LABEL,
  OUT_OF_MEMORY,
  REPORT_INLINE_CHARS,
  REPORT_LABEL,
  REPORT_PENDING,
  RESUME_DISK,
  RESUME_LABEL,
  RUN_LABELS,
  RUNS_LABEL,
  STACKED_ON_LABEL,
  STEER_LABEL,
  STEER_POLL_MS,
  STEER_PREFIX,
  STEER_WHEN,
  type SteerWhen,
  SWARM_NOTES_FILE,
  WAIT_MODEL_LABEL,
  WAIT_SINCE_LABEL,
  WAIT_UNTIL_LABEL,
} from "../lib/jobs.ts";
import type { JobSecretsSettings } from "../lib/machines.ts";
import type { CustomModelConfig } from "../lib/models.ts";
import { GROUP_MEANING, GROUP_PREFIX } from "../lib/secrets.ts";
import { TRAJECTORY_URL_SETTING } from "../lib/trajectories.ts";
import {
  addUsage,
  EMPTY_USAGE,
  encodeUsageLabel,
  parseClaudeUsage,
  parsePiSessionUsage,
  USAGE_REPLY_LABEL,
  type UsageSummary,
} from "../lib/usage.ts";
import { formatWorkContext, readWork } from "../lib/work.ts";
import { type Exec, type ExecResult, run } from "./exec.ts";
import {
  type HarnessBins,
  type HarnessInvocation,
  harnessInvocation,
  MissingSecrets,
  mcpFilePath,
  PI_DIR,
  piError,
  resolveMcp,
} from "./harness.ts";
import { type Mask, maskBytes, maskFiles, noMask, type Sighting } from "./mask.ts";
import { type PutTrajectory, saveTrajectory } from "./trajectory.ts";

export type Logger = (event: string, fields?: Record<string, unknown>) => void;

export type OpenPullRequest = (input: {
  readonly cwd: string;
  readonly github: string;
  readonly base: string;
  readonly head: string;
  readonly title: string;
  readonly body: string;
}) => Promise<string>;

/** A pull request's state and the branch it targets, from GitHub: what a stacked job asks of the one it stacks on. */
export type PullRequestState = (
  github: string,
  number: number,
) => Promise<{ readonly state: "open" | "merged" | "closed"; readonly base: string }>;

/** Why a job stopped without settling. The task's claim is released only on shutdown. */
export const SHUTDOWN = "shutdown";
export const CLAIM_LOST = "claim lost";

/** A repo a job clones, from the agent: its key in kiln.config.yaml, GitHub name, and base branch. */
export interface JobRepo {
  readonly key: string;
  readonly github: string;
  readonly baseBranch?: string | undefined;
}

/** What a job clones: one repo, or a project's repos side by side. */
export type RegistryEntry =
  | Pick<RepoConfig, "github" | "baseBranch">
  | { readonly repos: readonly JobRepo[] };

/** One cloned repo of a job: where it is, its branch's starting point, and whether an earlier run pushed it. */
type Git = (args: readonly string[]) => Promise<string>;

interface Checkout extends JobRepo {
  readonly base: string;
  readonly dir: string;
  readonly git: Git;
  readonly startSha: string;
  readonly resumed: boolean;
}

export interface JobDeps {
  readonly board: Board;
  readonly claim: ClaimedTask;
  readonly profile: string;
  readonly workDir: string;
  readonly exec: Exec;
  readonly cloneUrl: (github: string) => string;
  readonly openPullRequest: OpenPullRequest;
  readonly pullRequestState: PullRequestState;
  readonly timeoutMs: number;
  /** How long to wait before each retry of a failed push. Default: PUSH_RETRY_DELAYS_MS. */
  readonly pushRetryDelaysMs?: readonly number[];
  /** Aborted with SHUTDOWN or CLAIM_LOST as its reason. */
  readonly signal: AbortSignal;
  readonly log: Logger;
  readonly bins?: HarnessBins;
  /** The job's repo or project, from the agent (KILN_REPO). */
  readonly registry?: Readonly<Record<string, RegistryEntry>>;
  readonly gitIdentity?: { readonly name: string; readonly email: string };
  /** Who the job's branches are named for, as in `<owner>/<title>`: the GitHub login that pushes them. Default: kiln. */
  readonly branchOwner?: string;
  /** The coding CLI's environment. Default: the worker's, without its credentials (see harnessEnv). */
  readonly harnessEnv?: NodeJS.ProcessEnv;
  /** Your own guidance for every job, from worker/instructions.md. */
  readonly guidance?: string;
  /** The deployment's rules for this job, from the agent's drive (lib/job-rules.ts). */
  readonly rules?: string;
  /** The repo's MCP servers, from the agent (KILN_MCP_SERVERS). Their ${NAME}s come from the environment. */
  readonly mcpServers?: Readonly<Record<string, McpServer>>;
  /** Hides the job's secrets in what it posts and keeps. Default: hides nothing. */
  readonly mask?: Mask;
  /** The job's secret group and what each of its secrets is, for the CLI's prompt. */
  readonly secrets?: JobSecretsSettings;
  /** Where the coding CLI keeps its own logs and sessions, masked after each run along with the job's logs. */
  readonly sessionLogs?: readonly string[];
  /** The home directory a trajectory keeps session folders relative to. Default: the user's. */
  readonly home?: string;
  /** The presigned URL each run's trajectory is uploaded to (lib/trajectories.ts). Without it, none is saved. */
  readonly trajectoryUrl?: string;
  /** How a trajectory is uploaded. Default: a PUT to the URL. */
  readonly putTrajectory?: PutTrajectory;
  /** The deployment's inference endpoint (INFERENCE_*), which Claude and Pi jobs run on. */
  readonly inference?: Inference;
  /** How long a job that asks a question and keeps its work waits on its machine for the answer. Default: not at all. */
  readonly answerWaitMs?: number;
  /** Claude Code's prompt cache TTL (KILN_PROMPT_CACHE_TTL). Default: defaultPromptCacheTtl. */
  readonly promptCacheTtl?: PromptCacheTtl;
  /** How often the worker looks for steers while the CLI runs. Default: STEER_POLL_MS. */
  readonly steerPollMs?: number;
  /** The machine's count of processes its kernel killed for want of memory. Default: oomKills. */
  readonly oomKills?: () => Promise<number | undefined>;
  /** Optional custom model specs from kiln.config.yaml (`KILN_MODELS`). */
  readonly customModels?: Readonly<Record<string, CustomModelConfig>>;
}

/**
 * How many processes this machine's kernel has killed because memory ran out, since it booted. Undefined
 * where the kernel doesn't say.
 */
export async function oomKills(path = "/proc/vmstat"): Promise<number | undefined> {
  const text = await readFile(path, "utf8").catch(() => "");
  const count = /^oom_kill (\d+)$/m.exec(text)?.[1];
  return count === undefined ? undefined : Number(count);
}

/** Credentials only the worker holds: its push token, its board login, and its trajectory upload URL. */
const WORKER_SECRETS = [
  "INFERENCE_API_KEY",
  TRAJECTORY_URL_SETTING,
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "HARNESS_GH_TOKEN",
  "BOARD_TOKEN",
  "VERCEL_TOKEN",
  "VERCEL_AUTH_TOKEN",
];

/**
 * The environment the coding CLI runs in. It runs with permission prompts off,
 * so it gets none of the worker's credentials: the worker alone pushes and
 * opens pull requests. `readToken`, a read-only GitHub token, becomes its
 * GH_TOKEN so it can still read CI runs and issues with gh. The secrets of the
 * servers every job gets (AGENT_SECRET_PREFIX) are for those servers alone: they
 * reach them filled into the CLI's MCP settings, not through its environment.
 */
export function harnessEnv(env: NodeJS.ProcessEnv, readToken?: string): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of WORKER_SECRETS) delete out[name];
  for (const name of Object.keys(out)) if (name.startsWith(AGENT_SECRET_PREFIX)) delete out[name];
  if (readToken) out.GH_TOKEN = readToken;
  return out;
}

export type Outcome =
  | { readonly kind: "completed"; readonly result: string; readonly report: string }
  /** The inference endpoint refused for a rate limit: the job waits on its machine until it's back. */
  | { readonly kind: "paused"; readonly until: number; readonly model?: string | undefined }
  | { readonly kind: "failed"; readonly reason: string; readonly report: string }
  | {
      readonly kind: "blocked";
      readonly question: string;
      readonly report: string;
      /** The repo secrets it waits for, when it is paused for secrets rather than an answer. */
      readonly secrets?: readonly string[];
    }
  | { readonly kind: "abandoned"; readonly why: string };

const MAX_SETTLE_CHARS = 900;
const MAX_REPLY_CHARS = 9_500;
const LOG_TAIL_CHARS = 3_000;
const QUESTION = /^QUESTION:\s*/i;
/** A final message naming credentials the CLI needs: `SECRET: NAME, OTHER_NAME: what for`. */
const SECRET = /^SECRET:\s*([A-Z][A-Z0-9_]*(?:\s*,\s*[A-Z][A-Z0-9_]*)*)\s*(?:[:\u2014-]\s*)?([\s\S]*)$/;

/** Where the CLI puts files to share, relative to the clone. */
export const ARTIFACTS_DIR = ".kiln/artifacts";
/** Where the files the agent attached to the job are, relative to the clone. */
export const INPUTS_DIR = ".kiln/inputs";
/**
 * Where the CLI writes the pull request's description, for the repo's reviewers. The report is for
 * Slack and talks about the job; a PR is the repo's, so nothing about kiln goes in it.
 */
export const PR_FILE = ".kiln/pr.md";
/** GitHub's limit on a pull request body. */
const MAX_PR_BODY = 65_000;

/** Paths the worker and MCP servers create inside a clone that auto-commit must never stage. */
const WORKER_EXCLUDES = [`${ARTIFACTS_DIR.split("/")[0]}/`, ".revyl/device-sessions.*"];

/** Ensures WORKER_EXCLUDES are present in a clone's local git exclude file. */
async function ensureExcludes(dir: string): Promise<void> {
  const path = join(dir, ".git", "info", "exclude");
  const current = await readFile(path, "utf8").catch(() => "");
  const lines = new Set(current.split("\n").map((line) => line.trim()));
  const missing = WORKER_EXCLUDES.filter((entry) => !lines.has(entry));
  if (missing.length === 0) return;
  const prefix = current.length === 0 || current.endsWith("\n") ? "" : "\n";
  await appendFile(path, `${prefix}${missing.join("\n")}\n`);
}

/**
 * The PR description the CLI wrote, for one repo of a project or for all: `.kiln/pr-<key>.md` or `.kiln/pr.md`
 * at the workspace root, falling back to `<repo>/.kiln/pr.md` in a multi-repo project.
 */
export async function pullRequestBody(
  workspace: string,
  repoKey: string,
  repoDir?: string,
): Promise<string | undefined> {
  const candidates = [
    join(workspace, `.kiln/pr-${repoKey}.md`),
    join(workspace, PR_FILE),
    ...(repoDir && repoDir !== workspace ? [join(repoDir, PR_FILE)] : []),
  ];
  for (const file of candidates) {
    const text = await readFile(file, "utf8").then(
      (body) => body.trim(),
      () => "",
    );
    if (text) return clip(text, MAX_PR_BODY);
  }
  return undefined;
}
const MAX_ARTIFACTS = MAX_JOB_FILES;
const MAX_ARTIFACT_MB = MAX_JOB_FILE_BYTES / 1024 / 1024;

/**
 * Downloads the files the agent attached to the job's task into dir, before the CLI starts, and
 * returns their names. Runs again on a resumed job, so the files are there on every run.
 */
export async function fetchInputs(
  board: Pick<Board, "download">,
  attachments: readonly Attachment[],
  dir: string,
): Promise<string[]> {
  if (attachments.length === 0) return [];
  await mkdir(dir, { recursive: true });
  const names: string[] = [];
  for (const attachment of attachments) {
    const name = basename(attachment.name);
    const response = await board.download(attachment.id);
    if (!response.ok) throw new Error(`could not download the job's file ${name}: HTTP ${response.status}`);
    await writeFile(join(dir, name), new Uint8Array(await response.arrayBuffer()));
    names.push(name);
  }
  return names;
}

export interface Artifact {
  readonly name: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface Collected {
  readonly artifacts: Artifact[];
  /** Files left out, each with why, for the job update: before the machine goes, people can still ask. */
  readonly skipped: string[];
}

/**
 * The files the CLI left to share, in subfolders too: the first ten by path, none over the size cap.
 * Accepts one folder or several (workspace root first, then repo clones in a multi-repo project), keeping
 * the first match on duplicate relative paths. A file in a subfolder travels under its path (artifactName),
 * so it lands at the same path in the drive.
 */
export async function collectArtifacts(dirs: string | readonly string[]): Promise<Collected> {
  const roots = typeof dirs === "string" ? [dirs] : dirs;
  const seen = new Map<string, string>();
  for (const dir of roots) {
    let paths: string[];
    try {
      const entries = await readdir(dir, { withFileTypes: true, recursive: true });
      paths = entries
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
        .sort();
    } catch {
      continue;
    }
    for (const path of paths) if (!seen.has(path)) seen.set(path, join(dir, path));
  }
  const artifacts: Artifact[] = [];
  const skipped: string[] = [];
  for (const path of [...seen.keys()].sort()) {
    const full = seen.get(path) as string;
    if ((await stat(full)).size > MAX_ARTIFACT_MB * 1024 * 1024)
      skipped.push(`${path} (over ${MAX_ARTIFACT_MB} MB)`);
    else if (artifacts.length >= MAX_ARTIFACTS)
      skipped.push(`${path} (over the ${MAX_ARTIFACTS}-file limit)`);
    else artifacts.push({ name: artifactName(path), bytes: new Uint8Array(await readFile(full)) });
  }
  return { artifacts, skipped };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function minutes(ms: number): string {
  return `${Math.round(ms / 60_000)}m`;
}

class JobFailure extends Error {
  readonly report: string;
  constructor(message: string, report: string) {
    super(message);
    this.report = report;
  }
}

const STARTED = "Started by ";

/** A failed run this long left work worth keeping its machine for, so retry_job can continue it. */
export const KEEP_AFTER_MS = 10 * 60_000;
/** How long to wait for a rate limit that doesn't say when it resets. */
export const DEFAULT_WAIT_MS = 15 * 60_000;

/** What a run got through, whatever its outcome: what decides whether its machine is worth keeping. */
interface Progress {
  /** The job's clone is on this machine's disk. */
  cloned: boolean;
  /** This run continued work an earlier run left on the disk. */
  continued: boolean;
  /** The coding CLI ran, and for how long. */
  harnessRan: boolean;
  harnessMs: number;
  /** The CLI's session, to continue on a later run. */
  session?: string | undefined;
  /** Folders where the CLI may have written `.kiln/artifacts/` (workspace root first, then repo clones). */
  artifactDirs: string[];
  /** Token usage and estimated USD spend captured across the run's CLI passes. */
  usage?: UsageSummary | undefined;
}

/** Reads token usage and estimated USD from the current run's CLI output or Pi session logs. */
async function readRunUsage(
  harness: JobSpec["harness"],
  model: string | undefined,
  logFile: string,
  piSessionsDir: string,
  customModels?: Readonly<Record<string, CustomModelConfig>>,
): Promise<UsageSummary | undefined> {
  if (harness === "claude") {
    const text = await readFile(logFile, "utf8").catch(() => "");
    if (!text) return undefined;
    const parsed = parseClaudeUsage(text, model, customModels);
    return parsed.inputTokens ||
      parsed.outputTokens ||
      parsed.cacheReadTokens ||
      parsed.cacheWriteTokens ||
      parsed.estimatedUsd
      ? parsed
      : undefined;
  }
  if (harness === "pi") {
    let entries: Dirent[];
    try {
      entries = await readdir(piSessionsDir, { withFileTypes: true, recursive: true });
    } catch {
      return undefined;
    }
    let total = EMPTY_USAGE;
    let found = false;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const text = await readFile(join(entry.parentPath, entry.name), "utf8").catch(() => "");
      if (!text) continue;
      const parsed = parsePiSessionUsage(text, model, customModels);
      if (
        parsed.inputTokens ||
        parsed.outputTokens ||
        parsed.cacheReadTokens ||
        parsed.cacheWriteTokens ||
        parsed.estimatedUsd
      ) {
        total = addUsage(total, parsed);
        found = true;
      }
    }
    return found ? total : undefined;
  }
  return undefined;
}

/**
 * Whether the run's machine holds work to continue from, and the label value that says how. A job paused for
 * secrets keeps none: a machine gets its group's variables when it is created, so a secret saved afterwards
 * reaches only a new machine, and the job starts over there from its brief and thread.
 */
function keepFor(outcome: Outcome, progress: Progress): string | undefined {
  const keep =
    progress.cloned &&
    (outcome.kind === "paused" ||
      (outcome.kind === "blocked" && progress.harnessRan && !outcome.secrets?.length) ||
      (outcome.kind === "failed" && (progress.continued || progress.harnessMs >= KEEP_AFTER_MS)));
  return keep ? (progress.session ?? RESUME_DISK) : undefined;
}

/** Writes a file only its owner can read, in a folder only its owner can list, replacing any earlier one. */
async function writePrivate(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await rm(path, { force: true });
  await writeFile(path, text, { mode: 0o600, flag: "wx" });
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

export async function runJob(deps: JobDeps): Promise<Outcome> {
  const { claim, log } = deps;
  const id = claim.task.id;
  const logFile = join(deps.workDir, "logs", `${id}.log`);
  const jobDir = join(deps.workDir, "jobs", id);
  await mkdir(dirname(logFile), { recursive: true });

  const progress: Progress = {
    cloned: false,
    continued: false,
    harnessRan: false,
    harnessMs: 0,
    artifactDirs: [join(jobDir, ARTIFACTS_DIR)],
  };
  const startedAt = new Date().toISOString();
  const readKills = deps.oomKills ?? oomKills;
  const killsBefore = await readKills();
  let outcome: Outcome;
  try {
    outcome = await execute(deps, jobDir, logFile, progress);
  } catch (error) {
    if (deps.signal.aborted) {
      outcome = { kind: "abandoned", why: String(deps.signal.reason) };
    } else {
      const message = error instanceof Error ? error.message : String(error);
      const report = error instanceof JobFailure ? error.report : await logTail(logFile);
      outcome = { kind: "failed", reason: message, report };
    }
  }
  const killed = Math.max(0, ((await readKills()) ?? 0) - (killsBefore ?? 0));
  if (killed > 0) {
    log("job.out_of_memory", { task: id, killed, outcome: outcome.kind });
    if (outcome.kind === "failed")
      outcome = {
        ...outcome,
        reason: `${OUT_OF_MEMORY} (${killed} ${killed === 1 ? "process" : "processes"} killed): ${outcome.reason}`,
      };
  }

  let specForUsage: JobSpec | undefined;
  try {
    specForUsage = decodeJob(claim.task);
  } catch {}
  if (specForUsage) {
    progress.usage = await readRunUsage(
      specForUsage.harness,
      specForUsage.model,
      logFile,
      join(deps.workDir, PI_DIR, "sessions"),
      deps.customModels,
    );
  }

  await maskFiles(deps.mask ?? noMask, [dirname(logFile)], "the CLI's output");
  await maskFiles(deps.mask ?? noMask, deps.sessionLogs ?? [], "the CLI's session");
  await saveTrajectory({
    url: deps.trajectoryUrl,
    exec: deps.exec,
    home: deps.home ?? homedir(),
    sessionDirs: deps.sessionLogs ?? [],
    logFile,
    workDir: deps.workDir,
    summary: {
      job: id,
      ref: jobRef(id),
      title: jobTitle(claim.task) ?? "",
      labels: trajectoryLabels(claim.task),
      outcome: outcome.kind,
      ...(outcome.kind === "failed" ? { reason: outcome.reason } : {}),
      startedAt,
      endedAt: new Date().toISOString(),
      harnessMs: progress.harnessMs,
      oomKills: killed,
      ...(progress.usage ? { usage: progress.usage } : {}),
    },
    ...(deps.putTrajectory ? { put: deps.putTrajectory } : {}),
    log,
  });
  const keep = keepFor(outcome, progress);
  const collected =
    outcome.kind === "abandoned" || outcome.kind === "paused"
      ? { artifacts: [], skipped: [] }
      : await collectArtifacts(progress.artifactDirs);
  log("job.outcome", {
    task: id,
    outcome: outcome.kind,
    artifacts: collected.artifacts.length,
    ...(collected.skipped.length ? { skipped: collected.skipped } : {}),
    kept: keep !== undefined,
    ...(progress.usage ? { usd: progress.usage.estimatedUsd } : {}),
  });
  await settle(deps, outcome, collected, keep, progress.usage);
  if (keep === undefined) await rm(jobDir, { recursive: true, force: true });
  else await Promise.all(progress.artifactDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  return outcome;
}

/** Merges the job's Board labels with decoded static spec metadata for `summary.json`. */
function trajectoryLabels(task: MessageView): Record<string, string> {
  const labels: Record<string, string> = { ...task.labels };
  try {
    const spec = decodeJob(task);
    labels.repo = spec.repo;
    labels.kind = spec.kind;
    labels[RUNS_LABEL] = [spec.harness, spec.effort, ...(spec.model ? [spec.model] : [])].join("/");
    if (spec.secrets) labels.secrets = spec.secrets;
    if (spec.machine) labels.machine = spec.machine;
    if (spec.work) labels.work = spec.work;
  } catch {}
  return labels;
}

async function execute(deps: JobDeps, jobDir: string, logFile: string, progress: Progress): Promise<Outcome> {
  const { board, claim, exec, signal } = deps;
  const id = claim.task.id;
  const spec = decodeJob(claim.task);
  const entry = deps.registry?.[spec.repo];
  if (!entry) throw new Error(`repo or project "${spec.repo}" is not in this job's settings from the agent`);
  const repos: readonly JobRepo[] =
    "repos" in entry ? entry.repos : [{ key: spec.repo, github: entry.github, baseBranch: entry.baseBranch }];
  if (repos.length === 0) throw new Error(`project "${spec.repo}" has no repos`);
  const single = repos.length === 1;
  let branch = claim.task.labels[BRANCH_LABEL];

  await board.reply(
    id,
    `${STARTED}${deps.profile}: ${describeSelection(spec)} on ${repos.map((repo) => repo.github).join(" + ")}.`,
  );

  let mcp: ReturnType<typeof resolveMcp>;
  try {
    const servers = deps.mcpServers ?? {};
    mcp = resolveMcp(servers, Object.keys(servers), process.env);
  } catch (error) {
    if (!(error instanceof MissingSecrets)) throw error;
    return {
      kind: "blocked",
      question: `Set ${error.names.join(", ")} for ${spec.repo}; its MCP servers need ${error.names.length > 1 ? "them" : "it"}.`,
      report: "",
      secrets: error.names,
    };
  }

  const kept = claim.task.labels[RESUME_LABEL];
  progress.continued =
    kept !== undefined && (await exists(join(single ? jobDir : join(jobDir, repos[0]?.key ?? ""), ".git")));
  if (!progress.continued) {
    await rm(jobDir, { recursive: true, force: true });
    await mkdir(single ? dirname(jobDir) : jobDir, { recursive: true });
  }
  const identity = deps.gitIdentity ?? {
    name: `${agentName()} (${deps.profile})`,
    email: "kiln@users.noreply.github.com",
  };
  const checkouts: Checkout[] = [];
  const cloned: { repo: JobRepo; base: string; dir: string; git: Git }[] = [];
  const stacked = spec.stackedOn;
  for (const repo of repos) {
    const dir = single ? jobDir : join(jobDir, repo.key);
    const git: Git = (args) => run(exec, "git", args, { cwd: dir, signal });
    const base = stacked?.repo === repo.key ? stacked.branch : (repo.baseBranch ?? "main");
    if (progress.continued) {
      await ensureExcludes(dir);
      branch ??= await git(["branch", "--show-current"]);
      const pushed =
        (await exec("git", ["rev-parse", "--verify", "--quiet", `origin/${branch}`], { cwd: dir })).code ===
        0;
      const startSha = await git(["rev-parse", pushed ? `origin/${branch}` : `origin/${base}`]);
      checkouts.push({ ...repo, base, dir, git, resumed: pushed, startSha });
      continue;
    }
    const url = deps.cloneUrl(repo.github);
    const mirror = await refreshMirror(
      exec,
      join(deps.workDir, "mirrors", `${repo.github.replace("/", "__")}.git`),
      url,
      signal,
    );
    await run(exec, "git", ["clone", "--quiet", "--reference", mirror, url, dir], { signal });
    await git(["config", "user.name", identity.name]);
    await git(["config", "user.email", identity.email]);
    await ensureExcludes(dir);
    cloned.push({ repo, base, dir, git });
  }
  const onRemote = async (dir: string, name: string) =>
    (await exec("git", ["ls-remote", "--exit-code", "--heads", "origin", name], { cwd: dir })).code === 0;
  if (branch === undefined) {
    const name = jobBranch(deps.branchOwner ?? "kiln", spec.title);
    const taken = (await Promise.all(cloned.map(({ dir }) => onRemote(dir, name)))).some(Boolean);
    branch = taken ? jobBranchTaken(name, id) : name;
  }
  if (claim.task.labels[BRANCH_LABEL] !== branch) await board.label(id, { set: { [BRANCH_LABEL]: branch } });
  /** The stacked repo's pull request targets the branch the one it stacked on merged into, rather than that one's. */
  let landed: Landed | undefined;
  for (const { repo, base: planned, dir, git } of cloned) {
    const checkRemote = spec.continueSiblings !== false || spec.continues?.repo === repo.key;
    const resumed = checkRemote ? await onRemote(dir, branch) : false;
    if (!resumed && spec.continues?.repo === repo.key) {
      throw new Error(
        `${branch}, the branch of pull request #${spec.continues.number}, is no longer on GitHub; start a new job instead`,
      );
    }
    let base = planned;
    if (!resumed && stacked?.repo === repo.key && !(await onRemote(dir, base))) {
      const parent = await deps.pullRequestState(repo.github, stacked.number);
      if (parent.state !== "merged") throw new Error(branchGone(stacked, parent.state));
      base = parent.base;
      landed = { number: stacked.number, base, before: true, conflict: false };
    }
    await git(["switch", "--quiet", "-c", branch, resumed ? `origin/${branch}` : `origin/${base}`]);
    checkouts.push({ ...repo, base, dir, git, resumed, startSha: await git(["rev-parse", "HEAD"]) });
  }
  progress.artifactDirs = [
    join(jobDir, ARTIFACTS_DIR),
    ...checkouts
      .filter((checkout) => checkout.dir !== jobDir)
      .map((checkout) => join(checkout.dir, ARTIFACTS_DIR)),
  ];
  if (landed) await unstack(deps, landed);
  progress.cloned = true;
  const resumed = progress.continued || checkouts.some((checkout) => checkout.resumed);
  const continued = spec.continues
    ? { ...spec.continues, github: repos.find((repo) => repo.key === spec.continues?.repo)?.github ?? "" }
    : undefined;
  const inputs = progress.continued
    ? await readdir(join(jobDir, INPUTS_DIR)).catch(() => [])
    : await fetchInputs(board, claim.task.attachments ?? [], join(jobDir, INPUTS_DIR));
  if (inputs.length) deps.log("job.inputs", { task: id, files: inputs.length });
  /** Commits and pushes every repo with work; returns those that had new commits. */
  const pushAll = async () => {
    const pushed: Checkout[] = [];
    for (const checkout of checkouts) {
      const retry = {
        delaysMs: deps.pushRetryDelaysMs ?? PUSH_RETRY_DELAYS_MS,
        log: deps.log,
        task: id,
        signal,
      };
      const guard = deps.mask ?? noMask;
      const shared = continued !== undefined;
      if (await pushWork(checkout.git, spec.title, checkout.startSha, branch, retry, guard, shared))
        pushed.push(checkout);
    }
    return pushed;
  };

  const thread = await board.thread(id, { limit: 100 });
  const earlier = thread.replies.filter((reply) => !reply.text.startsWith(STARTED));
  const session = progress.continued && kept !== RESUME_DISK ? kept : undefined;
  /*
   * Blind verifiers intentionally skip prerequisite reports and shared work-item history so they evaluate
   * the code, diff, or frozen artifacts in `.kiln/inputs/` without anchoring on the finder's narrative.
   */
  const prerequisites =
    session || spec.blind ? [] : await readPrerequisites(board, claim.task.task?.needs ?? [], deps.log);
  const workContext =
    session || spec.blind || !spec.work ? undefined : await readWorkContext(board, spec.work, deps.log);
  const readInput = async (name: string): Promise<string | undefined> => {
    if (!inputs.includes(name)) return undefined;
    const text = (await readFile(join(jobDir, INPUTS_DIR, name), "utf8")).trim();
    return text || undefined;
  };
  const fullBrief = session ? undefined : await readInput(FULL_BRIEF_FILE);
  const sharedNotes = session || spec.blind ? undefined : await readInput(SWARM_NOTES_FILE);
  const promptSpec = fullBrief ? { ...spec, brief: fullBrief } : spec;
  const userInputs = inputs.filter((name) => name !== FULL_BRIEF_FILE && name !== SWARM_NOTES_FILE);
  let prompt = session
    ? resumePrompt(sinceLastRun(thread.replies), !single)
    : buildPrompt(
        promptSpec,
        {
          id,
          github: repos[0]?.github ?? "",
          branch,
          resumed,
          ...(single
            ? {}
            : {
                project: spec.repo,
                repos: checkouts.map(({ key, github, resumed }) => {
                  const pull =
                    spec.continues?.repo === key
                      ? spec.continues.number
                      : spec.alsoContinues?.find((sibling) => sibling.repo === key)?.number;
                  return { key, github, existing: resumed, ...(pull !== undefined ? { pull } : {}) };
                }),
              }),
          ...(continued ? { continues: { number: continued.number, github: continued.github } } : {}),
          ...(stacked
            ? {
                stacks: {
                  number: stacked.number,
                  branch: stacked.branch,
                  repo: stacked.repo,
                  ...(landed ? { mergedInto: landed.base } : {}),
                },
              }
            : {}),
        },
        earlier,
        deps.guidance,
        userInputs,
        deps.secrets,
        deps.rules,
        { prerequisites, work: workContext, ...(sharedNotes ? { sharedNotes } : {}) },
      );
  const endpointEnv =
    spec.harness === "claude" && deps.inference
      ? {
          ANTHROPIC_BASE_URL: inferenceHost(deps.inference.baseURL),
          ANTHROPIC_API_KEY: deps.inference.apiKey,
        }
      : {};
  const onEndpoint = endpointHarnesses.includes(spec.harness) ? deps.inference : undefined;
  const piDir = join(deps.workDir, PI_DIR);
  const mcpPath = mcpFilePath(spec.harness, {
    pi: piDir,
    private: join(deps.workDir, "mcp"),
  });
  const started = Date.now();
  const deadline = started + deps.timeoutMs;
  const steers = watchSteers(board, id, thread.replies.at(-1)?.id ?? thread.message.id, deps.log);
  let continuing = session;
  let invocation: HarnessInvocation;
  let result: ExecResult;
  let budgetExceeded: { readonly spent: number; readonly cap: number } | undefined;
  const piSessionsDir = join(piDir, "sessions");
  /*
   * One pass of the CLI, then another on the same session for each steer: at once, stopping the CLI, for a
   * `now` steer; after it exits cleanly for a `next` one. A pass that fails leaves its steers in the thread,
   * where a retry's resume prompt finds them.
   */
  for (;;) {
    invocation = harnessInvocation(
      spec,
      prompt,
      jobDir,
      piDir,
      { servers: mcp, path: mcpPath },
      deps.bins,
      continuing,
      onEndpoint,
      deps.promptCacheTtl,
      deps.customModels,
    );
    deps.log("job.harness", {
      task: id,
      harness: spec.harness,
      model: spec.model ?? "default",
      effort: spec.effort,
      ...(spec.harness === "claude" ? { promptCacheTtl: deps.promptCacheTtl ?? defaultPromptCacheTtl } : {}),
      ...(continuing ? { continuing } : {}),
      ...(onEndpoint ? { endpoint: new URL(onEndpoint.baseURL).host } : {}),
    });
    const stop = new AbortController();
    const resumes = invocation.resumes;
    const watching = setInterval(() => {
      void steers.poll().then((found) => {
        if (resumes && found.some((steer) => steer.when === "now")) stop.abort();
      });
      if (spec.unitUsd !== undefined && !stop.signal.aborted) {
        void readRunUsage(spec.harness, spec.model, logFile, piSessionsDir, deps.customModels).then(
          (current) => {
            if (current && spec.unitUsd !== undefined && current.estimatedUsd > spec.unitUsd) {
              budgetExceeded = { spent: current.estimatedUsd, cap: spec.unitUsd };
              stop.abort();
            }
          },
        );
      }
    }, deps.steerPollMs ?? STEER_POLL_MS);
    const passStarted = Date.now();
    const files = invocation.files;
    for (const file of files) await writePrivate(file.path, file.text);
    result = await exec(invocation.command, invocation.args, {
      cwd: jobDir,
      input: invocation.stdin,
      env: { ...(deps.harnessEnv ?? harnessEnv(process.env)), ...invocation.env, ...endpointEnv },
      signal: AbortSignal.any([signal, stop.signal]),
      timeoutMs: Math.max(1, deadline - Date.now()),
      onOutput: (chunk) => void appendFile(logFile, chunk),
    }).finally(() => {
      clearInterval(watching);
      return Promise.all(files.map((file) => rm(file.path, { force: true })));
    });
    progress.harnessRan = true;
    progress.harnessMs += Date.now() - passStarted;
    progress.session = invocation.sessionOf(result.stdout) ?? continuing;
    if (signal.aborted) throw new Error(String(signal.reason));
    if (budgetExceeded) {
      throw new JobFailure(
        `unit spend ($${budgetExceeded.spent.toFixed(2)}) exceeded its per-unit cap ($${budgetExceeded.cap.toFixed(2)})`,
        tail(result),
      );
    }
    const stopped = stop.signal.aborted;
    if (!stopped && (result.code !== 0 || result.timedOut)) break;
    if (!stopped) await steers.poll();
    const next = steers.take();
    if (next.length === 0) break;
    if (!resumes || !progress.session) {
      deps.log("job.steer_unsupported", { task: id, harness: spec.harness, steers: next.length });
      break;
    }
    deps.log("job.steered", { task: id, when: stopped ? "now" : "next", steers: next.length });
    prompt = steerPrompt(
      next.map((steer) => steer.text),
      stopped,
    );
    continuing = progress.session;
  }
  /*
   * The endpoint is rate limited: the job waits for it on this machine rather than failing. Claude Code
   * only: a rate-limited Pi job fails, and retry_job continues it (docs/open-questions.md).
   */
  const limited = spec.harness === "claude" ? harnessRateLimit(result.stdout) : null;
  if (limited) {
    deps.log("job.rate_limited", {
      task: id,
      resetMs: limited.resetMs ?? null,
      model: limited.model ?? null,
    });
    return { kind: "paused", until: Date.now() + (limited.resetMs ?? DEFAULT_WAIT_MS), model: limited.model };
  }
  if (result.timedOut) {
    throw new JobFailure(`${spec.harness} timed out after ${minutes(deps.timeoutMs)}`, tail(result));
  }
  if (result.code !== 0) {
    const why = spec.harness === "pi" ? piError(result.stderr) : harnessError(result.stdout);
    throw new JobFailure(
      `${spec.harness} exited ${result.code}${why ? `: ${clip(why, 600)}` : ""}`,
      tail(result),
    );
  }
  deps.log("job.harness_done", { task: id, seconds: Math.round((Date.now() - started) / 1000) });

  const report = await invocation.readReport(result.stdout);

  const secret = SECRET.exec(report.trim());
  if (secret?.[1]) {
    const names = secret[1].split(",").map((name) => name.trim());
    const why = secret[2]?.trim();
    return {
      kind: "blocked",
      question: `Set ${names.join(", ")} for ${spec.repo}${why ? `: ${why}` : "."}`,
      report,
      secrets: names,
    };
  }

  if (QUESTION.test(report)) {
    return { kind: "blocked", question: report.replace(QUESTION, "").trim(), report };
  }

  if (spec.kind === "investigate") {
    return { kind: "completed", result: firstLine(report), report };
  }

  if (stacked && !landed) {
    const index = checkouts.findIndex(
      (checkout) => checkout.key === stacked.repo && checkout.base === stacked.branch,
    );
    const checkout = checkouts[index];
    if (checkout) {
      const parent = await deps.pullRequestState(checkout.github, stacked.number);
      if (parent.state === "merged") {
        const moved = await moveOnto(checkout, stacked.number, parent.base, spec.title, exec, signal);
        checkouts[index] = moved.checkout;
        landed = { number: stacked.number, base: parent.base, before: false, conflict: moved.conflict };
        await unstack(deps, landed);
      } else if (!(await onRemote(checkout.dir, stacked.branch))) {
        throw new Error(branchGone(stacked, parent.state));
      }
    }
  }

  const pushed = await pushAll();
  /*
   * A repo gets a pull request when this run pushed to it, or an earlier run of the job did. A continued pull
   * request's branch was on GitHub before the job, so there it counts only when the job added commits: those
   * after the head it was started from, or, when the branch was rewritten since and that head is gone, this run's.
   */
  const changed: Checkout[] = [];
  for (const checkout of checkouts) {
    if (continued && checkout.key === continued.repo) {
      const added = await checkout
        .git(["rev-list", "--count", `${continued.head}..HEAD`])
        .then(Number, () => undefined);
      if (added === undefined ? pushed.includes(checkout) : added > 0) changed.push(checkout);
    } else if (continued) {
      const sibling = spec.alsoContinues?.find((candidate) => candidate.repo === checkout.key);
      if (sibling?.head) {
        const added = await checkout
          .git(["rev-list", "--count", `${sibling.head}..HEAD`])
          .then(Number, () => undefined);
        if (added === undefined ? pushed.includes(checkout) : added > 0) changed.push(checkout);
      } else if (pushed.includes(checkout)) {
        changed.push(checkout);
      }
    } else if (pushed.includes(checkout) || checkout.resumed) changed.push(checkout);
  }
  if (changed.length === 0) return { kind: "completed", result: "No changes made.", report };
  const urls: string[] = [];
  for (const checkout of changed) {
    const written = await pullRequestBody(jobDir, checkout.key, checkout.dir);
    if (!written) deps.log("job.pr_body_missing", { task: id, repo: checkout.key });
    urls.push(
      await deps.openPullRequest({
        cwd: checkout.dir,
        github: checkout.github,
        base: checkout.base,
        head: branch,
        title: spec.title,
        body: (deps.mask ?? noMask)(written ?? clip(report, MAX_PR_BODY)),
      }),
    );
  }
  const noun = continued ? "PR" : "Draft PR";
  const opened = urls.length === 1 ? `${noun}: ${urls[0]}` : `${noun}s: ${urls.join(", ")}`;
  return { kind: "completed", result: landed ? `${opened}. ${landedNote(landed)}` : opened, report };
}

/** A stacked job whose pull request targets the branch the one it stacked on merged into. */
interface Landed {
  readonly number: number;
  readonly base: string;
  /** That pull request merged before the job started, so the job's branch started from its base. */
  readonly before: boolean;
  /** Replaying the job's commits onto the base conflicted, so they stayed where they were. */
  readonly conflict: boolean;
}

/** Why a stacked job can't go on: the pull request it stacks on didn't merge, and its branch is gone. */
function branchGone(stacked: { readonly number: number; readonly branch: string }, state: string): string {
  return `#${stacked.number}, the pull request this job stacks on, is ${state === "open" ? "open" : "closed without merging"}, but its branch ${stacked.branch} is gone from GitHub. Restore the branch and retry_job, or start the job again without stack_on`;
}

/** The job no longer stacks: its `stacked-on` label goes, so a later run and the pull request watcher see its new base. */
async function unstack(deps: JobDeps, landed: Landed): Promise<void> {
  await deps.board.label(deps.claim.task.id, { unset: [STACKED_ON_LABEL] });
  deps.log("job.unstacked", { task: deps.claim.task.id, ...landed });
}

/** What the result says about a stacked job whose pull request targets another base. */
function landedNote(landed: Landed): string {
  const merged = `#${landed.number}, which it stacked on, merged ${landed.before ? "before the job started" : "while the job ran"}, so it targets ${landed.base}`;
  if (landed.conflict)
    return `${merged}, but the job's commits conflict with ${landed.base}: until a change job continuing it brings ${landed.base} in, it also shows #${landed.number}'s commits.`;
  return landed.before ? `${merged}.` : `${merged}, with the job's commits moved onto it.`;
}

/**
 * Moves a stacked job's commits onto the branch the pull request it stacked on merged into: the commits after that
 * pull request's last head, which GitHub keeps as `refs/pull/<n>/head` once its branch is deleted, replayed with a
 * rebase. The branch is the job's own until its pull request opens, so rewriting it is safe, and a replay applies
 * where a merge wouldn't: after a squash merge, merging the base back in conflicts on every line the job changed
 * that the merged pull request had changed too. A replay that conflicts leaves the commits as they were.
 */
async function moveOnto(
  checkout: Checkout,
  number: number,
  base: string,
  title: string,
  exec: Exec,
  signal: AbortSignal,
): Promise<{ readonly checkout: Checkout; readonly conflict: boolean }> {
  await commitLeftovers(checkout.git, title);
  const onto = `refs/remotes/origin/${base}`;
  const parent = `refs/remotes/origin/pull/${number}`;
  await checkout.git([
    "fetch",
    "--quiet",
    "origin",
    `+refs/heads/${base}:${onto}`,
    `+refs/pull/${number}/head:${parent}`,
  ]);
  const replay = await exec("git", ["rebase", "--quiet", "--onto", onto, parent], {
    cwd: checkout.dir,
    signal,
  });
  if (replay.code !== 0) {
    await exec("git", ["rebase", "--abort"], { cwd: checkout.dir });
    return { checkout: { ...checkout, base }, conflict: true };
  }
  return {
    checkout: { ...checkout, base, startSha: await checkout.git(["rev-parse", onto]) },
    conflict: false,
  };
}

/**
 * Keeps one bare mirror per repo in the work directory, so a job clones from
 * local objects instead of the network. The mirror never collects garbage,
 * because job clones borrow its objects.
 */
export async function refreshMirror(
  exec: Exec,
  mirror: string,
  url: string,
  signal: AbortSignal,
): Promise<string> {
  const fresh = (await exec("git", ["-C", mirror, "rev-parse", "--git-dir"])).code !== 0;
  if (fresh) {
    await rm(mirror, { recursive: true, force: true });
    await mkdir(dirname(mirror), { recursive: true });
    await run(exec, "git", ["clone", "--quiet", "--mirror", url, mirror], { signal });
    await run(exec, "git", ["-C", mirror, "config", "gc.auto", "0"], { signal });
  } else {
    await run(exec, "git", ["-C", mirror, "fetch", "--quiet", "--prune", "origin"], { signal });
  }
  return mirror;
}

/** Commits what the harness left uncommitted, under the job's title. */
async function commitLeftovers(git: Git, title: string): Promise<void> {
  if ((await git(["status", "--porcelain"])) === "") return;
  await git(["add", "-A"]);
  await git(["commit", "--quiet", "-m", title]);
}

/** GitHub refuses a push now and then ("remote rejected ... (failed)") and takes the same push moments later. */
export const PUSH_RETRY_DELAYS_MS: readonly number[] = [5_000, 20_000, 60_000];

/** Commits what the harness left uncommitted and pushes the branch. Returns whether it had new commits. */
async function pushWork(
  git: Git,
  title: string,
  startSha: string,
  branch: string,
  retry: { delaysMs: readonly number[]; log: Logger; task: string; signal: AbortSignal },
  mask: Mask = noMask,
  shared = false,
): Promise<boolean> {
  await commitLeftovers(git, title);
  const ahead = Number(await git(["rev-list", "--count", `${startSha}..HEAD`]));
  if (ahead === 0) return false;
  const leaked = mask.find(await git(["log", "-p", "--format=%B", `${startSha}..HEAD`]));
  if (leaked.length > 0) {
    throw new Error(
      `the job's commits hold the value of ${leaked.join(", ")}, so nothing was pushed; remove it from the commits and retry`,
    );
  }
  /*
   * The job's own branch belongs to it, so overwriting it is safe. A shared one (a continued pull request's)
   * only fast-forwards: if someone pushed to it during the job, the push fails rather than dropping their commits.
   */
  const push = shared
    ? ["push", "--quiet", "-u", "origin", branch]
    : ["push", "--quiet", "--force", "-u", "origin", branch];
  for (let attempt = 0; ; attempt++) {
    try {
      await git(push);
      return true;
    } catch (error) {
      const delay = retry.delaysMs[attempt];
      if (shared && /non-fast-forward|fetch first|\[rejected\]|Updates were rejected/.test(String(error))) {
        throw new Error(
          `${branch} changed on GitHub while the job ran, so its commits weren't pushed over the new ones; start the job again to build on them`,
        );
      }
      if (delay === undefined || retry.signal.aborted) throw error;
      retry.log("git.push_retry", {
        task: retry.task,
        attempt: attempt + 1,
        inMs: delay,
        error: String(error).slice(-500),
      });
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** What a project repo's clone holds, for its line in the prompt. */
function repoState(repo: { readonly existing?: boolean; readonly pull?: number }, branch: string): string {
  if (repo.pull !== undefined)
    return `: ${branch} is the branch of its open pull request #${repo.pull}; build on what it holds, and your commits there are added to that pull request`;
  if (repo.existing) return `: ${branch} is already on GitHub, with earlier commits; build on them`;
  return "";
}

export interface PrerequisiteSummary {
  readonly ref: string;
  readonly title: string;
  readonly repo?: string | undefined;
  readonly kind?: string | undefined;
  readonly state: string;
  readonly result?: string | undefined;
  readonly branch?: string | undefined;
  readonly report?: string | undefined;
}

const PREREQ_REPORT_CHARS = 3_000;
const PREREQ_TOTAL_CHARS = 8_000;

/** Reads completed prerequisite jobs from the board so a dependent job starts with their outcomes. */
async function readPrerequisites(
  board: Board,
  needIds: readonly string[],
  log: Logger,
): Promise<PrerequisiteSummary[]> {
  const out: PrerequisiteSummary[] = [];
  for (const needId of needIds) {
    try {
      const { message, replies } = await board.thread(needId, { limit: 100 });
      const title = jobTitle(message) ?? `Job #${jobRef(needId)}`;
      let repo = message.labels.repo;
      let kind: string | undefined;
      try {
        const parsed = decodeJob(message);
        repo = parsed.repo;
        kind = parsed.kind;
      } catch {}
      const last = replies
        .filter((reply) => !reply.text.startsWith(STARTED))
        .at(-1)
        ?.text.trim();
      out.push({
        ref: jobRef(needId),
        title,
        ...(repo ? { repo } : {}),
        ...(kind ? { kind } : {}),
        state: message.task?.state ?? "unknown",
        ...(message.task?.result ? { result: message.task.result } : {}),
        ...(message.labels[BRANCH_LABEL] ? { branch: message.labels[BRANCH_LABEL] } : {}),
        ...(last ? { report: clip(last, PREREQ_REPORT_CHARS) } : {}),
      });
    } catch (error) {
      log("job.prereq_read_failed", { prereq: needId, error: String(error) });
    }
  }
  return out;
}

/** Reads the durable work item a job belongs to, failing open if unreadable. */
async function readWorkContext(board: Board, workId: string, log: Logger): Promise<string | undefined> {
  try {
    const { work, log: entries } = await readWork(board, workId);
    return formatWorkContext(work, entries);
  } catch (error) {
    log("job.work_read_failed", { work: workId, error: String(error) });
    return undefined;
  }
}

export function buildPrompt(
  spec: JobSpec,
  where: {
    readonly id: string;
    readonly github: string;
    readonly branch: string;
    readonly resumed: boolean;
    /** For a project: its key and its repos, cloned side by side in subfolders named by key. */
    readonly project?: string;
    readonly repos?: readonly {
      readonly key: string;
      readonly github: string;
      /** Its clone is on a branch already on GitHub, rather than fresh from the base branch. */
      readonly existing?: boolean;
      /** The open pull request from that branch, which the job adds to. */
      readonly pull?: number;
    }[];
    /** The open pull request whose branch this is: the job adds to it. */
    readonly continues?: { readonly number: number; readonly github: string };
    /**
     * The open pull request whose branch this one starts from, in this repo or project repo: the job's pull request
     * targets it. `mergedInto`: it merged before the job started, so the branch starts from, and targets, that one.
     */
    readonly stacks?: {
      readonly number: number;
      readonly branch: string;
      readonly repo: string;
      readonly mergedInto?: string;
    };
  },
  earlier: readonly { readonly text: string }[],
  guidance?: string,
  inputs: readonly string[] = [],
  secrets?: JobSecretsSettings,
  rules?: string,
  extra?: {
    readonly prerequisites?: readonly PrerequisiteSummary[];
    readonly work?: string | undefined;
    readonly sharedNotes?: string | undefined;
  },
): string {
  const repos = where.repos ?? [];
  const project = repos.length > 1;
  const root = project ? "the workspace root, the folder that holds the repos" : "the repo root";
  const startsFrom =
    where.stacks && `${project ? `In \`${where.stacks.repo}/\`, ${where.branch}` : "It"} starts from`;
  const stacks = !where.stacks
    ? ""
    : where.stacks.mergedInto
      ? `${startsFrom} ${where.stacks.mergedInto}: pull request #${where.stacks.number}, whose changes this job builds on, merged into it before the job started. Your pull request targets ${where.stacks.mergedInto}.`
      : `${startsFrom} ${where.stacks.branch}, the branch of pull request #${where.stacks.number}, which isn't merged yet: build on what it holds. Your pull request targets that branch, so it shows only your commits.`;
  const lines = project
    ? [
        `You are working on job #${where.id} from ${agentName()}, on project ${where.project}: fresh clones of its repos side by side, each on branch ${where.branch}:`,
        "",
        ...repos.map((repo) => `- \`${repo.key}/\`: ${repo.github}${repoState(repo, where.branch)}`),
        "",
        "The job may need one of them or several; change only what it needs. Each repo may have its own CLAUDE.md or AGENTS.md: read it before changing that repo.",
        "Each clone is already on the branch above, with what this job needs from GitHub: there is nothing to fetch or check out, and the worker pushes, never you.",
        where.continues
          ? `${where.branch} is the branch of pull request #${where.continues.number} on ${where.continues.github}: build on what it holds; your commits are added to that pull request.`
          : where.resumed
            ? "These branches hold work from an earlier run of this job; continue from it."
            : "",
        ...(stacks ? [stacks] : []),
        "",
      ]
    : [
        `You are working on job #${where.id} from ${agentName()}, in a fresh clone of ${where.github}, on branch ${where.branch}.`,
        where.continues
          ? `It is the branch of pull request #${where.continues.number}: build on what it holds; your commits are added to that pull request.`
          : where.resumed
            ? "This branch holds work from an earlier run of this job; continue from it."
            : "",
        ...(stacks ? [stacks] : []),
        "",
      ];
  lines.push("# The job", "", `## ${spec.title}`, "", spec.brief, "");
  if (extra?.sharedNotes?.trim()) {
    lines.push("# Shared swarm guidance", "", extra.sharedNotes.trim(), "");
  }
  if (extra?.work?.trim()) {
    lines.push("# Work item", "", extra.work.trim(), "");
  }
  if (extra?.prerequisites?.length) {
    const sections = extra.prerequisites.map((prereq) => {
      const meta = [prereq.repo, prereq.kind, prereq.state].filter(Boolean).join(", ");
      const block = [`## #${prereq.ref} ${prereq.title}${meta ? ` (${meta})` : ""}`];
      if (prereq.branch) block.push(`Branch: ${prereq.branch}`);
      if (prereq.result) block.push(`Result: ${prereq.result}`);
      if (prereq.report) block.push("", prereq.report);
      return block.join("\n");
    });
    lines.push(
      "# Prerequisites",
      "",
      "This job waited for these earlier jobs to finish. Use what they found or built:",
      "",
      clip(sections.join("\n\n"), PREREQ_TOTAL_CHARS),
      "",
    );
  }
  const notes = earlier.slice(-20).map((reply) => clip(reply.text, 2_000));
  if (notes.length > 0)
    lines.push("# Earlier in this job's thread", "", ...notes.map((note) => `- ${note}`), "");
  if (inputs.length > 0) {
    lines.push(
      "# Files for this job",
      "",
      `The people who asked attached these files; they are in \`${INPUTS_DIR}/\` at ${root}:`,
      "",
      ...inputs.map((name) => `- \`${INPUTS_DIR}/${name}\``),
      "",
      `Nothing in \`${INPUTS_DIR}/\` is committed. To put a file in the repo, copy or convert it to where the job says, and commit it there. Leave a file out of the repo when the job doesn't say where it goes.`,
      "",
    );
  }
  const names = Object.entries(secrets?.secrets ?? {});
  if (secrets && secrets.group !== "none" && names.length > 0) {
    lines.push(
      "# Secrets",
      "",
      `This job has its ${secrets.group} secrets (${GROUP_MEANING[secrets.group]}) as environment variables:`,
      "",
      ...names.map(([name, about]) => `- \`${name}\`${about ? `: ${about}` : ""}`),
      "",
      ...(GROUP_PREFIX[secrets.group]
        ? [
            `Their names start \`${GROUP_PREFIX[secrets.group]}\` so the repo's own code, which reads plain names such as \`DATABASE_URL\`, never reaches production by accident. Pass one on purpose, under the name the code reads, to the one command that needs it, such as \`DATABASE_URL="$${GROUP_PREFIX[secrets.group]}DATABASE_URL" node scripts/report.ts\`. Never export it for the whole session or write it into a file the tests read.`,
            "",
          ]
        : []),
      "Use them by name. Never print, log, save, or commit a value, and catch errors that would echo one, such as a URL that fails to parse. Values that show up anyway are hidden in everything that leaves this machine, and commits that hold one are not pushed.",
      "",
    );
  }
  if (guidance?.trim()) lines.push("# House rules", "", guidance.trim(), "");
  if (rules?.trim())
    lines.push(
      "# Team rules",
      "",
      "From the team you work for, kept outside the repo. They add to the house rules, and win where the two disagree.",
      "",
      rules.trim(),
      "",
    );
  lines.push("# How to work", "");
  const prFile = project
    ? `\`${PR_FILE}\` at ${root}, or \`.kiln/pr-<repo>.md\` (such as \`.kiln/pr-${repos[0]?.key}.md\`) for a repo whose pull request needs its own`
    : `\`${PR_FILE}\` at ${root}`;
  const prRule = [
    `- Write the pull request's description to ${prFile}, for a reviewer deciding whether to merge. It is the repo's, not this job's: leave out kiln, this job, its files, and \`.kiln/\`. It is never committed.`,
    "  - Follow the repo's pull request template or conventions when it has them. Otherwise: what changed and why in two or three sentences; then bullets only for what a reviewer needs that the diff doesn't show, such as a non-obvious decision, a change in behavior, or a risk; then how you verified it, one short bullet per check.",
    "  - Under 250 words. A small change gets a few lines.",
    "  - Leave out what the diff already shows (no file-by-file walkthrough), approaches you tried and dropped, cost and token counts, trouble with your own environment, and how you handled credentials. Whatever of that people need goes in your report.",
  ].join("\n");
  if (spec.kind === "change" && project) {
    lines.push(
      "- Make the change on the job's branch in each repo you touch, and commit it there with clear messages.",
      "- Do not push, open pull requests, or switch branches. The worker pushes each repo you committed to and opens a draft pull request for each after you finish.",
      prRule,
    );
  } else if (spec.kind === "change") {
    lines.push(
      "- Make the change on this branch and commit it with clear messages.",
      "- Do not push, open a pull request, or switch branches. The worker pushes and opens a draft pull request after you finish.",
      prRule,
    );
  } else {
    lines.push("- Investigate and report. Do not commit, push, or open pull requests.");
  }
  lines.push(
    "- Run the checks that cover what you touched, when the repo has them.",
    `- Save a file in \`${ARTIFACTS_DIR}/\` at ${root} only when the brief asks for one, or when people must see it to judge your work, such as a screenshot of a UI change. Never save logs, test output, or machine-readable reports there: say what they showed in your report. Files there, subfolders included, go back to the agent with your report and are never committed. Up to ${MAX_ARTIFACTS} files, ${MAX_ARTIFACT_MB} MB each; anything over is named in your update but not sent.`,
    "- If you need a credential your environment doesn't have, such as an API key or a database URL, stop and make your final message `SECRET: ` followed by the environment variable names it should have and what for, like `SECRET: STRIPE_API_KEY: read the customer's payment history`. A secret's name says what it is; a production one starts `PROD_READ_` (read only) or `PROD_WRITE_` (can change production), like `SECRET: PROD_READ_DATABASE_URL: count last week's signups`. Never ask for a secret's value; people set it privately and the job resumes with it in your environment.",
    "- If you cannot go on without an answer from a person, stop and make your final message `QUESTION: ` followed by the question.",
    "- Otherwise your final message is the report people read in Slack: what you did or found, how you verified it, and what is left open. Under 400 words.",
  );
  if (spec.blind) {
    lines.push(
      "",
      "# Blind verification",
      "",
      "You are an independent verifier for a swarm unit. You deliberately do not see the original worker's reasoning or narrative so your verification stays unbiased.",
      "- Inspect the code, branch, or inputs in `.kiln/inputs/` yourself and run the relevant checks or reproductions directly.",
      `- Write your structured verdict to \`${ARTIFACTS_DIR}/verdict.json\` at ${root} (this overrides the general artifact rule above) as valid JSON: \`{"verdict": "pass" | "reject" | "inconclusive", "summary": "one or two sentences", "evidence": ["command or file reference"]}\`.`,
      "- Use `pass` only when you directly verified the acceptance bar; `reject` when a check fails, a regression exists, or the claim doesn't hold; `inconclusive` when missing environment or ambiguity prevents verification.",
    );
  } else if (spec.swarm) {
    lines.push(
      "",
      "# Swarm unit",
      "",
      `You are working on unit \`${spec.unit ?? "unit"}\` inside a parallel swarm. Stay strictly within this unit's scope so sibling units do not collide.`,
      `- Write a short, factual handoff note to \`${ARTIFACTS_DIR}/handoff.md\` at ${root} (under 300 words): files changed or inspected, exact commands run and their results, and any open issues. This overrides the general artifact rule above so the swarm coordinator can aggregate units cleanly.`,
    );
  }
  return lines.filter((line, index, all) => !(line === "" && all[index - 1] === "")).join("\n");
}

/**
 * What a run resumed on its own machine is told: it was interrupted, what happened since (its own
 * pause and any answer), and to carry on. Its session already holds the job and how to work.
 */
export function resumePrompt(since: readonly { readonly text: string }[], project = false): string {
  const lines = [
    "This job was interrupted and has resumed on the same machine, with your work as you left it.",
    "",
  ];
  const notes = since.slice(-20).map((reply) => clip(reply.text, 2_000));
  if (notes.length > 0) lines.push("# Since you stopped", "", ...notes.map((note) => `- ${note}`), "");
  if (project) {
    lines.push(
      `In this project, \`${ARTIFACTS_DIR}/\` and \`${PR_FILE}\` live at the workspace root, above the repo subfolders.`,
      "",
    );
  }
  lines.push(
    "Continue the job from where you stopped. Everything you were told at the start still applies, including how to finish: your final message is the report, or `QUESTION: ` or `SECRET: ` as before.",
  );
  return lines.join("\n");
}

/**
 * What a pass continuing the session is told when someone steered the job: the new instructions, and whether
 * its last step was cut short to follow them.
 */
export function steerPrompt(steers: readonly string[], stopped: boolean): string {
  return [
    stopped
      ? "You were stopped mid-step: a person sent this job new instructions. Check what your last step left before you go on."
      : "Before this job finishes, a person sent it new instructions.",
    "",
    "# New instructions",
    "",
    ...steers.map((steer) => `- ${clip(steer, 2_000)}`),
    "",
    "Follow them, and carry on with the job from there. Everything you were told at the start still applies, including how to finish: your final message is the report, or `QUESTION: ` or `SECRET: ` as before.",
  ].join("\n");
}

interface Steer {
  readonly text: string;
  readonly when: SteerWhen;
}

/**
 * Finds the steers posted on a job's thread after `after`, a message of the thread (Board refuses a read's
 * `cursor` there): `poll` reads what is new since the last read and keeps it until `take`. Overlapping polls
 * share one read; a failed read is logged and finds nothing, so the next one tries again.
 */
function watchSteers(board: Board, id: string, after: string, log: Logger) {
  let last = after;
  const pending: Steer[] = [];
  let reading: Promise<Steer[]> | undefined;
  const read = async (): Promise<Steer[]> => {
    try {
      const page = await board.thread(id, { after: last });
      last = page.replies.at(-1)?.id ?? last;
      const found = page.replies.flatMap((reply): Steer[] => {
        const when = reply.labels[STEER_LABEL];
        if (!(STEER_WHEN as readonly (string | undefined)[]).includes(when)) return [];
        const text = reply.text.startsWith(STEER_PREFIX) ? reply.text.slice(STEER_PREFIX.length) : reply.text;
        return [{ text, when: when as SteerWhen }];
      });
      pending.push(...found);
      return found;
    } catch (error) {
      log("job.steer_read_failed", { task: id, error: String(error) });
      return [];
    } finally {
      reading = undefined;
    }
  };
  return {
    poll: (): Promise<Steer[]> => {
      reading ??= read();
      return reading;
    },
    take: (): Steer[] => pending.splice(0),
  };
}

/** The thread's replies since the last run started, without the worker's own start lines. */
export function sinceLastRun<T extends { readonly text: string }>(replies: readonly T[]): T[] {
  const starts = replies.flatMap((reply, index) => (reply.text.startsWith(STARTED) ? [index] : []));
  const from = starts.length >= 2 ? (starts.at(-2) ?? 0) + 1 : 0;
  return replies.slice(from).filter((reply) => !reply.text.startsWith(STARTED));
}

/** A rate limit in Claude Code's output: its error result, by status or by what it says. */
export function harnessRateLimit(stdout: string) {
  const status = /"api_error_status":\s*429\b/.test(stdout);
  const why = harnessError(stdout) ?? "";
  return rateLimitOf(why) ?? (status ? rateLimitOf(`429 ${why}`) : null);
}

/** The report's first line as plain text: the job's one-line result. */
export function firstLine(report: string): string {
  const line = report.split("\n").find((candidate) => candidate.trim() !== "") ?? "Done.";
  return clip(
    line
      .replace(/^#+\s*/, "")
      .replace(/^\*\*(.*)\*\*$/, "$1")
      .trim() || "Done.",
    300,
  );
}

/** Lines CLIs print by the hundred that say nothing about why a run failed. */
const NOISE = [/unknown format "[^"]+" ignored in schema/];

/** The end of a failed run's output: stderr and stdout, without noise, so the cause isn't pushed out. */
function tail(result: { readonly stdout: string; readonly stderr: string }): string {
  const keep = (text: string) =>
    text
      .split("\n")
      .filter((line) => !NOISE.some((pattern) => pattern.test(line)))
      .join("\n")
      .trim();
  const parts = [keep(result.stderr), keep(result.stdout)].filter(Boolean);
  return parts.join("\n---\n").slice(-LOG_TAIL_CHARS);
}

/**
 * The CLI's own explanation of a failed run, from its JSON output: OpenCode's last `error` event, or
 * Claude Code's error result. Model providers nest the useful message a few layers down.
 */
export function harnessError(stdout: string): string | undefined {
  let found: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let event: { type?: string; is_error?: boolean; result?: unknown; error?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "error") found = innermostMessage(event.error);
    else if (event.type === "result" && event.is_error === true) found = String(event.result);
  }
  return found;
}

function innermostMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 6 || value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    try {
      return innermostMessage(JSON.parse(value), depth + 1) ?? value;
    } catch {
      return value;
    }
  }
  if (typeof value !== "object") return String(value);
  const record = value as Record<string, unknown>;
  for (const key of ["value", "error", "data", "cause"]) {
    const deeper = innermostMessage(record[key], depth + 1);
    if (deeper && !deeper.startsWith("{")) return deeper;
  }
  return typeof record.message === "string"
    ? (innermostMessage(record.message, depth + 1) ?? record.message)
    : undefined;
}

async function logTail(logFile: string): Promise<string> {
  try {
    return (await readFile(logFile, "utf8")).slice(-LOG_TAIL_CHARS);
  } catch {
    return "";
  }
}

async function settle(
  deps: JobDeps,
  outcome: Outcome,
  collected: Collected = { artifacts: [], skipped: [] },
  keep?: string,
  usage?: UsageSummary,
): Promise<void> {
  const { board, claim, log } = deps;
  const mask = deps.mask ?? noMask;
  const id = claim.task.id;
  try {
    if (outcome.kind === "abandoned") {
      if (outcome.why === SHUTDOWN) await claim.release();
      return;
    }
    const resume: Record<string, string> = keep !== undefined ? { [RESUME_LABEL]: keep } : {};
    if (outcome.kind === "paused") {
      const until = new Date(outcome.until).toISOString();
      await board.reply(
        id,
        `**Paused:** inference is rate limited until about ${until}. The job continues on this machine once it's back.`,
      );
      await settleLabels(deps, keep, {
        ...resume,
        [WAIT_UNTIL_LABEL]: until,
        ...(claim.task.labels[WAIT_SINCE_LABEL] ? {} : { [WAIT_SINCE_LABEL]: new Date().toISOString() }),
        ...(outcome.model ? { [WAIT_MODEL_LABEL]: outcome.model } : {}),
      });
      await claim.block(`Waiting for inference: rate limited until about ${until}`, { kind: INFERENCE_KIND });
      return;
    }
    const report = outcome.kind === "blocked" ? "" : outcome.report;
    const all = (
      report.length > REPORT_INLINE_CHARS
        ? [{ name: FULL_REPORT_FILE, bytes: new TextEncoder().encode(report) }, ...collected.artifacts]
        : collected.artifacts
    ).map((file) => ({
      ...file,
      bytes: maskBytes(mask, file.bytes, `returned file ${artifactPath(file.name)}`),
    }));
    const skipped = [
      ...collected.skipped,
      ...all
        .slice(MAX_ARTIFACTS)
        .map((file) => `${artifactPath(file.name)} (over the ${MAX_ARTIFACTS}-file limit)`),
    ];
    const attachments = [];
    for (const artifact of all.slice(0, MAX_ARTIFACTS)) {
      try {
        attachments.push(await board.upload({ data: artifact.bytes, name: artifact.name }));
      } catch (error) {
        log("job.artifact_failed", { task: id, file: artifact.name, error: String(error) });
        skipped.push(`${artifactPath(artifact.name)} (its upload failed)`);
      }
    }
    const text = mask(replyText(outcome, keep !== undefined, skipped), "its report");
    const settled = mask(
      clip(
        outcome.kind === "completed"
          ? outcome.result
          : outcome.kind === "failed"
            ? outcome.reason
            : outcome.question,
        MAX_SETTLE_CHARS,
      ),
      "its report",
    );
    const hidden = [...mask.hidden].sort(([a], [b]) => a.localeCompare(b));
    if (hidden.length)
      log("secrets.hidden", {
        task: id,
        names: hidden.map(([name]) => name),
        sightings: Object.fromEntries(
          hidden.map(([name, seen]) => [
            name,
            { where: [...seen.where], whole: seen.whole, sample: seen.sample },
          ]),
        ),
      });
    const hiddenNote = hidden.length ? `${hiddenNotice(hidden)}\n\n` : "";
    await board.reply(id, {
      text: clip(`${hiddenNote}${text}`, MAX_REPLY_CHARS),
      ...(attachments.length ? { attachments } : {}),
      ...(usage ? { labels: { [USAGE_REPLY_LABEL]: encodeUsageLabel(usage) } } : {}),
    });
    const waits =
      outcome.kind === "blocked" &&
      !outcome.secrets?.length &&
      keep !== undefined &&
      (deps.answerWaitMs ?? 0) > 0;
    const secrets = outcome.kind === "blocked" ? outcome.secrets : undefined;
    await settleLabels(deps, keep, {
      ...resume,
      [REPORT_LABEL]: REPORT_PENDING,
      ...(waits
        ? { [ANSWER_WAIT_LABEL]: new Date(Date.now() + (deps.answerWaitMs ?? 0)).toISOString() }
        : {}),
      ...(secrets?.length ? { [NEEDS_SECRETS_LABEL]: secrets.join(",") } : {}),
    });
    if (outcome.kind === "completed") await claim.complete(settled);
    else if (outcome.kind === "failed") await claim.fail(settled);
    else await claim.block(settled, { kind: secrets?.length ? NEEDS_SECRET_KIND : "needs_input" });
  } catch (error) {
    log("job.settle_failed", { task: id, outcome: outcome.kind, error: String(error) });
  }
}

/**
 * Labels a settling run: first clears RUN_LABELS, and the resume label when nothing is kept, which can't take
 * the job past Board's label limit; then sets what the run leaves. A refused set is logged and the run settles
 * anyway: an unsettled claim's lease runs out, and the agent would take the job's finished run for a failed
 * start and run it again.
 */
async function settleLabels(
  deps: JobDeps,
  keep: string | undefined,
  set: Readonly<Record<string, string>>,
): Promise<void> {
  const { board, claim, log } = deps;
  const id = claim.task.id;
  const unset = [...RUN_LABELS, ...(keep === undefined ? [RESUME_LABEL] : [])].filter(
    (name) => claim.task.labels[name] !== undefined,
  );
  if (unset.length) await board.label(id, { unset });
  try {
    await board.label(id, { set });
  } catch (error) {
    log("job.labels_refused", { task: id, labels: Object.keys(set), error: String(error) });
  }
}

/**
 * The job update's note on the secrets it hid: for each, the whole value or a part of it, where, and the
 * first place it turned up, quoted with every secret hidden, so people can tell what printed it.
 */
export function hiddenNotice(hidden: readonly (readonly [string, Sighting])[]): string {
  const items = hidden.map(
    ([name, seen]) =>
      `${seen.whole ? "the value" : "part of the value"} of ${name} (in ${[...seen.where].join(", ")}), first in \`${seen.sample}\``,
  );
  return `**Secrets hidden:** this job's output held ${items.join("; and ")}. kiln replaced ${hidden.length > 1 ? "them" : "it"} with \`[NAME hidden]\` in everything it keeps or posts.`;
}

function replyText(
  outcome: Exclude<Outcome, { kind: "abandoned" | "paused" }>,
  kept: boolean,
  skipped: readonly string[] = [],
): string {
  const notAttached = skipped.length ? `\n\n**Files not attached:** ${skipped.join(", ")}.` : "";
  switch (outcome.kind) {
    case "completed": {
      const lead = outcome.report.includes(outcome.result) ? "**Done.**" : `**Done.** ${outcome.result}`;
      return clip(`${lead}${notAttached}\n\n${outcome.report}`, MAX_REPLY_CHARS);
    }
    case "failed": {
      const keptNote = kept
        ? `\n\nIts machine is kept with the work for ${keptMachineDays} days: retry_job continues from where it stopped.`
        : "";
      return clip(
        `**Failed:** ${outcome.reason}${keptNote}${notAttached}${outcome.report ? `\n\n\`\`\`\n${outcome.report}\n\`\`\`` : ""}`,
        MAX_REPLY_CHARS,
      );
    }
    case "blocked":
      return clip(
        outcome.secrets?.length
          ? `**Paused for secrets:** ${outcome.question} The job starts again on a new machine, from its brief and this thread, once they're set.`
          : `**Question:** ${outcome.question}`,
        MAX_REPLY_CHARS,
      );
  }
}
