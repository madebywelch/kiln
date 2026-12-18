/**
 * A kiln worker: runs one job on its own ring0 microVM. The agent launches the
 * machine with the job's ID and this worker's settings; the worker claims that
 * job, runs the coding CLI on it, settles it, and exits. The agent then deletes
 * the machine, or hibernates it when the job paused or failed with work worth
 * keeping, and wakes it, starting a worker again, when the job is ready.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Board, BoardError, board, type ClaimedTask } from "@vercel/board";
import { z } from "zod";
import {
  answerWaitMinutes,
  BOARD_TOKEN_FIX,
  defaultPromptCacheTtl,
  endpointHarnesses,
  HARNESSES,
  PROMPT_CACHE_TTLS,
} from "../lib/config.ts";
import { CustomModelSchema, McpServerSchema, secretsNamedBy } from "../lib/deployment.ts";
import { ANSWER_WAIT_LABEL } from "../lib/jobs.ts";
import { CLAIMED_PID_PATH, WORKER_SETTINGS_PATH } from "../lib/machines.ts";
import { JOB_SECRETS } from "../lib/secrets.ts";
import { type Exec, exec, run } from "./exec.ts";
import { PI_DIR } from "./harness.ts";
import {
  CLAIM_LOST,
  harnessEnv,
  type Logger,
  type OpenPullRequest,
  type Outcome,
  type PullRequestState,
  runJob,
  SHUTDOWN,
} from "./job.ts";
import { MASKED_NAMES_PATH, type Mask, noMask, rememberedNames, secretMask } from "./mask.ts";
import { installSkills, skillTargets } from "./skills.ts";

const Config = z
  .object({
    BOARD_PROFILE: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/, "a letter, then up to 31 letters, digits, or hyphens"),
    WORKER_HARNESS: z.enum(HARNESSES),
    /** git and gh authenticate with it: a fine-grained token with contents and pull requests read/write on the repos. */
    GH_TOKEN: z.string().min(1, "set GH_TOKEN so the worker can clone, push, and open pull requests"),
    /** Optional read-only GitHub token for the coding CLI itself (CI logs, issues). It never gets GH_TOKEN. */
    HARNESS_GH_TOKEN: z.string().optional(),
    /** The one job this worker runs. */
    KILN_JOB_ID: z.string().min(1, "set KILN_JOB_ID to the job this worker runs"),
    /** The job's repo or project, as JSON from the agent: its key, and each repo's key, GitHub name, and base branch. */
    KILN_REPO: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (!value) return undefined;
        let json: unknown;
        try {
          json = JSON.parse(value);
        } catch {
          json = undefined;
        }
        const repo = z.object({ key: z.string(), github: z.string(), baseBranch: z.string().optional() });
        const parsed = z.object({ key: z.string(), repos: z.array(repo).min(1) }).safeParse(json);
        if (parsed.success) return parsed.data;
        ctx.addIssue({ code: "custom", message: "not {key, repos: [{key, github, baseBranch}]}" });
        return z.NEVER;
      }),
    /** The deployment's inference endpoint, which Claude and Pi jobs run on. */
    INFERENCE_BASE_URL: z.string().optional(),
    INFERENCE_API_KEY: z.string().optional(),
    /** The repo's MCP servers, as JSON from the agent. */
    KILN_MCP_SERVERS: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (!value) return {};
        let json: unknown;
        try {
          json = JSON.parse(value);
        } catch {
          json = undefined;
        }
        const parsed = z.record(z.string(), McpServerSchema).safeParse(json);
        if (parsed.success) return parsed.data;
        ctx.addIssue({ code: "custom", message: "not a map of MCP servers" });
        return z.NEVER;
      }),
    /** The job's secret group and each secret's name and description, as JSON from the agent. Never values. */
    KILN_SECRETS: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (!value) return { group: "none" as const, secrets: {} };
        let json: unknown;
        try {
          json = JSON.parse(value);
        } catch {
          json = undefined;
        }
        const parsed = z
          .object({ group: z.enum(JOB_SECRETS), secrets: z.record(z.string(), z.string()) })
          .safeParse(json);
        if (parsed.success) return parsed.data;
        ctx.addIssue({ code: "custom", message: "not {group, secrets: {NAME: description}}" });
        return z.NEVER;
      }),
    WORK_DIR: z.string().default("/work"),
    JOB_TIMEOUT_MINUTES: z.coerce.number().int().positive().default(180),
    /** Commit identity. Not GIT_AUTHOR_*: git reads those itself, and an empty one breaks every commit. */
    KILN_GIT_NAME: z.string().optional(),
    KILN_GIT_EMAIL: z.string().optional(),
    /** OpenCode's AI Gateway key, from the Vercel dashboard (AI Gateway, API keys). */
    AI_GATEWAY_API_KEY: z.string().optional(),
    /** Where each run's trajectory is uploaded: a presigned URL for one Blob path (lib/trajectories.ts). */
    KILN_TRAJECTORY_URL: z.url().optional(),
    /** Claude Code's prompt cache TTL, from kiln.config.yaml's `promptCacheTtl`. */
    KILN_PROMPT_CACHE_TTL: z.enum(PROMPT_CACHE_TTLS).default(defaultPromptCacheTtl),
    /** The job's rules from the agent's drive (lib/job-rules.ts), for a fresh run's prompt. */
    KILN_JOB_RULES: z.string().optional(),
    /** Optional deployment custom model catalog, as JSON from the agent. */
    KILN_MODELS: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (!value) return undefined;
        let json: unknown;
        try {
          json = JSON.parse(value);
        } catch {
          json = undefined;
        }
        const parsed = z.record(z.string(), CustomModelSchema).safeParse(json);
        if (parsed.success) return parsed.data;
        ctx.addIssue({ code: "custom", message: "not a map of custom models" });
        return z.NEVER;
      }),
  })
  .refine(
    (config) =>
      !endpointHarnesses.includes(config.WORKER_HARNESS) ||
      (config.INFERENCE_BASE_URL && config.INFERENCE_API_KEY),
    {
      path: ["INFERENCE_BASE_URL"],
      message:
        "this worker needs INFERENCE_BASE_URL and INFERENCE_API_KEY: the deployment's inference endpoint",
    },
  )
  .refine((config) => config.WORKER_HARNESS !== "opencode" || config.AI_GATEWAY_API_KEY, {
    path: ["AI_GATEWAY_API_KEY"],
    message: "an opencode worker needs AI_GATEWAY_API_KEY: create one under AI Gateway, API keys, in Vercel",
  });
type Config = z.infer<typeof Config>;

const LEASE_SECONDS = 300;

/** What to do when the board refuses the worker's token, in its log, where the agent and operator read it. */
export const CLAIM_REFUSED_FIX = `the board refused this worker's token: ${BOARD_TOKEN_FIX}`;

/** Hides the job's secrets in the worker's own log too, once the settings name them. */
let logMask: Mask = noMask;
const log: Logger = (event, fields = {}) => {
  process.stdout.write(`${logMask(JSON.stringify({ at: new Date().toISOString(), event, ...fields }))}\n`);
};

export function ghPullRequest(execFn: Exec): OpenPullRequest {
  return async ({ cwd, github, base, head, title, body }) => {
    /*
     * Only an open pull request is this job's: a closed or merged one on a branch of the same name is
     * earlier work, whose branch was deleted and whose name the job then took.
     */
    const existing = await execFn(
      "gh",
      [
        "pr",
        "list",
        "--repo",
        github,
        "--head",
        head,
        "--state",
        "open",
        "--json",
        "url",
        "--jq",
        ".[0].url // empty",
      ],
      { cwd },
    );
    if (existing.code === 0 && existing.stdout.trim()) return existing.stdout.trim();
    const created = await run(
      execFn,
      "gh",
      [
        "pr",
        "create",
        "--draft",
        "--repo",
        github,
        "--base",
        base,
        "--head",
        head,
        "--title",
        title,
        "--body-file",
        "-",
      ],
      { cwd, input: body },
    );
    return created.split("\n").at(-1) ?? created;
  };
}

/** Reads a pull request's state and base branch with gh: what a stacked job asks of the one it stacks on. */
export function ghPullRequestState(execFn: Exec): PullRequestState {
  const states = { OPEN: "open", MERGED: "merged", CLOSED: "closed" } as const;
  return async (github, number) => {
    const out = await run(execFn, "gh", [
      "pr",
      "view",
      String(number),
      "--repo",
      github,
      "--json",
      "state,baseRefName",
    ]);
    const { state, baseRefName } = JSON.parse(out) as { state?: unknown; baseRefName?: unknown };
    const known = typeof state === "string" ? states[state as keyof typeof states] : undefined;
    if (!known || typeof baseRefName !== "string" || !baseRefName)
      throw new Error(`gh pr view ${number} --repo ${github} answered ${out.slice(0, 200)}`);
    return { state: known, base: baseRefName };
  };
}

/** Renews the claim at a third of its lease; aborts the job if the board says the claim is over. */
function keepAlive(claim: ClaimedTask, job: AbortController): () => void {
  const timer = setInterval(
    () => {
      claim.renew(LEASE_SECONDS).catch((error: unknown) => {
        if (error instanceof BoardError && error.code === "claim_lost") job.abort(CLAIM_LOST);
        else log("claim.renew_failed", { task: claim.task.id, error: String(error) });
      });
    },
    (LEASE_SECONDS * 1000) / 3,
  );
  return () => clearInterval(timer);
}

/** Claims the worker's job and runs it. Returns once the job is settled, handed back, or someone else's. */
async function work(config: Config, team: Board, shutdown: AbortSignal, guidance: string): Promise<void> {
  log("worker.ready", {
    profile: config.BOARD_PROFILE,
    harness: config.WORKER_HARNESS,
    task: config.KILN_JOB_ID,
  });
  let claim: ClaimedTask;
  try {
    claim = await team.tasks.claim(config.KILN_JOB_ID, { lease: LEASE_SECONDS });
  } catch (error) {
    if (error instanceof BoardError && (error.status === 401 || error.status === 403)) {
      log("job.claim_refused", {
        task: config.KILN_JOB_ID,
        code: error.code,
        error: error.message,
        fix: CLAIM_REFUSED_FIX,
      });
      process.exitCode = 1;
      return;
    }
    if (error instanceof BoardError) {
      log("job.unavailable", { task: config.KILN_JOB_ID, code: error.code, error: error.message });
      return;
    }
    throw error;
  }

  /*
   * The agent writes settings only while the job is unclaimed: a copy that raced the first read is gone
   * before the coding CLI runs.
   */
  rmSync(join(homedir(), WORKER_SETTINGS_PATH), { force: true });
  const pidPath = join(homedir(), CLAIMED_PID_PATH);
  try {
    mkdirSync(dirname(pidPath), { recursive: true });
    writeFileSync(pidPath, `${process.pid}\n`);
  } catch {}
  log("job.claimed", { task: claim.task.id });
  const owner = await tokenOwner();
  try {
    for (;;) {
      const outcome = await runClaimed(config, team, claim, shutdown, guidance, owner);
      if (outcome.kind !== "blocked" || shutdown.aborted) return;
      const answered = await awaitAnswer(team, claim.task.id, shutdown);
      if (!answered) return;
      claim = answered;
    }
  } finally {
    rmSync(pidPath, { force: true });
  }
}

/** How a worker waits for an answer: overridable in tests. */
export interface AnswerWait {
  readonly pollMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * After the job asked a question, keeps this machine waiting for the answer until its `answer-wait`
 * label runs out, and claims the job again once answer_job returns it to the queue, so it continues
 * here in the same session instead of pausing and queueing behind other jobs for a slot. Returns the
 * new claim, or undefined when the answer didn't come in time, the job was canceled, or the agent took
 * the job back. Removes the label when it stops waiting, so the agent stops the machine as it would.
 */
export async function awaitAnswer(
  team: Board,
  id: string,
  signal: AbortSignal,
  wait: AnswerWait = {},
): Promise<ClaimedTask | undefined> {
  const now = wait.now ?? Date.now;
  const sleep = wait.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const read = async () => (await team.thread(id, { limit: 1 })).message;
  const claimAgain = async (): Promise<ClaimedTask | undefined> => {
    try {
      const claim = await team.tasks.claim(id, { lease: LEASE_SECONDS });
      await team.label(id, { unset: [ANSWER_WAIT_LABEL] });
      log("job.answered_in_time", { task: id });
      return claim;
    } catch (error) {
      if (!(error instanceof BoardError)) throw error;
      log("job.answer_wait_over", { task: id, why: error.message });
      return undefined;
    }
  };
  let message = await read();
  const until = Date.parse(message.labels[ANSWER_WAIT_LABEL] ?? "");
  if (Number.isNaN(until)) return undefined;
  log("job.awaiting_answer", { task: id, until: new Date(until).toISOString() });
  while (!signal.aborted && message.task?.state === "blocked" && now() < until) {
    await sleep(wait.pollMs ?? 5_000);
    message = await read();
  }
  if (!signal.aborted && message.task?.state === "ready") return claimAgain();
  await team.label(id, { unset: [ANSWER_WAIT_LABEL] });
  if (!signal.aborted && (await read()).task?.state === "ready") return claimAgain();
  log("job.answer_wait_over", { task: id, state: message.task?.state ?? "unknown" });
  return undefined;
}

/** Runs one claim of the job until it settles, is handed back, or is lost. */
async function runClaimed(
  config: Config,
  team: Board,
  claim: ClaimedTask,
  shutdown: AbortSignal,
  guidance: string,
  owner: TokenOwner | undefined,
): Promise<Outcome> {
  const job = new AbortController();
  const onShutdown = () => job.abort(SHUTDOWN);
  shutdown.addEventListener("abort", onShutdown, { once: true });
  const stop = keepAlive(claim, job);
  try {
    return await runJob({
      board: team,
      claim,
      profile: config.BOARD_PROFILE,
      workDir: config.WORK_DIR,
      exec,
      cloneUrl: (github) => `https://github.com/${github}.git`,
      openPullRequest: ghPullRequest(exec),
      pullRequestState: ghPullRequestState(exec),
      timeoutMs: config.JOB_TIMEOUT_MINUTES * 60_000,
      harnessEnv: harnessEnv(process.env, config.HARNESS_GH_TOKEN),
      guidance,
      signal: job.signal,
      log,
      ...(config.INFERENCE_BASE_URL && config.INFERENCE_API_KEY
        ? { inference: { baseURL: config.INFERENCE_BASE_URL, apiKey: config.INFERENCE_API_KEY } }
        : {}),
      mcpServers: config.KILN_MCP_SERVERS,
      ...(config.KILN_REPO
        ? { registry: { [config.KILN_REPO.key]: { repos: config.KILN_REPO.repos } } }
        : {}),
      gitIdentity: commitIdentity(config, owner),
      mask: logMask,
      secrets: config.KILN_SECRETS,
      sessionLogs: [
        ...[".claude/projects", ".local/share/opencode"].map((dir) => join(homedir(), dir)),
        join(config.WORK_DIR, PI_DIR, "sessions"),
      ],
      ...(owner ? { branchOwner: owner.login } : {}),
      ...(config.KILN_TRAJECTORY_URL ? { trajectoryUrl: config.KILN_TRAJECTORY_URL } : {}),
      answerWaitMs: answerWaitMinutes * 60_000,
      promptCacheTtl: config.KILN_PROMPT_CACHE_TTL,
      ...(config.KILN_JOB_RULES ? { rules: config.KILN_JOB_RULES } : {}),
      ...(config.KILN_MODELS ? { customModels: config.KILN_MODELS } : {}),
    });
  } finally {
    stop();
    shutdown.removeEventListener("abort", onShutdown);
  }
}

/**
 * Moves the settings file the agent wrote into the environment, overriding what is there, and deletes
 * it, so the coding CLI doesn't find the worker's credentials lying in the home directory.
 */
export function loadSettingsFile(path: string, env: NodeJS.ProcessEnv): boolean {
  if (!existsSync(path)) return false;
  const settings = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  for (const [key, value] of Object.entries(settings)) if (typeof value === "string") env[key] = value;
  rmSync(path);
  return true;
}

/** Reads the worker's settings. An empty value means unset, as an env file writes an unset optional one. */
export function parseConfig(env: NodeJS.ProcessEnv) {
  return Config.safeParse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
}

interface TokenOwner {
  readonly login: string;
  readonly id: number;
}

/** The GitHub account behind GH_TOKEN, which pushes the job's branches. Undefined when GitHub can't say. */
async function tokenOwner(): Promise<TokenOwner | undefined> {
  try {
    const user = JSON.parse(
      await run(exec, "gh", ["api", "user", "--jq", "{login, id}"]),
    ) as Partial<TokenOwner>;
    if (user.login && user.id) return { login: user.login, id: user.id };
    log("github.owner_unknown", { error: "gh api user returned no login" });
  } catch (error) {
    log("github.owner_unknown", { error: String(error) });
  }
  return undefined;
}

/**
 * Who the job's commits are by: KILN_GIT_NAME and KILN_GIT_EMAIL when both are set, else the owner
 * of GH_TOKEN (their login, and GitHub's noreply address that links to their account), since that
 * token pushes the commits. Undefined only when GitHub can't say, and the job falls back to the agent.
 */
export function commitIdentity(
  config: { readonly KILN_GIT_NAME?: string | undefined; readonly KILN_GIT_EMAIL?: string | undefined },
  owner: TokenOwner | undefined,
): { name: string; email: string } | undefined {
  if (config.KILN_GIT_NAME && config.KILN_GIT_EMAIL) {
    log("git.identity", { source: "settings" });
    return { name: config.KILN_GIT_NAME, email: config.KILN_GIT_EMAIL };
  }
  if (!owner) return undefined;
  log("git.identity", { source: "token owner", login: owner.login });
  return { name: owner.login, email: `${owner.id}+${owner.login}@users.noreply.github.com` };
}

async function main(): Promise<void> {
  if (loadSettingsFile(join(homedir(), WORKER_SETTINGS_PATH), process.env)) log("settings.loaded");
  const parsed = parseConfig(process.env);
  if (!parsed.success) {
    for (const issue of parsed.error.issues)
      log("config.invalid", { field: issue.path.join("."), error: issue.message });
    process.exit(2);
  }
  const config = parsed.data;
  const masked = rememberedNames(join(homedir(), MASKED_NAMES_PATH), [
    ...Object.keys(config.KILN_SECRETS.secrets),
    ...secretsNamedBy(config.KILN_MCP_SERVERS),
  ]);
  logMask = secretMask(process.env, masked);
  log("secrets.masking", { group: config.KILN_SECRETS.group, names: masked });
  await run(exec, "gh", ["auth", "setup-git"]);
  const skills = await installSkills(
    fileURLToPath(new URL("../skills/workers", import.meta.url)),
    skillTargets(homedir()),
  );
  log("skills.installed", {
    installed: skills.installed.length,
    removed: skills.removed.length,
    kept: skills.kept.length,
  });
  const guidance = (await readFile(new URL("./instructions.md", import.meta.url), "utf8"))
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  const team = board().as(config.BOARD_PROFILE);

  const shutdown = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      log("worker.stopping", { signal });
      shutdown.abort();
    });
  }
  await work(config, team, shutdown.signal, guidance);
  log("worker.done", { task: config.KILN_JOB_ID });
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    log("worker.crashed", { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    process.exit(1);
  });
}
