/**
 * One boat machine per job. The agent launches a machine when it starts a job
 * and, every minute, reconciles: a machine for each ready job, within each
 * harness's limit, and no running machine for a job that isn't running. A job
 * that pauses (for an answer, for secrets, for inference) or fails after real
 * work keeps its work on its machine: the agent stops the machine, which saves
 * its disk and costs nothing, and resumes it when the job is ready again. Every
 * other machine is deleted once its job settles.
 */

import { type Board, BoardError, board, type MessageView } from "@vercel/board";
import { type Boat, BoatError, type Machine, STOPPED, variableNames } from "./boat.ts";
import {
  BOARD_TOKEN_FIX,
  defaultPromptCacheTtl,
  enabledHarnesses,
  endpointHarnesses,
  type Harness,
  keptMachineDays,
  machineType,
  maxRunningJobs,
  PI_PACKAGE,
  PI_PREFIX,
  PI_VERSION,
} from "./config.ts";
import {
  DEFAULT_AGENT_NAME,
  type Deployment,
  everyJobServers,
  type McpServer,
  parseDeployment,
  projectsOf,
  secretsNamedBy,
  serversFor,
  workerServer,
} from "./deployment.ts";
import { type Inference, inferenceFrom, type ProbeResult, probeInference } from "./inference.ts";
import { JOB_RULES_SETTING } from "./job-rules.ts";
import {
  ANSWER_WAIT_LABEL,
  type Asker,
  decodeJob,
  FAILED_STARTS_LABEL,
  INFERENCE_KIND,
  JOBS_CHANNEL,
  type JobSpec,
  jobRef,
  KEPT_UNTIL_LABEL,
  NOTICE_LABEL,
  PRIORITY_HIGH,
  PRIORITY_LABEL,
  REPORT_LABEL,
  REPORT_PENDING,
  RESUME_LABEL,
  RESUMED_AT_LABEL,
  RUN_LABELS,
  WAIT_MODEL_LABEL,
  WAIT_SINCE_LABEL,
  WAIT_UNTIL_LABEL,
} from "./jobs.ts";
import type { SecretLabels } from "./secret-labels.ts";
import { type JobSecrets, jobEnvironment, jobEnvironmentName } from "./secrets.ts";
import { MAX_PRESIGN_MS, TRAJECTORY_URL_SETTING, trajectoryPath } from "./trajectories.ts";

/** Machine labels: every kiln job machine has kiln=worker, its job's ID, and its harness. */
export const MACHINE_LABEL = { kiln: "worker" } as const;
/** Machine label for one launched without snapshots, because the boat account has them off: a stop erases it. */
export const SNAPSHOTS_OFF_LABEL = { snapshots: "off" } as const;
/** Board label counting the machines launched for a job; part of each launch's idempotency key. */
export const LAUNCHES_LABEL = "launches";
export interface FailedStarts {
  readonly count: number;
  readonly error?: string;
}

export function failedStartsOf(labels: Readonly<Record<string, string>>): FailedStarts {
  const match = /^(\d+)(?:: (.*))?$/s.exec(labels[FAILED_STARTS_LABEL] ?? "");
  if (!match) return { count: 0 };
  return { count: Number(match[1]), ...(match[2] ? { error: match[2] } : {}) };
}

export function encodeFailedStarts({ count, error }: FailedStarts): string {
  return error ? `${count}: ${error}` : String(count);
}
/** Board label on a ready job held because the board refuses the workers' token: the notice that told its asker, or "held". */
export const TOKEN_HELD_LABEL = "token-held";
const TOKEN_HELD = "held";
const TOKEN_REFUSED_WHY = "the board refuses the workers' token, so its worker can't claim the job";
/** The most a failed start's error takes of its label: Board's 256 bytes, less the count before it. */
const START_ERROR_BYTES = 240;
export const MAX_FAILED_STARTS = 3;
/** A machine whose job is still unclaimed after this long never got its worker running. */
export const STARTUP_GRACE_MS = 10 * 60_000;
/** A job that has waited this long for inference fails, keeping its machine for retry_job. */
export const MAX_INFERENCE_WAIT_MS = 24 * 60 * 60_000;
/** How long to wait before checking the endpoint again when it doesn't say when its limit resets. */
export const INFERENCE_RECHECK_MS = 15 * 60_000;

/** Credentials billed per token: each harness's machine gets its own and no other. */
const KEY_CREDENTIAL: Readonly<Partial<Record<Harness, string>>> = { opencode: "AI_GATEWAY_API_KEY" };
const KEY_CREDENTIALS = new Set(Object.values(KEY_CREDENTIAL));
const REQUIRED = ["BOARD_TOKEN", "VERCEL_ORG_ID", "GH_TOKEN"] as const;
const ENV_PREFIX = "WORKER_";
const AGENT_BROWSER_VERSION = "0.43.0";
const PNPM = "pnpm@12.11.2";
/** Where the worker finds its settings; it deletes the file once read. */
export const WORKER_SETTINGS_PATH = ".kiln/worker.json";
export const WORKER_LOG_PATH = ".kiln/worker.log";

export interface LaunchConfig {
  /** A tarball of the kiln commit the agent was deployed from, which the machine runs. */
  readonly code: string;
  /** The worker's credentials and settings, by the names the worker reads. */
  readonly settings: Readonly<Record<string, string>>;
  /** The harnesses workers may run (enabledHarnesses in lib/config.ts). */
  readonly enabled: readonly Harness[];
  /** This deployment's repos and their MCP servers, from KILN_CONFIG. */
  readonly deployment: Deployment;
  /**
   * The set values of the MCP_ variables that the servers every job gets name, from the agent's
   * environment. Only these leave it: an MCP_ variable for the agent's own servers stays.
   */
  readonly everyJobSecrets: Readonly<Record<string, string>>;
  /** The deployment's inference endpoint, which Claude and Pi jobs run on. */
  readonly inference?: Inference | undefined;
  /** Minutes a job may run; the machine's own deadline is this plus a margin. */
  readonly jobTimeoutMinutes: number;
}

/**
 * The kiln code job machines run: the commit this deployment was built from, when Vercel says which
 * (VERCEL_GIT_*: a Git-connected project, whether it deployed from a push or `pnpm run deploy`), else
 * KILN_WORKER_CODE, which `pnpm run deploy` writes. So agent and workers always run the same commit.
 */
export function workerCode(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const { VERCEL_GIT_PROVIDER, VERCEL_GIT_REPO_OWNER, VERCEL_GIT_REPO_SLUG, VERCEL_GIT_COMMIT_SHA } = env;
  if (
    VERCEL_GIT_PROVIDER === "github" &&
    VERCEL_GIT_REPO_OWNER &&
    VERCEL_GIT_REPO_SLUG &&
    VERCEL_GIT_COMMIT_SHA
  ) {
    return `https://codeload.github.com/${VERCEL_GIT_REPO_OWNER}/${VERCEL_GIT_REPO_SLUG}/tar.gz/${VERCEL_GIT_COMMIT_SHA}`;
  }
  return env.KILN_WORKER_CODE || undefined;
}

/**
 * Reads the launch configuration from the agent's environment: the worker code (see workerCode),
 * every `WORKER_<NAME>` variable, passed to workers as `<NAME>`, and the inference endpoint
 * (INFERENCE_BASE_URL and INFERENCE_API_KEY), which goes only to Claude and Pi jobs.
 */
export function launchConfig(env: Readonly<Record<string, string | undefined>>): LaunchConfig | string {
  const settings: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(ENV_PREFIX) && value) settings[key.slice(ENV_PREFIX.length)] = value;
  }
  const code = workerCode(env);
  const missing = [
    ...(code ? [] : ["KILN_WORKER_CODE (deploy with pnpm run deploy)"]),
    ...REQUIRED.filter((name) => !settings[name]).map((name) => `${ENV_PREFIX}${name}`),
  ];
  if (missing.length > 0) return `set ${missing.join(", ")} on the agent's Vercel project`;
  const deployment = parseDeployment(env.KILN_CONFIG);
  if (typeof deployment === "string") return deployment;
  const inference = inferenceFrom(env);
  if (typeof inference === "string") return `${inference} on the agent's Vercel project`;
  const everyJobSecrets = Object.fromEntries(
    secretsNamedBy(everyJobServers(deployment)).flatMap((name) => {
      const value = env[name];
      return value ? [[name, value]] : [];
    }),
  );
  return {
    inference,
    enabled: enabledHarnesses,
    deployment,
    everyJobSecrets,
    code: code as string,
    settings,
    jobTimeoutMinutes: Number(settings.JOB_TIMEOUT_MINUTES) || 180,
  };
}

/** Why a harness can't run jobs at all, or null when it can. */
export function harnessIssue(harness: Harness, config: LaunchConfig): string | null {
  if (!config.enabled.includes(harness)) {
    return `${harness} is off: workers run ${config.enabled.join(", ")} only (enabledHarnesses in lib/config.ts)`;
  }
  if (endpointHarnesses.includes(harness)) {
    if (!config.inference) {
      return `${harness} jobs need INFERENCE_BASE_URL and INFERENCE_API_KEY on the agent's Vercel project`;
    }
    return null;
  }
  const credential = KEY_CREDENTIAL[harness];
  if (!credential) return `kiln can't run ${harness} jobs on per-job machines yet`;
  if (!config.settings[credential])
    return `${harness} jobs need ${ENV_PREFIX}${credential} on the agent's Vercel project`;
  return null;
}

/**
 * A job's secrets as its worker learns them: the group, and each secret's name with what it is. Names
 * only: the worker hides their values in everything the job posts and keeps, and tells the CLI what it has.
 */
export interface JobSecretsSettings {
  readonly group: JobSecrets;
  readonly secrets: Readonly<Record<string, string>>;
}

/** The MCP servers a job can sign in to: those whose every ${NAME} is among its secrets. */
export function serversWithSecrets(
  servers: Readonly<Record<string, McpServer>>,
  names: readonly string[],
): Record<string, McpServer> {
  return Object.fromEntries(
    Object.entries(servers).filter(([key, server]) =>
      secretsNamedBy({ [key]: server }).every((name) => names.includes(name)),
    ),
  );
}

/** What the worker learns about a job's secrets, from its environment and the labels kiln keeps. */
async function jobSecrets(deps: MachineDeps, spec: JobSpec): Promise<JobSecretsSettings> {
  const group = spec.secrets ?? "none";
  const environment = await jobEnvironment(deps.boat, spec.repo, group, deps.log);
  let labels: SecretLabels = {};
  try {
    labels = (await deps.secretLabels?.()) ?? {};
  } catch (error) {
    deps.log("machines.secret_labels_unreadable", { error: String(error) });
  }
  const about = labels[environment.name] ?? {};
  const secrets = Object.fromEntries(
    variableNames(environment.envContents).map((name) => [name, about[name]?.description ?? ""]),
  );
  return { group, secrets };
}

/** The servers every job gets whose secrets aren't all set on the agent's Vercel project, with the unset names. */
export function unsetEveryJobSecrets(config: LaunchConfig): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(everyJobServers(config.deployment)).flatMap(([key, server]) => {
      const unset = secretsNamedBy({ [key]: server }).filter((name) => !config.everyJobSecrets[name]);
      return unset.length > 0 ? [[key, unset]] : [];
    }),
  );
}

/**
 * The worker's settings for one job: the shared ones, its harness's credential, and the job. A job on a
 * harness that runs on the inference endpoint (endpointHarnesses) gets the endpoint. Every job gets the
 * servers marked `jobs: { everywhere: true }` whose secrets are set, and those secrets' values.
 */
export function workerSettings(
  jobId: string,
  harness: Harness,
  config: LaunchConfig,
  repo?: string,
  secrets: JobSecretsSettings = { group: "none", secrets: {} },
): Record<string, string> {
  const servers = repo
    ? serversWithSecrets(
        Object.fromEntries(
          Object.entries(serversFor(config.deployment, repo)).map(([key, server]) => [
            key,
            workerServer(server),
          ]),
        ),
        Object.keys(secrets.secrets),
      )
    : {};
  const everyJob = serversWithSecrets(
    Object.fromEntries(
      Object.entries(everyJobServers(config.deployment)).map(([key, server]) => [key, workerServer(server)]),
    ),
    Object.keys(config.everyJobSecrets),
  );
  Object.assign(servers, everyJob);
  const everyJobValues = Object.fromEntries(
    secretsNamedBy(everyJob).map((name) => [name, config.everyJobSecrets[name] ?? ""]),
  );
  const project = repo ? projectsOf(config.deployment)[repo] : undefined;
  const own = KEY_CREDENTIAL[harness];
  const shared = Object.fromEntries(
    Object.entries(config.settings).filter(([name]) => !KEY_CREDENTIALS.has(name) || name === own),
  );
  return {
    ...shared,
    ...everyJobValues,
    ...(endpointHarnesses.includes(harness) && config.inference
      ? { INFERENCE_BASE_URL: config.inference.baseURL, INFERENCE_API_KEY: config.inference.apiKey }
      : {}),
    ...(repo && project
      ? {
          KILN_REPO: JSON.stringify({
            key: repo,
            repos: project.repos.map(({ key, github, baseBranch }) => ({
              key,
              github,
              ...(baseBranch ? { baseBranch } : {}),
            })),
          }),
        }
      : {}),
    KILN_AGENT_NAME: config.deployment.name ?? DEFAULT_AGENT_NAME,
    ...(harness === "claude"
      ? { KILN_PROMPT_CACHE_TTL: config.deployment.promptCacheTtl ?? defaultPromptCacheTtl }
      : {}),
    ...(Object.keys(secrets.secrets).length > 0 ? { KILN_SECRETS: JSON.stringify(secrets) } : {}),
    ...(Object.keys(servers).length > 0 ? { KILN_MCP_SERVERS: JSON.stringify(servers) } : {}),
    BOARD_PROFILE: harness,
    WORKER_HARNESS: harness,
    KILN_JOB_ID: jobId,
    WORK_DIR: "/home/user/work",
    AGENT_BROWSER_EXECUTABLE_PATH: "/usr/bin/google-chrome-stable",
  };
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Runs once the machine is up, in the background, with the repo environment's secrets in its
 * environment. The worker inherits them; its own credentials come from the settings file. A Pi machine
 * gets the Pi release kiln pins at `pi`, unless an earlier start put it there: a link to the image's own Pi
 * when that is the release, else an install, which first removes a link to an older release.
 */
export function setupScript(code: string, harness: Harness): string {
  const pi = `~/${PI_PREFIX}/bin/pi`;
  const isPinned = (command: string) => `[ "$(${command} --version 2>/dev/null)" = ${PI_VERSION} ]`;
  return [
    "set -euo pipefail",
    `exec >> ~/${WORKER_LOG_PATH} 2>&1`,
    `chmod 700 ~/.kiln && chmod 600 ~/${WORKER_SETTINGS_PATH}`,
    "rm -rf ~/kiln && mkdir -p ~/kiln ~/work",
    `curl -fsSL ${shellQuote(code)} | tar xz --strip-components=1 -C ~/kiln`,
    "cd ~/kiln",
    `npx -y ${PNPM} install --prod --frozen-lockfile --ignore-scripts > /dev/null`,
    `npm ls -g agent-browser@${AGENT_BROWSER_VERSION} > /dev/null 2>&1 || npm i -g agent-browser@${AGENT_BROWSER_VERSION} > /dev/null`,
    ...(harness === "pi"
      ? [
          [
            isPinned(pi),
            `{ ${isPinned("pi")} && mkdir -p ~/${PI_PREFIX}/bin && ln -sf "$(command -v pi)" ${pi}; }`,
            `{ rm -f ${pi} && npm i -g --prefix ~/${PI_PREFIX} --ignore-scripts ${PI_PACKAGE}@${PI_VERSION} > /dev/null; }`,
          ].join(" || "),
        ]
      : []),
    "nohup node worker/main.ts < /dev/null &",
  ].join("\n");
}

export type Log = (event: string, fields?: Record<string, unknown>) => void;

/** Whether the board takes the token workers get: null when it does, else the board's refusal. */
export type WorkerTokenCheck = () => Promise<string | null>;

/** Tells the people whose jobs are held on the workers' token, once, and updates that same message after. */
export interface TokenNotices {
  /** Says jobs are held until the token is fixed; returns where it said it, for the update. */
  held(asker: Asker): Promise<string>;
  /** Says the token works again and the jobs are starting. */
  back(notice: string): Promise<void>;
}

/**
 * Asks the board for one job as a worker would, with the token workers get, so a refused token holds the
 * queue before any machine is launched to find out.
 */
export function workerTokenCheck(
  settings: Readonly<Record<string, string>>,
  fetchFn: typeof fetch = fetch,
): WorkerTokenCheck {
  const token = settings.BOARD_TOKEN ?? "";
  const client = board({
    ...(settings.VERCEL_ORG_ID ? { team: settings.VERCEL_ORG_ID } : {}),
    fetch: (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      return fetchFn(input, { ...init, headers });
    },
  });
  return async () => {
    try {
      await client.tasks.list({ channel: JOBS_CHANNEL, limit: 1 });
      return null;
    } catch (error) {
      if (error instanceof BoardError && (error.status === 401 || error.status === 403)) return error.message;
      throw error;
    }
  };
}

/** Tells the people whose jobs wait for inference, once per outage, and updates that same message after. */
export interface InferenceNotices {
  /** Says jobs are paused until about `until`; returns where it said it, for the updates. */
  paused(asker: Asker, until: number): Promise<string>;
  /** Says inference is back and the jobs are continuing. */
  back(notice: string, since: number): Promise<void>;
  /** Says these jobs gave up waiting and failed, with their work kept. */
  gaveUp(notice: string, jobs: readonly string[]): Promise<void>;
}

export interface MachineDeps {
  readonly team: Board;
  readonly boat: Boat;
  /** The launch configuration, or why there is none. */
  readonly config: LaunchConfig | string;
  readonly log: Log;
  readonly now?: () => number;
  /** Checks whether the inference endpoint serves `model` again. Default: one real request. */
  readonly probe?: (model: string) => Promise<ProbeResult>;
  /** The model to check the endpoint with when the refusal named none: the agent's own. */
  readonly probeModel?: string;
  readonly notices?: InferenceNotices;
  /** Checks the workers' board token before launching. Without one, kiln launches without checking. */
  readonly workerToken?: WorkerTokenCheck;
  readonly tokenNotices?: TokenNotices;
  /** What kiln records about each secret (lib/secret-labels.ts), for the descriptions a job is told. */
  readonly secretLabels?: () => Promise<SecretLabels>;
  /**
   * A URL that can upload to one Blob path until `validUntil`, and do nothing else (lib/trajectories.ts).
   * Without it, machines save no trajectories.
   */
  readonly trajectoryUrl?: (pathname: string, validUntil: number) => Promise<string>;
  /** A project's job rules from the drive (lib/job-rules.ts). Without it, jobs get none. */
  readonly jobRules?: (project: string) => Promise<string>;
}

/**
 * The setting that carries a job's rules to its machine, read at every launch and resume so a fresh run gets
 * them as they are then. A drive that can't be read throws: the launch fails and is tried again next minute,
 * rather than a job starting without rules it should have.
 */
async function jobRulesSetting(deps: MachineDeps, project: string): Promise<Record<string, string>> {
  const rules = (await deps.jobRules?.(project)) ?? "";
  return rules ? { [JOB_RULES_SETTING]: rules } : {};
}

/**
 * The setting that lets a machine save its runs' trajectories, valid until the machine's own deadline.
 * Blob trouble costs the trajectory, never the launch: it is logged and the machine starts without one.
 */
async function trajectorySetting(
  deps: MachineDeps,
  config: LaunchConfig,
  jobId: string,
  repo: string,
): Promise<Record<string, string>> {
  if (!deps.trajectoryUrl) return {};
  const now = (deps.now ?? Date.now)();
  const life = Math.min((config.jobTimeoutMinutes + 30) * 60_000, MAX_PRESIGN_MS);
  try {
    return {
      [TRAJECTORY_URL_SETTING]: await deps.trajectoryUrl(trajectoryPath(repo, jobId, now), now + life),
    };
  } catch (error) {
    deps.log("machines.trajectory_url_failed", { job: jobId, error: String(error) });
    return {};
  }
}

const shortId = (jobId: string) =>
  jobId
    .replace(/^msg_/, "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 8);

/** Fails a job kiln can't run, so its thread hears why instead of waiting. It settles no run, so it clears RUN_LABELS. */
async function failJob(team: Board, id: string, reason: string): Promise<void> {
  const claim = await team.tasks.claim(id, { lease: 60 });
  await claim.fail(reason);
  await team.label(id, { unset: [...RUN_LABELS] });
  await team.label(id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
}

/**
 * Starts a machine for a ready job. Two launches of the same job at once get the same machine: the
 * idempotency key is the job and its launch count, and boat returns the first machine for a repeat key.
 */
export async function launchMachine(
  deps: MachineDeps,
  job: MessageView,
): Promise<{ machine?: Machine; failed?: string }> {
  const { team, boat, config, log } = deps;
  const spec: JobSpec = decodeJob(job);
  if (typeof config === "string") {
    log("machines.unconfigured", { job: job.id, problem: config });
    return {};
  }
  const failedStarts = failedStartsOf(job.labels);
  const reason =
    (projectsOf(config.deployment)[spec.repo]
      ? null
      : `${spec.repo} is no longer a repo or project in kiln.config.yaml`) ??
    harnessIssue(spec.harness, config) ??
    (failedStarts.count >= MAX_FAILED_STARTS
      ? `its worker machine failed to start ${failedStarts.count} times${
          failedStarts.error
            ? `; the last one said: ${failedStarts.error}`
            : ", and the last one logged no error"
        }`
      : null);
  if (reason) {
    await failJob(team, job.id, reason);
    log("machines.job_failed", { job: job.id, reason });
    return { failed: reason };
  }
  const rules = await jobRulesSetting(deps, spec.repo);
  const launches = Number(job.labels[LAUNCHES_LABEL] ?? 0);
  await team.label(job.id, { set: { [LAUNCHES_LABEL]: String(launches + 1) } });
  const secrets = await jobSecrets(deps, spec);
  for (const [server, unset] of Object.entries(unsetEveryJobSecrets(config)))
    log("machines.server_left_out", {
      job: job.id,
      server,
      unset,
      fix: "set them on the agent's Vercel project, then pnpm run deploy",
    });
  const environment = jobEnvironmentName(spec.repo, secrets.group);
  const trajectory = await trajectorySetting(deps, config, job.id, spec.repo);
  const create = (snapshots: boolean) =>
    boat.createMachine({
      name: `kiln-${spec.harness}-${shortId(job.id)}`,
      type: machineType,
      environment,
      ttlSeconds: (config.jobTimeoutMinutes + 30) * 60,
      labels: {
        ...MACHINE_LABEL,
        job: job.id,
        harness: spec.harness,
        ...(snapshots ? {} : SNAPSHOTS_OFF_LABEL),
      },
      files: [
        {
          path: WORKER_SETTINGS_PATH,
          content: JSON.stringify({
            ...workerSettings(job.id, spec.harness, config, spec.repo, secrets),
            ...trajectory,
            ...rules,
          }),
        },
      ],
      setupScript: setupScript(config.code, spec.harness),
      snapshots,
      idempotencyKey: `kiln:${job.id}:${launches}${snapshots ? "" : ":no-snapshots"}`,
    });
  let machine: Machine;
  try {
    machine = await create(true);
  } catch (error) {
    if (!(error instanceof BoatError && error.code === "snapshots_off_for_account")) throw error;
    log("machines.snapshots_off", {
      job: job.id,
      fix: "turn snapshots on in boat's dashboard, Account tab, so paused and failed jobs keep their work",
    });
    machine = await create(false);
  }
  log("machines.launched", {
    job: job.id,
    machine: machine.id,
    harness: spec.harness,
    environment,
    secrets: Object.keys(secrets.secrets),
    launch: launches + 1,
    rules: rules[JOB_RULES_SETTING]?.length ?? 0,
  });
  return { machine };
}

export interface ReconcileResult {
  readonly launched: string[];
  /** Jobs whose stopped machine was resumed, to continue on it. */
  readonly resumed: string[];
  readonly stopped: { readonly machine: string; readonly job: string; readonly why: string }[];
  readonly deleted: { readonly machine: string; readonly job: string; readonly why: string }[];
  readonly failed: string[];
  /** Jobs held back by a harness's limit, or while inference is rate limited. */
  readonly waiting: string[];
  /** Whether Claude jobs are held because inference is rate limited. */
  readonly inferenceHeld: boolean;
  /** Whether every job is held because the board refuses the workers' token. */
  readonly tokenHeld: boolean;
}

/**
 * The open jobs the agent itself posted. A machine carries push credentials, so a task someone else
 * put in the channel, even labeled as a job, gets none.
 */
async function openJobs(team: Board): Promise<Map<string, MessageView>> {
  const [self, { tasks }] = await Promise.all([
    team.me(),
    team.tasks.list({ channel: JOBS_CHANNEL, state: "open", label: { kiln: "job" }, limit: 100 }),
  ]);
  const jobs = new Map<string, MessageView>();
  for (const { message } of tasks) {
    if (message.by?.actor !== self.actor) continue;
    try {
      decodeJob(message);
      jobs.set(message.id, message);
    } catch {}
  }
  return jobs;
}

/** A job's task as the board has it now, open or not. Undefined when the board has no such task. */
async function jobRoot(team: Board, id: string): Promise<MessageView | undefined> {
  if (!id) return undefined;
  try {
    return (await team.thread(id, { limit: 1 })).message;
  } catch {
    return undefined;
  }
}

const isRunning = (machine: Machine) => ["ready", "idle", "running"].includes(machine.state);

/**
 * Why a machine never got its job's worker running, from the end of its worker log: the worker's last event
 * that names a fix or an error. Undefined when it logged none. Lines that aren't the worker's JSON (setup
 * output) are skipped; a failed setup says why in boat's setupError instead.
 */
export function startError(log: string): string | undefined {
  for (const line of log.split("\n").reverse()) {
    let event: { event?: unknown; error?: unknown; fix?: unknown; message?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event.event !== "string") continue;
    const said = [event.fix, event.error, event.message].find((field) => typeof field === "string");
    if (typeof said === "string") return `${event.event}: ${said}`;
  }
  return undefined;
}

/** A failed start's error, one line and short enough for a label. Undefined when the machine said nothing. */
async function failedStartError(boat: Boat, machine: Machine): Promise<string | undefined> {
  let said = machine.setupError ?? undefined;
  if (!said && isRunning(machine)) {
    said = await boat
      .run(machine.id, `tail -n 50 ~/${WORKER_LOG_PATH} 2>/dev/null || true`)
      .then(startError, () => undefined);
  }
  if (!said) return undefined;
  return clipBytes(said.replace(/[\p{Cc}]+/gu, " ").trim(), START_ERROR_BYTES);
}

/** The text cut to at most `max` UTF-8 bytes, ending in an ellipsis when it was cut. */
export function clipBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  let kept = "";
  for (const char of text) {
    if (Buffer.byteLength(kept + char) > max - Buffer.byteLength("…")) break;
    kept += char;
  }
  return `${kept}…`;
}
const since = (job: MessageView, label: string) => Date.parse(job.labels[label] ?? "") || undefined;
const waitsForInference = (job: MessageView) =>
  job.task?.state === "blocked" && job.task.blocked?.kind === INFERENCE_KIND;

type Disposition =
  | { readonly act: "keep" }
  /** A resumed machine whose worker the agent starts. */
  | { readonly act: "start" }
  | { readonly act: "stop"; readonly why: string }
  | { readonly act: "delete"; readonly why: string; readonly failedStart?: boolean };

/** What to do with a machine, given its job. */
function disposition(
  machine: Machine,
  job: MessageView | undefined,
  now: number,
  tokenHeld: boolean,
): Disposition {
  if (!job) return { act: "delete", why: "its job is over" };
  const state = job.task?.state;
  const stopped = machine.state === STOPPED;
  const keepable = machine.labels?.snapshots !== SNAPSHOTS_OFF_LABEL.snapshots;
  const holdsWork = job.labels[RESUME_LABEL] !== undefined && keepable;
  if (machine.state === "archiving") return { act: "keep" };
  if (state === "failed") {
    const until = since(job, KEPT_UNTIL_LABEL);
    if (holdsWork && (until === undefined || until > now)) {
      return stopped
        ? { act: "keep" }
        : { act: "stop", why: "its job failed; its work is kept for retry_job" };
    }
    return { act: "delete", why: holdsWork ? "its job's kept work expired" : "its job is over" };
  }
  const awaitingAnswer = (since(job, ANSWER_WAIT_LABEL) ?? 0) > now;
  if (state === "blocked") {
    if (holdsWork) {
      if (stopped || awaitingAnswer) return { act: "keep" };
      return { act: "stop", why: "its job is paused; its work is kept" };
    }
    return { act: "delete", why: "its job is waiting for an answer" };
  }
  if (state === "waiting") {
    if (holdsWork) {
      return stopped ? { act: "keep" } : { act: "stop", why: "its job is waiting on prerequisites" };
    }
    return { act: "delete", why: "its job is waiting on prerequisites" };
  }
  if (state !== "ready") {
    if (state === "claimed") return { act: "keep" };
    return { act: "delete", why: "its job is over" };
  }
  if (stopped) return { act: "keep" };
  if (tokenHeld) return holdsWork ? { act: "keep" } : { act: "delete", why: TOKEN_REFUSED_WHY };
  if (awaitingAnswer) return { act: "keep" };
  if (machine.setupStatus === "failed") {
    return {
      act: "delete",
      why: `setup failed: ${machine.setupError ?? "no error given"}`,
      failedStart: true,
    };
  }
  const resumedAt = since(job, RESUMED_AT_LABEL);
  if (holdsWork && (resumedAt ?? 0) <= Date.parse(machine.createdAt)) {
    return { act: "stop", why: "its job is ready again; its work is kept to resume" };
  }
  const startedAt = Math.max(Date.parse(machine.createdAt), resumedAt ?? 0);
  if (now - startedAt > STARTUP_GRACE_MS) {
    return { act: "delete", why: "its worker never claimed the job", failedStart: true };
  }
  return resumedAt !== undefined && resumedAt > Date.parse(machine.createdAt) && isRunning(machine)
    ? { act: "start" }
    : { act: "keep" };
}

/**
 * Starts the worker on a machine resumed for its job, once per resume: boat doesn't run the setup
 * script again, and running programs don't survive a stop. The settings go in a file, as at launch,
 * never in the command, which boat keeps in the machine's history.
 */
async function startResumed(deps: MachineDeps, config: LaunchConfig, machine: Machine, job: MessageView) {
  const spec = decodeJob(job);
  const rules = await jobRulesSetting(deps, spec.repo);
  const marker = `~/.kiln/started-${since(job, RESUMED_AT_LABEL) ?? 0}`;
  const claimed = await deps.boat.run(
    machine.id,
    `mkdir -p ~/.kiln && mkdir ${marker} 2>/dev/null && echo start || echo started`,
  );
  if (claimed !== "start") return;
  const secrets = await jobSecrets(deps, spec);
  await deps.boat.writeFile(
    machine.id,
    WORKER_SETTINGS_PATH,
    JSON.stringify({
      ...workerSettings(job.id, spec.harness, config, spec.repo, secrets),
      ...(await trajectorySetting(deps, config, job.id, spec.repo)),
      ...rules,
    }),
  );
  await deps.boat.startCommand(machine.id, setupScript(config.code, spec.harness));
  deps.log("machines.worker_started", { job: job.id, machine: machine.id });
}

/** Resumes a job's stopped machine on the latest version of its secrets, so it continues where it stopped. */
async function resumeMachine(deps: MachineDeps, config: LaunchConfig, machine: Machine, job: MessageView) {
  const spec = decodeJob(job);
  const environment = await jobEnvironment(deps.boat, spec.repo, spec.secrets ?? "none", deps.log);
  try {
    await deps.boat.upgradeEnvironment(environment.id, machine.id);
  } catch (error) {
    deps.log("machines.upgrade_skipped", { job: job.id, machine: machine.id, error: String(error) });
  }
  await deps.team.label(job.id, {
    set: { [RESUMED_AT_LABEL]: new Date((deps.now ?? Date.now)()).toISOString() },
    unset: [KEPT_UNTIL_LABEL],
  });
  await deps.boat.resumeMachine(machine.id, (config.jobTimeoutMinutes + 30) * 60);
  deps.log("machines.resumed", { job: job.id, machine: machine.id, continuing: job.labels[RESUME_LABEL] });
}

/** The person a job reports to, for the outage notice. */
const askerOfJob = (job: MessageView): Asker | undefined => {
  try {
    return decodeJob(job).origin?.asker;
  } catch {
    return undefined;
  }
};

/**
 * Holds the queue while the board refuses the workers' token: every machine would fail to claim its job.
 * Tells each held job's asker once, and says when it is over. A check that fails for another reason holds
 * nothing, so an unreachable board can't stop the queue. Returns whether jobs are held.
 */
async function holdForToken(deps: MachineDeps, jobs: Map<string, MessageView>): Promise<boolean> {
  const { team, log, workerToken, tokenNotices } = deps;
  if (!workerToken) return false;
  const open = [...jobs.values()];
  const ready = open.filter((job) => job.task?.state === "ready");
  const held = open.filter((job) => job.labels[TOKEN_HELD_LABEL] !== undefined);
  if (ready.length === 0 && held.length === 0) return false;
  let refused: string | null;
  try {
    refused = await workerToken();
  } catch (error) {
    log("machines.token_check_failed", { error: String(error) });
    return false;
  }
  if (refused === null) {
    if (held.length === 0) return false;
    for (const job of held) await team.label(job.id, { unset: [TOKEN_HELD_LABEL] });
    const notices = new Set(held.map((job) => job.labels[TOKEN_HELD_LABEL] as string));
    notices.delete(TOKEN_HELD);
    for (const notice of notices) {
      await tokenNotices
        ?.back(notice)
        .catch((error: unknown) => log("machines.token_notice_failed", { notice, error: String(error) }));
    }
    log("machines.token_accepted", { continuing: held.map((job) => job.id) });
    return false;
  }
  const fresh = ready.filter((job) => job.labels[TOKEN_HELD_LABEL] === undefined);
  if (fresh.length === 0) return true;
  log("machines.token_refused", { error: refused, fix: BOARD_TOKEN_FIX, held: fresh.map((job) => job.id) });
  const told = new Map<string, string>();
  for (const job of held) {
    const asker = askerOfJob(job);
    const notice = job.labels[TOKEN_HELD_LABEL];
    if (asker && notice && notice !== TOKEN_HELD) told.set(asker.principalId, notice);
  }
  for (const job of fresh) {
    const asker = askerOfJob(job);
    let notice = asker ? told.get(asker.principalId) : undefined;
    if (!notice && asker?.userId && tokenNotices) {
      try {
        notice = await tokenNotices.held(asker);
        told.set(asker.principalId, notice);
      } catch (error) {
        log("machines.token_notice_failed", { job: job.id, error: String(error) });
      }
    }
    await team.label(job.id, { set: { [TOKEN_HELD_LABEL]: notice ?? TOKEN_HELD } });
  }
  return true;
}

/** Tells each asker whose jobs wait for inference, once: one message per person, shared by their jobs. */
async function tellAskers(deps: MachineDeps, waiting: readonly MessageView[]): Promise<void> {
  const { notices, team, log } = deps;
  if (!notices) return;
  const told = new Map<string, string>();
  for (const job of waiting) {
    const asker = askerOfJob(job);
    const notice = job.labels[NOTICE_LABEL];
    if (asker && notice) told.set(asker.principalId, notice);
  }
  for (const job of waiting) {
    if (job.labels[NOTICE_LABEL]) continue;
    const asker = askerOfJob(job);
    if (!asker?.userId) continue;
    let notice = told.get(asker.principalId);
    if (!notice) {
      try {
        notice = await notices.paused(asker, since(job, WAIT_UNTIL_LABEL) ?? Date.now());
      } catch (error) {
        log("inference.notice_failed", { job: job.id, error: String(error) });
        continue;
      }
      told.set(asker.principalId, notice);
    }
    await team.label(job.id, { set: { [NOTICE_LABEL]: notice } });
  }
}

/** The notices on these jobs, each once. */
const noticesOf = (jobs: readonly MessageView[]) => [
  ...new Set(jobs.map((job) => job.labels[NOTICE_LABEL]).filter((notice): notice is string => !!notice)),
];

const WAIT_LABELS = [WAIT_UNTIL_LABEL, WAIT_SINCE_LABEL, WAIT_MODEL_LABEL, NOTICE_LABEL];

/**
 * Jobs paused because the inference endpoint was rate limited: tells their askers, checks the endpoint
 * once one is due, and returns every paused job to the queue once it answers. Gives up on a job after a
 * day. Returns whether Claude jobs must still wait: none start while inference is rate limited.
 */
async function holdForInference(
  deps: MachineDeps,
  config: LaunchConfig,
  jobs: Map<string, MessageView>,
  now: number,
): Promise<boolean> {
  const { team, log } = deps;
  let waiting = [...jobs.values()].filter(waitsForInference);
  if (waiting.length === 0) return false;

  const expired = waiting.filter(
    (job) => now - (since(job, WAIT_SINCE_LABEL) ?? now) > MAX_INFERENCE_WAIT_MS,
  );
  for (const job of expired) {
    await team.tasks.unblock(job.id);
    await failJob(team, job.id, "inference stayed rate limited for a day; its work is kept for retry_job");
    await team.label(job.id, { unset: WAIT_LABELS });
    jobs.delete(job.id);
    log("inference.gave_up", { job: job.id });
  }
  for (const notice of noticesOf(expired)) {
    await deps.notices
      ?.gaveUp(
        notice,
        expired.filter((job) => job.labels[NOTICE_LABEL] === notice).map((job) => `#${jobRef(job.id)}`),
      )
      .catch((error: unknown) => log("inference.notice_failed", { notice, error: String(error) }));
  }
  waiting = waiting.filter((job) => !expired.includes(job));
  if (waiting.length === 0) return false;

  await tellAskers(deps, waiting);
  const due = waiting.filter((job) => (since(job, WAIT_UNTIL_LABEL) ?? 0) <= now);
  if (due.length === 0) return true;

  const oldest = due.sort((a, b) => (since(a, WAIT_SINCE_LABEL) ?? 0) - (since(b, WAIT_SINCE_LABEL) ?? 0))[0];
  const model = oldest?.labels[WAIT_MODEL_LABEL] ?? deps.probeModel;
  if (!config.inference) return false;
  const probe = deps.probe ?? ((name: string) => probeInference(config.inference as Inference, name));
  const answer: ProbeResult = model ? await probe(model) : { ok: true };
  if (!answer.ok) {
    const next = new Date(now + (answer.limit?.resetMs ?? INFERENCE_RECHECK_MS)).toISOString();
    for (const job of due) await team.label(job.id, { set: { [WAIT_UNTIL_LABEL]: next } });
    log("inference.still_limited", { model, next, why: answer.why, waiting: waiting.length });
    return true;
  }
  const current = await Promise.all(waiting.map(async (job) => (await jobRoot(team, job.id)) ?? job));
  const firstWait = Math.min(...current.map((job) => since(job, WAIT_SINCE_LABEL) ?? now));
  for (const job of current) {
    await team.label(job.id, { unset: WAIT_LABELS });
    const ready = await team.tasks.unblock(job.id);
    jobs.set(job.id, ready);
  }
  for (const notice of noticesOf(current)) {
    await deps.notices
      ?.back(notice, firstWait)
      .catch((error: unknown) => log("inference.notice_failed", { notice, error: String(error) }));
  }
  log("inference.back", { model, continuing: current.map((job) => job.id) });
  return false;
}

/**
 * Brings the machines in line with the jobs: a running machine for each ready or running job, within
 * each harness's limit; a stopped one for a paused job, or a failed one whose work is kept; none for
 * anything else. A ready job with a stopped machine resumes on it.
 */
export async function reconcileMachines(deps: MachineDeps): Promise<ReconcileResult> {
  const { team, boat, log, config } = deps;
  const now = (deps.now ?? Date.now)();
  const result: ReconcileResult = {
    launched: [],
    resumed: [],
    stopped: [],
    deleted: [],
    failed: [],
    waiting: [],
    inferenceHeld: false,
    tokenHeld: false,
  };
  const [jobs, machines] = await Promise.all([openJobs(team), boat.machines(MACHINE_LABEL)]);
  const inferenceHeld = typeof config === "string" ? false : await holdForInference(deps, config, jobs, now);
  const tokenHeld = typeof config === "string" ? false : await holdForToken(deps, jobs);

  const live: Machine[] = [];
  const stopped = new Map<string, Machine>();
  for (const machine of machines) {
    const jobId = machine.labels?.job ?? "";
    const job = jobs.get(jobId) ?? (await jobRoot(team, jobId));
    const action = disposition(machine, job, now, tokenHeld);
    try {
      if (
        job?.task?.state === "failed" &&
        job.labels[RESUME_LABEL] !== undefined &&
        !job.labels[KEPT_UNTIL_LABEL]
      ) {
        const until = new Date(now + keptMachineDays * 24 * 60 * 60_000).toISOString();
        await team.label(jobId, { set: { [KEPT_UNTIL_LABEL]: until } });
      }
      if (action.act === "keep" || action.act === "start") {
        if (machine.state === STOPPED) stopped.set(jobId, machine);
        else live.push(machine);
        if (action.act === "start" && job && typeof config !== "string") {
          await startResumed(deps, config, machine, job);
        }
      } else if (action.act === "stop") {
        await boat.stopMachine(machine.id);
        result.stopped.push({ machine: machine.id, job: jobId, why: action.why });
      } else {
        const said = action.failedStart && job ? await failedStartError(boat, machine) : undefined;
        await boat.deleteMachine(machine.id);
        result.deleted.push({ machine: machine.id, job: jobId, why: action.why });
        if (job && job.labels[RESUME_LABEL] !== undefined) {
          await team.label(jobId, { unset: [RESUME_LABEL, KEPT_UNTIL_LABEL] });
        }
        if (action.failedStart && job) {
          const failed = encodeFailedStarts({
            count: failedStartsOf(job.labels).count + 1,
            ...(said ? { error: said } : {}),
          });
          await team.label(jobId, { set: { [FAILED_STARTS_LABEL]: failed } });
          if (jobs.has(jobId))
            jobs.set(jobId, { ...job, labels: { ...job.labels, [FAILED_STARTS_LABEL]: failed } });
          log("machines.start_failed", { job: jobId, machine: machine.id, error: said ?? null });
        }
      }
    } catch (error) {
      if (!(error instanceof BoatError && error.status === 404)) {
        log("machines.action_failed", { machine: machine.id, act: action.act, error: String(error) });
        if (machine.state === STOPPED) stopped.set(jobId, machine);
        else live.push(machine);
      }
    }
  }

  const covered = new Set(live.map((machine) => machine.labels?.job));
  const urgent = (job: MessageView) => Number(job.labels[PRIORITY_LABEL] === PRIORITY_HIGH);
  const ready = [...jobs.values()]
    .filter((job) => job.task?.state === "ready" && !covered.has(job.id))
    .sort(
      (a, b) =>
        Number(stopped.has(b.id)) - Number(stopped.has(a.id)) ||
        urgent(b) - urgent(a) ||
        a.createdAt.localeCompare(b.createdAt),
    );
  for (const job of ready) {
    const spec = decodeJob(job);
    try {
      if (tokenHeld || (spec.harness === "claude" && inferenceHeld) || live.length >= maxRunningJobs) {
        result.waiting.push(job.id);
        continue;
      }
      const kept = stopped.get(job.id);
      if (kept && typeof config !== "string") {
        try {
          await resumeMachine(deps, config, kept, job);
          live.push(kept);
          result.resumed.push(job.id);
        } catch (error) {
          if (!(error instanceof BoatError && error.status === 409)) throw error;
          log("machines.resume_failed", { job: job.id, machine: kept.id, error: String(error) });
          await boat.deleteMachine(kept.id).catch(() => {});
          await team.label(job.id, { unset: [RESUME_LABEL, KEPT_UNTIL_LABEL, RESUMED_AT_LABEL] });
          result.waiting.push(job.id);
        }
        continue;
      }
      const { machine, failed } = await launchMachine(deps, job);
      if (machine) {
        live.push(machine);
        result.launched.push(job.id);
      } else if (failed) result.failed.push(job.id);
      else result.waiting.push(job.id);
    } catch (error) {
      log("machines.launch_failed", { job: job.id, error: String(error) });
      result.waiting.push(job.id);
    }
  }
  return { ...result, inferenceHeld, tokenHeld };
}

/** Deletes the machine a job's work is kept on, so its next run starts over from a fresh clone. */
export async function discardKeptMachine(
  deps: Pick<MachineDeps, "team" | "boat">,
  jobId: string,
): Promise<boolean> {
  const machines = await deps.boat.machines({ ...MACHINE_LABEL, job: jobId });
  for (const machine of machines) await deps.boat.deleteMachine(machine.id);
  await deps.team.label(jobId, { unset: [RESUME_LABEL, KEPT_UNTIL_LABEL] });
  return machines.length > 0;
}
