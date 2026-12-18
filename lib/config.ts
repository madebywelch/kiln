/**
 * kiln's own settings, the same for everyone who runs it: the harnesses, the
 * default models, and the limits. Which repos a deployment works on, and their
 * MCP servers, are its own business: they live in kiln.config.yaml (see
 * lib/deployment.ts), never here.
 */

/** claude and pi run on the deployment's inference endpoint; opencode runs AI Gateway models. */
export const HARNESSES = ["claude", "pi", "opencode"] as const;
export type Harness = (typeof HARNESSES)[number];

/**
 * The harnesses that run on the deployment's inference endpoint (INFERENCE_*): Claude Code through its
 * Anthropic API, Pi through its OpenAI Responses API at the same host's /v1.
 */
export const endpointHarnesses: readonly Harness[] = ["claude", "pi"];

/**
 * The Pi release Pi jobs run, from PI_PREFIX under the home directory (lib/machines.ts, startScript): the
 * machine image's own when it carries this release, else installed there (164 MB with its provider SDKs).
 */
export const PI_PACKAGE = "@earendil-works/pi-coding-agent";
export const PI_VERSION = "1.9.1";
export const PI_PREFIX = ".kiln/pi";

/** The Claude Code release Claude jobs run, installed when a job's machine starts (lib/machines.ts, startScript). */
export const CLAUDE_CODE_VERSION = "2.1.346";

/** The uv release on every job's machine, for the MCP servers a deployment runs from it. */
export const UV_VERSION = "0.13.13";

/**
 * The union of effort levels the harnesses accept. OpenCode has no `max`; its adapter sends `xhigh` instead
 * (see worker/harness.ts). Pi takes them all and lowers one the model lacks to the nearest it has.
 */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** change: commit and open a draft PR. investigate: report findings, change nothing. */
export const KINDS = ["change", "investigate"] as const;
export type JobKind = (typeof KINDS)[number];

export interface Selection {
  readonly harness: Harness;
  /**
   * The harness's model name. Claude takes Claude Code's names or aliases (opus), Pi an OpenAI model (gpt-6.2-sol);
   * OpenCode takes an AI Gateway model ID (openai/gpt-6-luna-fast). Undefined: the CLI's default.
   */
  readonly model: string | undefined;
  readonly effort: Effort;
}

/**
 * The harnesses workers may run: Claude Code and Pi, both on the deployment's inference endpoint
 * (INFERENCE_*). opencode runs AI Gateway models on WORKER_AI_GATEWAY_API_KEY, so it is off; add it
 * here to allow that.
 */
export const enabledHarnesses: readonly Harness[] = ["claude", "pi"];

/** The default when neither the request nor the repo says otherwise: a fast model researches, a heavy one implements. */
export const defaultSelection: Readonly<Record<JobKind, Selection>> = {
  change: { harness: "claude", model: "opus", effort: "high" },
  investigate: { harness: "claude", model: "sonnet", effort: "high" },
};

/** The model a harness runs when only the harness is named. Undefined: the CLI's configured default. */
export const defaultModels: Readonly<Record<Harness, string | undefined>> = {
  claude: "opus",
  pi: "gpt-6.2-sol",
  opencode: "openai/gpt-6-luna-fast",
};

/**
 * A harness's own effort by kind of job, for when it isn't the global default's harness and neither the
 * request nor the repo names an effort: GPT models on Pi implement at high and research at medium.
 */
export const harnessEfforts: Readonly<Partial<Record<Harness, Readonly<Record<JobKind, Effort>>>>> = {
  pi: { change: "high", investigate: "medium" },
};

/** How long Claude Code's prompt cache keeps a conversation's prefix after its last use. */
export const PROMPT_CACHE_TTLS = ["5m", "1h"] as const;
export type PromptCacheTtl = (typeof PROMPT_CACHE_TTLS)[number];

/**
 * Claude jobs' prompt cache TTL when kiln.config.yaml's `promptCacheTtl` doesn't say. A job's model calls come
 * seconds apart: across 3,500 calls in 74 runs, Claude and Codex alike, none came more than 5 minutes after the
 * one before (p99 145 seconds for Claude), so 5 minutes keeps the cache warm for a whole run. An hour doubles
 * the price of each cache write instead of adding a quarter, and paid for those runs it would have cost 11%
 * more; it pays off only when calls are routinely more than 5 minutes apart, or a session resumes within the
 * hour.
 */
export const defaultPromptCacheTtl: PromptCacheTtl = "5m";

/**
 * Upper safety ceiling on concurrent job microVMs across every harness. Ring0's own cluster/plan
 * capacity and each swarm's USD budget cap govern real parallelism, so this stays high enough that
 * normal swarms launch every unit in parallel instead of throttling artificially.
 */
export const maxRunningJobs = 50;

/** Days a failed job's hibernated machine is kept, with its work, for retry_job to continue from. */
export const keptMachineDays = 3;

/**
 * Days the agent's ring0.run microVM for a session is kept hibernated after last use: a thread quiet
 * for longer starts its next turn in a fresh microVM, with the drive as it was. See lib/sandboxes.ts.
 */
export const sandboxSnapshotDays = 3;

/**
 * The sizes a job's machine comes in, by kiln's own names, and the ring0 microVM size behind each. kiln names
 * them because ring0 calls its 4 vCPU size `default`, which is not what a job gets by default here.
 */
export const MACHINE_SIZES = ["small", "medium"] as const;
export type MachineSize = (typeof MACHINE_SIZES)[number];
export const machineSizes: Readonly<
  Record<
    MachineSize,
    { readonly ring0: "small" | "default"; readonly vcpus: number; readonly memoryGiB: number }
  >
> = {
  small: { ring0: "small", vcpus: 2, memoryGiB: 4 },
  medium: { ring0: "default", vcpus: 4, memoryGiB: 8 },
};

/**
 * The size a job's machine gets when neither the request nor the project's defaults name one. A job whose
 * build or tests need more memory, such as a dev build of a large Next.js app, runs on medium.
 */
export const defaultMachine: MachineSize = "small";

/** `small (2 vCPU, 4 GiB)`: a size as tool descriptions and docs name it. */
export const describeMachine = (size: MachineSize): string =>
  `${size} (${machineSizes[size].vcpus} vCPU, ${machineSizes[size].memoryGiB} GiB)`;

/**
 * The agent's GitHub token: KILN_GH_TOKEN, or the workers' WORKER_GH_TOKEN when that is unset.
 * ring0's Safe YOLO egress proxy adds it to `gh` and `git`, and the agent's own function uses it
 * to copy secrets into GitHub.
 */
export const agentGitHubToken = (env: NodeJS.ProcessEnv = process.env): string | undefined =>
  env.KILN_GH_TOKEN || env.WORKER_GH_TOKEN || undefined;

/** What GitHub says about a job's pull request that can reach the agent, as a turn in the job's thread. */
export const PULL_REQUEST_EVENTS = [
  "ci_failed",
  "ci_passed",
  "conflict",
  "review",
  "merged",
  "closed",
] as const;
export type PullRequestEvent = (typeof PULL_REQUEST_EVENTS)[number];

/**
 * The events that do: those that may need someone to act. Each costs an agent turn, so passing CI and merges
 * stay quiet; a person who wants to hear of one asks the agent for a check-back. A stacked pull request moved
 * after the one it targeted merged is always told: kiln changed it.
 */
export const pullRequestEvents: readonly PullRequestEvent[] = ["ci_failed", "conflict", "review", "closed"];

/** How to fix a workers' board token the board refuses: in the worker's log, the agent's, and the notices. */
export const BOARD_TOKEN_FIX =
  "set WORKER_BOARD_TOKEN on the agent's Vercel project to a Vercel token scoped to the team with All Projects (a token scoped to one project cannot reach the board), then pnpm run deploy";

/**
 * Minutes a worker that asked a question keeps its machine running and its slot, waiting for the answer,
 * before its job pauses with its work kept. An answer in time continues the job at once, in the same
 * session; a later one wakes the hibernated machine when a slot is free.
 */
export const answerWaitMinutes = 5;
