/**
 * One ring0 microVM per job. The agent launches a machine when it starts a job
 * and, every minute, reconciles: a machine for each ready job, within the limit
 * on jobs at once, and no running machine for a job that isn't running. A job
 * that pauses (for an answer, for inference) or fails after real work keeps its
 * work on its machine: the agent hibernates the machine, which saves its memory
 * and disk and costs nothing, and wakes it when the job is ready again. Every
 * other machine is deleted once its job settles.
 *
 * Every create makes a new microVM, whatever its name, so a machine's name
 * carries its harness and its job, and the earliest live machine named for a
 * job is that job's: a later one is deleted, by the launch that made it or by
 * the next reconcile, and a worker starts once per machine start, behind a
 * marker on the machine.
 */

import { type Board, BoardError, board, type MessageView } from "@vercel/board";
import {
  BOARD_TOKEN_FIX,
  CLAUDE_CODE_VERSION,
  defaultMachine,
  defaultPromptCacheTtl,
  enabledHarnesses,
  endpointHarnesses,
  type Harness,
  keptMachineDays,
  MACHINE_SIZES,
  type MachineSize,
  machineSizes,
  maxRunningJobs,
  PI_PACKAGE,
  PI_PREFIX,
  PI_VERSION,
  UV_VERSION,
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
  compareQueuedJobs,
  decodeJob,
  FAILED_STARTS_LABEL,
  INFERENCE_KIND,
  JOBS_CHANNEL,
  type JobSpec,
  jobRef,
  KEPT_UNTIL_LABEL,
  NOTICE_LABEL,
  REPORT_LABEL,
  REPORT_PENDING,
  RESUME_LABEL,
  RESUMED_AT_LABEL,
  RUN_LABELS,
  SWARM_LABEL,
  WAIT_MODEL_LABEL,
  WAIT_SINCE_LABEL,
  WAIT_UNTIL_LABEL,
} from "./jobs.ts";
import {
  type Ring0Client,
  Ring0Error,
  type Ring0NetworkPolicy,
  type Ring0SandboxRecord,
  type Ring0SandboxState,
} from "./ring0.ts";
import type { SecretLabels } from "./secret-labels.ts";
import { environmentName, type JobSecrets, jobEnvironment } from "./secrets.ts";
import { admitSwarmJob, type SwarmAdmissionDecision, type SwarmHold, type SwarmView } from "./swarms.ts";
import { MAX_PRESIGN_MS, TRAJECTORY_URL_SETTING, trajectoryPath } from "./trajectories.ts";

/** What kiln asks of ring0 to run job machines and to hold their secrets. */
export type MachineApi = Pick<
  Ring0Client,
  | "listSandboxes"
  | "createSandbox"
  | "updateSandbox"
  | "destroySandbox"
  | "hibernateSandbox"
  | "wakeSandbox"
  | "exec"
  | "writeFile"
  | "getEnvironment"
  | "putEnvironment"
>;

/** Every job machine's name starts with this, then its harness and its job's board ID. */
export const MACHINE_PREFIX = "kiln-job-";

export interface Machine {
  readonly id: string;
  /** The board ID of the job the machine was launched for. */
  readonly job: string;
  readonly harness: string;
  /** Its size by kiln's name (`machineSizes`), or ring0's own word for a size kiln doesn't launch. */
  readonly size: string;
  /** `hibernated` holds kept work and can wake; `stopped` and `error` are over. */
  readonly state: Ring0SandboxState;
  readonly createdAt: string;
  /** ring0's count of the machine's starts: 1 when it is created, one more each time it wakes. */
  readonly generation: number;
  /** When ring0 stops the machine unless its deadline moves, in milliseconds: its hard TTL from its creation. */
  readonly deadline: number;
}

export const machineName = (harness: Harness, jobId: string): string =>
  `${MACHINE_PREFIX}${harness}-${jobId}`;

/** The job machine a ring0 microVM is, from its name; undefined for every other microVM on the account. */
export function machineOf(
  sandbox: Pick<
    Ring0SandboxRecord,
    "id" | "name" | "size" | "state" | "created_at" | "generation" | "hard_ttl_secs"
  >,
): Machine | undefined {
  const match = new RegExp(`^${MACHINE_PREFIX}([a-z]+)-(.+)$`).exec(sandbox.name ?? "");
  if (!match?.[1] || !match[2]) return undefined;
  return {
    id: sandbox.id,
    harness: match[1],
    job: match[2],
    size: MACHINE_SIZES.find((size) => machineSizes[size].ring0 === sandbox.size) ?? sandbox.size,
    state: sandbox.state,
    createdAt: sandbox.created_at,
    generation: sandbox.generation,
    deadline: Date.parse(sandbox.created_at) + sandbox.hard_ttl_secs * 1000,
  };
}

/** Every job machine, oldest first: the order that says which of two machines for one job is the job's. */
export async function jobMachines(ring0: Pick<Ring0Client, "listSandboxes">): Promise<Machine[]> {
  return (await ring0.listSandboxes())
    .flatMap((sandbox) => machineOf(sandbox) ?? [])
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
}

/** A machine ring0 can still run: not one it stopped for good or that broke. */
const isAlive = (machine: Machine) => machine.state !== "stopped" && machine.state !== "error";

/** Runs a short command on a machine, as root, and returns its output; throws when it exits non-zero. */
export async function runOn(ring0: Pick<Ring0Client, "exec">, id: string, cmd: string): Promise<string> {
  const result = await ring0.exec(id, { cmd, timeout_secs: 60 });
  if (result.exit_code !== 0) {
    throw new Error(
      `"${cmd.slice(0, 80)}" exited ${result.exit_code}: ${(result.stderr || result.stdout).slice(-1_500)}`,
    );
  }
  return result.stdout.trim();
}

/** Board label counting the machines launched for a job. */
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
/**
 * A machine whose job is still unclaimed after this long never got its worker running. A fresh machine
 * installs its tools first: about 95 seconds, and longer when its disk is busy.
 */
export const STARTUP_GRACE_MS = 30 * 60_000;
/** A job that has waited this long for inference fails, keeping its machine for retry_job. */
export const MAX_INFERENCE_WAIT_MS = 24 * 60 * 60_000;
/** How long to wait before checking the endpoint again when it doesn't say when its limit resets. */
export const INFERENCE_RECHECK_MS = 15 * 60_000;

/** Credentials billed per token: each harness's machine gets its own and no other. */
const KEY_CREDENTIAL: Readonly<Partial<Record<Harness, string>>> = { opencode: "AI_GATEWAY_API_KEY" };
const KEY_CREDENTIALS = new Set(Object.values(KEY_CREDENTIAL));
const ENV_PREFIX = "WORKER_";
export const AGENT_BROWSER_VERSION = "0.45.0";
export const PNPM_VERSION = "12.29.0";
const PNPM = `pnpm@${PNPM_VERSION}`;
export const CHROME_PACKAGE = "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb";
/** The ring0 custom template slug job machines boot from when built (lib/worker-template.ts). */
export const WORKER_TEMPLATE_SLUG = "kiln-worker";
/** The account on a machine that the worker and the coding CLI run as, and its home. */
export const MACHINE_USER = "user";
export const MACHINE_HOME = `/home/${MACHINE_USER}`;
/** Where the worker finds its settings, under its home; it deletes the file once read. */
export const WORKER_SETTINGS_PATH = ".kiln/worker.json";
export const WORKER_LOG_PATH = ".kiln/worker.log";
const START_SCRIPT_PATH = ".kiln/start.sh";
/** Left by a start script that failed: the command that failed. */
const SETUP_FAILED_PATH = ".kiln/setup-failed";
/** Written by the worker after claiming its job, holding its PID; removed when it finishes normally. */
export const CLAIMED_PID_PATH = ".kiln/claimed-pid";
/**
 * Where a start of a machine is marked as taken, then ring0's generation. In memory, which hibernation keeps
 * and a boot from disk empties: a machine that boots again starts its worker, whatever ring0 counts it as.
 */
export const START_MARKER = "/run/kiln-started-";
/**
 * A job's machine reaches the internet freely and takes no connections from it. Sent with every create,
 * so a policy someone put on a group's environment never applies to a job.
 */
const MACHINE_NETWORK: Ring0NetworkPolicy = {
  outbound: "open",
  inbound: "ring0-only",
  allow_domains: [],
  credentials: [],
  budgets: [],
  approvals: [],
};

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
  /** Ring0 custom template slug to boot job machines from, or undefined to boot the stock image. */
  readonly workerTemplate?: string | undefined;
  /** Optional Ring0 private VLAN slug or ID that worker microVMs join (e.g. for Tailscale peering and local Board). */
  readonly workerVlan?: string | undefined;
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
  const needsOrg = !settings.BOARD_URL && !settings.VERCEL_ORG_ID;
  const missing = [
    ...(code ? [] : ["KILN_WORKER_CODE (deploy with pnpm run deploy)"]),
    ...(!settings.BOARD_TOKEN ? [`${ENV_PREFIX}BOARD_TOKEN`] : []),
    ...(needsOrg ? ["WORKER_VERCEL_ORG_ID"] : []),
    ...(!settings.GH_TOKEN ? [`${ENV_PREFIX}GH_TOKEN`] : []),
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
  const rawTemplate = env.KILN_WORKER_TEMPLATE;
  const workerTemplate = rawTemplate === undefined ? WORKER_TEMPLATE_SLUG : rawTemplate.trim() || undefined;
  const workerVlan = (env.KILN_WORKER_VLAN ?? env.RING0_WORKER_VLAN)?.trim() || undefined;
  return {
    inference,
    enabled: enabledHarnesses,
    deployment,
    everyJobSecrets,
    code: code as string,
    settings,
    jobTimeoutMinutes: Number(settings.JOB_TIMEOUT_MINUTES) || 180,
    workerTemplate,
    workerVlan,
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

/** A job's secrets: what its worker learns about them, and the environment a new machine is created in to have them. */
interface JobSecretsFound {
  readonly settings: JobSecretsSettings;
  /** Undefined for a machine created in no environment: no group, or a group nothing was saved to yet. */
  readonly environment: string | undefined;
}

/** A job's secrets, from its group's environment as it is now and the labels kiln keeps. */
async function jobSecrets(deps: MachineDeps, spec: JobSpec): Promise<JobSecretsFound> {
  const group = spec.secrets ?? "none";
  const found = await jobEnvironment(deps.ring0, spec.repo, group);
  if (group === "none" || !found) return { settings: { group, secrets: {} }, environment: undefined };
  let labels: SecretLabels = {};
  try {
    labels = (await deps.secretLabels?.()) ?? {};
  } catch (error) {
    deps.log("machines.secret_labels_unreadable", { error: String(error) });
  }
  const about = labels[environmentName(spec.repo, group)] ?? {};
  return {
    settings: {
      group,
      secrets: Object.fromEntries(found.secrets.map((name) => [name, about[name]?.description ?? ""])),
    },
    environment: found.name,
  };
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
    ...(config.deployment.models && Object.keys(config.deployment.models).length > 0
      ? { KILN_MODELS: JSON.stringify(config.deployment.models) }
      : {}),
    ...(Object.keys(secrets.secrets).length > 0 ? { KILN_SECRETS: JSON.stringify(secrets) } : {}),
    ...(Object.keys(servers).length > 0 ? { KILN_MCP_SERVERS: JSON.stringify(servers) } : {}),
    BOARD_PROFILE: harness,
    WORKER_HARNESS: harness,
    KILN_JOB_ID: jobId,
    WORK_DIR: `${MACHINE_HOME}/work`,
    AGENT_BROWSER_EXECUTABLE_PATH: "/usr/bin/google-chrome-stable",
  };
}

/**
 * Runs the start script in the background, in a systemd scope of its own that goes on when the kernel kills
 * one of its processes for want of memory (`OOMPolicy=continue`). ring0 runs a machine's commands in its guest
 * daemon's unit, and systemd's default stops a unit, with every process in it, when one of them is killed that
 * way: a build that ran out of memory would take the worker and the CLI with it. In the scope the CLI sees
 * its command killed and the worker reports the run (OUT_OF_MEMORY). A scope, unlike a service, keeps the
 * environment it was started with, which holds the job's secrets. A machine without systemd-run fails the
 * start where the agent sees it, rather than in the background where nothing does.
 */
export const START_COMMAND = `command -v systemd-run > /dev/null || { echo 'no systemd-run on this machine' >&2; exit 127; }; nohup setsid systemd-run --scope --quiet --collect -p OOMPolicy=continue bash ${MACHINE_HOME}/${START_SCRIPT_PATH} > /dev/null 2>&1 < /dev/null &`;

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Brings a machine up and runs the worker, in the background: at launch, and again each time a kept machine
 * wakes for its job. As root it adds what the machine lacks, each step skipped when it is already there: the
 * user (whose home the settings file already made, so it is filled in by hand), GitHub's CLI, Chrome for
 * agent-browser, and Docker running. Packages install with dpkg's syncs and man-db's index off: both wait on
 * the disk, and a setup that fails throws the machine away anyway. Then it runs itself again as that user,
 * which gets the coding CLI, uv for MCP servers that run from it, the kiln commit, and the worker. The worker
 * inherits the environment ring0 gave the machine, which holds the job's secrets; its own credentials come
 * from the settings file. A command that fails leaves its text in SETUP_FAILED_PATH for the next reconcile.
 * A Pi machine gets the Pi release kiln pins at `pi`, unless an earlier start put it there: a link to the
 * image's own Pi when that is the release, else an install, which first removes a link to an older release.
 */
export function startScript(code: string, harness: Harness): string {
  const home = MACHINE_HOME;
  const user = MACHINE_USER;
  const pi = `~/${PI_PREFIX}/bin/pi`;
  const isPinned = (command: string) => `[ "$(${command} --version 2>/dev/null)" = ${PI_VERSION} ]`;
  const tools = ["gh", "rg", "zip", "unzip"].map((tool) => `command -v ${tool}`).join(" && ");
  return [
    "set -euo pipefail",
    `exec >> ${home}/${WORKER_LOG_PATH} 2>&1`,
    `trap 'echo "$BASH_COMMAND" > ${home}/${SETUP_FAILED_PATH}' ERR`,
    'if [ "$(id -u)" = 0 ]; then',
    `rm -f ${home}/${SETUP_FAILED_PATH} ${home}/${CLAIMED_PID_PATH}`,
    "export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1",
    `id -u ${user} > /dev/null 2>&1 || { useradd --no-create-home --home-dir ${home} --shell /bin/bash ${user} && cp -a /etc/skel/. ${home}/ && chown -R ${user}:${user} ${home}; }`,
    `echo '${user} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/kiln && chmod 440 /etc/sudoers.d/kiln`,
    'grep -qw "$(hostname)" /etc/hosts || echo "127.0.1.1 $(hostname)" >> /etc/hosts',
    "echo force-unsafe-io > /etc/dpkg/dpkg.cfg.d/kiln && rm -f /var/lib/man-db/auto-update",
    `{ ${tools}; } > /dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends gh ripgrep zip unzip > /dev/null; }`,
    `command -v google-chrome-stable > /dev/null || { curl -fsSL --retry 3 -o /tmp/chrome.deb ${CHROME_PACKAGE} && apt-get install -y -qq /tmp/chrome.deb > /dev/null && rm /tmp/chrome.deb; }`,
    `[ "$(node -p "require('/usr/local/lib/node_modules/agent-browser/package.json').version" 2> /dev/null)" = ${AGENT_BROWSER_VERSION} ] || npm i -g agent-browser@${AGENT_BROWSER_VERSION} > /dev/null`,
    "systemctl start docker",
    `usermod -aG docker ${user}`,
    `chown -R ${user}:${user} ${home}/.kiln`,
    `chmod 700 ${home}/.kiln && chmod 600 ${home}/${WORKER_SETTINGS_PATH}`,
    `exec runuser -u ${user} -- env HOME=${home} USER=${user} LOGNAME=${user} PATH=${home}/.local/bin:$PATH bash ${home}/${START_SCRIPT_PATH}`,
    "fi",
    "cd ~",
    `[ "$(claude --version 2> /dev/null | cut -d' ' -f1)" = ${CLAUDE_CODE_VERSION} ] || curl -fsSL --retry 3 https://claude.ai/install.sh | bash -s ${CLAUDE_CODE_VERSION} > /dev/null`,
    `[ "$(uv --version 2> /dev/null | cut -d' ' -f2)" = ${UV_VERSION} ] || curl -LsSf --retry 3 https://astral.sh/uv/${UV_VERSION}/install.sh | sh > /dev/null`,
    "rm -rf ~/kiln && mkdir -p ~/kiln ~/work",
    `curl -fsSL --retry 3 ${shellQuote(code)} | tar xz --strip-components=1 -C ~/kiln`,
    "cd ~/kiln",
    `{ [ "$(pnpm --version 2> /dev/null)" = ${PNPM_VERSION} ] && pnpm install --prod --frozen-lockfile --ignore-scripts --prefer-offline || npx -y ${PNPM} install --prod --frozen-lockfile --ignore-scripts --prefer-offline; } > /dev/null`,
    ...(harness === "pi"
      ? [
          [
            isPinned(pi),
            `{ ${isPinned("pi")} && mkdir -p ~/${PI_PREFIX}/bin && ln -sf "$(command -v pi)" ${pi}; }`,
            `{ rm -f ${pi} && npm i -g --prefix ~/${PI_PREFIX} --ignore-scripts ${PI_PACKAGE}@${PI_VERSION} > /dev/null; }`,
          ].join(" || "),
        ]
      : []),
    "exec node worker/main.ts < /dev/null",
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
  const boardUrl = settings.BOARD_URL?.trim();
  if (boardUrl) {
    const endpoint = `${boardUrl.replace(/\/+$/, "")}/tasks?channel=${encodeURIComponent(JOBS_CHANNEL)}&limit=1`;
    return async () => {
      const response = await fetchFn(endpoint, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (response.ok) return null;
      const body = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      const message = body?.error?.message ?? `HTTP ${response.status}`;
      if (response.status === 401 || response.status === 403) return message;
      throw new Error(`board token check failed (${response.status}): ${message}`);
    };
  }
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
  readonly ring0: MachineApi;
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
  /** Optional hook called when Ring0 capacity or plan limits delay swarm launches. */
  readonly onSwarmHold?: (swarmIds: readonly string[], hold: SwarmHold) => Promise<unknown>;
  /** Optional hook called when swarm launches succeed so stale Ring0 hold banners clear. */
  readonly onSwarmClearHold?: (swarmIds: readonly string[]) => Promise<unknown>;
  /** Optional hook called when admission auto-parks a swarm (e.g. budget cap reached) so cards refresh immediately. */
  readonly onSwarmParked?: (swarmId: string) => Promise<unknown>;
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
  const life = Math.min(machineLifeSeconds(config) * 1000, MAX_PRESIGN_MS);
  try {
    return {
      [TRAJECTORY_URL_SETTING]: await deps.trajectoryUrl(trajectoryPath(repo, jobId, now), now + life),
    };
  } catch (error) {
    deps.log("machines.trajectory_url_failed", { job: jobId, error: String(error) });
    return {};
  }
}

/** Fails a job kiln can't run, so its thread hears why instead of waiting. It settles no run, so it clears RUN_LABELS. */
async function failJob(team: Board, id: string, reason: string): Promise<void> {
  const claim = await team.tasks.claim(id, { lease: 60 });
  await claim.fail(reason);
  await team.label(id, { unset: [...RUN_LABELS] });
  await team.label(id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
}

/** The life one run of a job needs of its machine: the job's timeout, and half an hour to push and settle. */
const runLifeSeconds = (config: LaunchConfig) => (config.jobTimeoutMinutes + 30) * 60;
/**
 * How long ring0 lets a machine run, from when it was created, before stopping it, the backstop if nothing
 * deletes it: the time its start may take, and a run.
 */
const machineLifeSeconds = (config: LaunchConfig) => STARTUP_GRACE_MS / 1000 + runLifeSeconds(config);
/** How far past a run's life an extension reaches, so a long job's machine is extended once an hour. */
const DEADLINE_STEP_SECONDS = 60 * 60;

/**
 * Keeps a machine whose job is running clear of ring0's deadline, which stops it mid-run. A worker that
 * continues after an answer gives its job its whole timeout again, so a job can outlast the life its machine
 * was created with. While the job is claimed, a machine with less than a run's life left gets that and an
 * hour more. A worker that hangs loses its claim, and its machine the extensions.
 */
async function keepClearOfDeadline(
  deps: MachineDeps,
  config: LaunchConfig,
  machine: Machine,
  now: number,
): Promise<void> {
  if (machine.state !== "running" || machine.deadline - now >= runLifeSeconds(config) * 1000) return;
  const created = Date.parse(machine.createdAt);
  const life = Math.ceil((now - created) / 1000) + runLifeSeconds(config) + DEADLINE_STEP_SECONDS;
  await deps.ring0.updateSandbox(machine.id, { hard_ttl_secs: life });
  deps.log("machines.deadline_extended", {
    job: machine.job,
    machine: machine.id,
    until: new Date(created + life * 1000).toISOString(),
  });
}

/**
 * Starts a machine for a ready job, and its worker. ring0 makes a machine for every create, so two launches
 * of one job at once make two: each then keeps the earliest machine named for the job and deletes the rest,
 * and the worker starts once (startWorker).
 */
export async function launchMachine(
  deps: MachineDeps,
  job: MessageView,
): Promise<{ machine?: Machine; failed?: string }> {
  const { team, ring0, config, log } = deps;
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
      ? failedStarts.error?.startsWith("worker stopped mid-run")
        ? `its worker stopped mid-run ${failedStarts.count} times; the last one said: ${failedStarts.error.replace(
            /^worker stopped mid-run:\s*/,
            "",
          )}`
        : `its worker machine failed to start ${failedStarts.count} times${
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
  const secrets = await jobSecrets(deps, spec);
  if (spec.secrets && spec.secrets !== "none" && Object.keys(secrets.settings.secrets).length === 0) {
    const empty = `${spec.repo}'s ${spec.secrets} secret group has no secrets saved in ring0; save what it needs with request_secret and retry_job, or start a new job with secrets: none`;
    await failJob(team, job.id, empty);
    log("machines.job_failed", { job: job.id, reason: empty });
    return { failed: empty };
  }
  for (const [server, unset] of Object.entries(unsetEveryJobSecrets(config)))
    log("machines.server_left_out", {
      job: job.id,
      server,
      unset,
      fix: "set them on the agent's Vercel project, then pnpm run deploy",
    });
  const { environment } = secrets;
  const size = spec.machine ?? defaultMachine;
  const createBody = {
    name: machineName(spec.harness, job.id),
    size: machineSizes[size].ring0,
    ...(environment ? { environment } : {}),
    ...(config.workerVlan ? { vlan: config.workerVlan } : {}),
    idle_hibernate_secs: 0,
    hard_ttl_secs: machineLifeSeconds(config),
    network_policy: MACHINE_NETWORK,
  };
  let created: Ring0SandboxRecord;
  let usedTemplate: string | null = null;
  if (config.workerTemplate) {
    try {
      created = await ring0.createSandbox({ ...createBody, template: config.workerTemplate });
      usedTemplate = config.workerTemplate;
    } catch (error) {
      if (!isTemplateUnavailable(error)) throw error;
      log("machines.template_unavailable", {
        job: job.id,
        template: config.workerTemplate,
        error: error instanceof Error ? error.message : String(error),
      });
      created = await ring0.createSandbox(createBody);
    }
  } else {
    created = await ring0.createSandbox(createBody);
  }
  const stale = KEPT_WORK_LABELS.filter((label) => job.labels[label] !== undefined);
  if (stale.length > 0) await team.label(job.id, { unset: stale });
  await team.label(job.id, { set: { [LAUNCHES_LABEL]: String(launches + 1) } });
  const [machine, ...later] = (await jobMachines(ring0)).filter(
    (candidate) => candidate.job === job.id && isAlive(candidate),
  );
  if (!machine) throw new Error(`ring0 made ${created.id} for ${job.id} and doesn't list it`);
  for (const extra of later) {
    await ring0.destroySandbox(extra.id).catch((error: unknown) => {
      if (!isGone(error))
        log("machines.action_failed", { machine: extra.id, act: "delete", error: String(error) });
    });
    log("machines.duplicate_deleted", { job: job.id, machine: extra.id, kept: machine.id });
  }
  await startWorker(deps, config, machine, job, { rules, secrets });
  log("machines.launched", {
    job: job.id,
    machine: machine.id,
    harness: spec.harness,
    size,
    template: usedTemplate,
    environment: environment ?? null,
    secrets: Object.keys(secrets.settings.secrets),
    launch: launches + 1,
    rules: rules[JOB_RULES_SETTING]?.length ?? 0,
  });
  return { machine };
}

/**
 * Whether ring0 refused because the named custom template is missing or has no built version yet.
 * Never treats a capacity or plan-limit refusal (such as `400 template_build_failed ... ResourceExhausted`)
 * as a missing template.
 */
const isTemplateUnavailable = (error: unknown) =>
  error instanceof Ring0Error &&
  error.kind !== "capacity" &&
  error.kind !== "plan_limit" &&
  (error.status === 404 ||
    ((error.status === 400 || error.status === 409) &&
      /template_not_found|template_not_ready|no ready version|not found/i.test(
        `${error.code} ${error.message}`,
      )));

/**
 * Whether ring0 refused because it has no such machine. Its other 404 (`node_not_found`) is about a machine
 * it still lists, which is still the job's.
 */
const isGone = (error: unknown) =>
  error instanceof Ring0Error && error.status === 404 && error.code === "not_found";
/** Deletes a machine. One already gone counts as deleted, so what follows a delete still happens. */
const deleteMachine = (ring0: MachineApi, id: string) =>
  ring0.destroySandbox(id).catch((error: unknown) => {
    if (!isGone(error)) throw error;
  });
/**
 * The labels that say a job's work is kept on a machine. A machine launched fresh has none of it, so they
 * come off: left on, they would read as kept work on the new machine and hibernate it in the middle of its start.
 */
const KEPT_WORK_LABELS = [RESUME_LABEL, KEPT_UNTIL_LABEL, RESUMED_AT_LABEL];
/**
 * ring0's answers to a wake that mean the machine's kept work can't come back: no such machine, or its saved
 * state is gone. A conflict (409) is no such answer: the machine is in a state the next pass reads for itself.
 */
const WORK_GONE_STATUS = new Set([404, 410]);

/** ring0 has no room for the machine right now: its answer to a create or a wake it can't place. */
const isCapacityRefusal = (error: unknown) => error instanceof Ring0Error && error.kind === "capacity";
/** ring0 refused because the account hit its plan concurrency, vCPU, RAM, or stored-sandbox quota. */
const isPlanLimitRefusal = (error: unknown) => error instanceof Ring0Error && error.kind === "plan_limit";

export interface ReconcileResult {
  readonly launched: string[];
  /** Jobs whose stopped machine was resumed, to continue on it. */
  readonly resumed: string[];
  /** Machines hibernated with a job's kept work. */
  readonly hibernated: { readonly machine: string; readonly job: string; readonly why: string }[];
  readonly deleted: { readonly machine: string; readonly job: string; readonly why: string }[];
  readonly failed: string[];
  /** Jobs held back by a harness's limit, swarm caps, Ring0 capacity, or while inference is rate limited. */
  readonly waiting: string[];
  /** Whether Claude jobs are held because inference is rate limited. */
  readonly inferenceHeld: boolean;
  /** Whether every job is held because the board refuses the workers' token. */
  readonly tokenHeld: boolean;
  /** Whether Ring0 refused launches for cluster capacity on this pass. */
  readonly capacityRefused?: boolean;
  /** Whether Ring0 refused launches because the account hit a plan resource limit. */
  readonly planLimitHit?: boolean;
  /** Suggested wait in seconds before retrying capacity-held launches, when Ring0 sent Retry-After. */
  readonly capacityRetryAfterSecs?: number;
}

const OPEN_JOBS_PAGE = 100;

/**
 * The open jobs the agent itself posted, paginated across all pages so swarms never truncate the queue.
 * A machine carries push credentials, so a task someone else put in the channel gets none.
 */
async function openJobs(team: Board): Promise<Map<string, MessageView>> {
  const self = await team.me();
  const jobs = new Map<string, MessageView>();
  for (let after: string | undefined; ; ) {
    const page = await team.tasks.list({
      channel: JOBS_CHANNEL,
      state: "open",
      label: { kiln: "job" },
      limit: OPEN_JOBS_PAGE,
      ...(after ? { after } : {}),
    });
    for (const { message } of page.tasks) {
      if (message.by?.actor !== self.actor) continue;
      try {
        decodeJob(message);
        jobs.set(message.id, message);
      } catch {}
    }
    if (page.tasks.length < OPEN_JOBS_PAGE || !page.cursor || page.cursor === after) break;
    after = page.cursor;
  }
  return jobs;
}

/**
 * A job's task as the board has it now, open or not. Undefined when the board has no such task. A board that
 * can't be asked throws: a machine whose job can't be read is left alone, never taken for one whose job is over.
 */
async function jobRoot(team: Board, id: string): Promise<MessageView | undefined> {
  if (!id) return undefined;
  try {
    return (await team.thread(id, { limit: 1 })).message;
  } catch (error) {
    if (error instanceof BoardError && (error.status === 404 || error.status === 400)) return undefined;
    throw error;
  }
}

/**
 * Why a machine never got its job's worker running, from the end of its worker log: the worker's last event
 * that names a fix or an error. Undefined when it logged none. Lines that aren't the worker's JSON (the start
 * script's output) are skipped; a start script that failed says so in SETUP_FAILED_PATH instead.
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

/**
 * Non-JSON lines printed after the last structured worker JSON event (such as "Session terminated, killing
 * shell... ...killed."), ignoring setup output from before the worker started.
 */
export function rawDeathTail(log: string): string | undefined {
  const lines = log.split("\n");
  let lastJson = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as { event?: unknown };
      if (typeof parsed.event === "string") lastJson = i;
    } catch {}
  }
  if (lastJson === -1) return undefined;
  const trailing = lines
    .slice(lastJson + 1)
    .map((line) => line.trim())
    .filter(Boolean);
  return trailing.length > 0 ? trailing.slice(-3).join(" | ") : undefined;
}

/** Whether the worker log shows a job claim on this machine. */
export function logShowsClaim(log: string): boolean {
  for (const line of log.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as { event?: unknown };
      if (parsed.event === "job.claimed") return true;
    } catch {}
  }
  return false;
}

const DEATH_TAIL_CHARS = 3_500;

/** Reads the last 50 lines of a running machine's worker log, or undefined if unreadable. */
async function readWorkerTail(ring0: MachineApi, machine: Machine): Promise<string | undefined> {
  if (machine.state !== "running") return undefined;
  const raw = await runOn(
    ring0,
    machine.id,
    `tail -n 50 ${MACHINE_HOME}/${WORKER_LOG_PATH} 2> /dev/null || true`,
  ).catch(() => undefined);
  return raw?.trim() ? raw.trim() : undefined;
}

/** A failed start's error, one line and short enough for a label. */
const startErrorLabel = (said: string) =>
  clipBytes(said.replace(/[\p{Cc}]+/gu, " ").trim(), START_ERROR_BYTES);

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
  /** A running machine whose job is still unclaimed: the agent makes sure its worker was started. */
  | { readonly act: "start" }
  | { readonly act: "hibernate"; readonly why: string }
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
  if (!isAlive(machine)) {
    return { act: "delete", why: `ring0 reports it as ${machine.state}`, failedStart: state === "ready" };
  }
  const hibernated = machine.state === "hibernated";
  const holdsWork = job.labels[RESUME_LABEL] !== undefined;
  if (state === "failed") {
    /* Swarm units never hibernate on failure so a failing swarm cannot exhaust Ring0 stored-sandbox quotas. */
    if (job.labels[SWARM_LABEL] !== undefined) {
      return { act: "delete", why: "its swarm job failed" };
    }
    const until = since(job, KEPT_UNTIL_LABEL);
    if (holdsWork && (until === undefined || until > now)) {
      return hibernated
        ? { act: "keep" }
        : { act: "hibernate", why: "its job failed; its work is kept for retry_job" };
    }
    return { act: "delete", why: holdsWork ? "its job's kept work expired" : "its job is over" };
  }
  const awaitingAnswer = (since(job, ANSWER_WAIT_LABEL) ?? 0) > now;
  if (state === "blocked") {
    if (holdsWork) {
      if (hibernated || awaitingAnswer) return { act: "keep" };
      return { act: "hibernate", why: "its job is paused; its work is kept" };
    }
    return { act: "delete", why: "its job is waiting for an answer" };
  }
  if (state === "waiting") {
    if (holdsWork) {
      return hibernated ? { act: "keep" } : { act: "hibernate", why: "its job is waiting on prerequisites" };
    }
    return { act: "delete", why: "its job is waiting on prerequisites" };
  }
  if (state !== "ready") {
    if (state === "claimed") return { act: "keep" };
    return { act: "delete", why: "its job is over" };
  }
  if (hibernated) return { act: "keep" };
  if (tokenHeld) return holdsWork ? { act: "keep" } : { act: "delete", why: TOKEN_REFUSED_WHY };
  if (awaitingAnswer) return { act: "keep" };
  const createdAt = Date.parse(machine.createdAt);
  const resumedAt = since(job, RESUMED_AT_LABEL) ?? 0;
  if (holdsWork && resumedAt <= createdAt) {
    return { act: "hibernate", why: "its job is ready again; its work is kept to resume" };
  }
  if (now - Math.max(createdAt, resumedAt) > STARTUP_GRACE_MS) {
    return { act: "delete", why: "its worker never claimed the job", failedStart: true };
  }
  if (machine.state !== "running") return { act: "keep" };
  return { act: "start" };
}

/** What starting a machine's worker came to: started now, running, setup failed, or claimed worker died. */
type Started = "started" | "running" | "died" | { readonly failed: string };

/**
 * Starts the worker on a running machine, once per start of the machine: its launch, and each wake, which
 * ring0 counts as the machine's generation. A folder made on the machine (START_MARKER), named for the
 * generation, marks the start as taken, so two launches at once, two passes waking one machine, or a launch
 * and the next reconcile, start one worker. The settings go in a file, never in the command. Reports a start
 * script that already failed, or a worker that claimed the job and then exited without settling, instead of
 * waiting out STARTUP_GRACE_MS. A start that fails here gives its marker back, so the next reconcile tries again.
 */
async function startWorker(
  deps: MachineDeps,
  config: LaunchConfig,
  machine: Machine,
  job: MessageView,
  known: { readonly rules?: Record<string, string>; readonly secrets?: JobSecretsFound } = {},
): Promise<Started> {
  const { ring0 } = deps;
  const marker = `${START_MARKER}${machine.generation}`;
  const failed = `${MACHINE_HOME}/${SETUP_FAILED_PATH}`;
  const claimedPid = `${MACHINE_HOME}/${CLAIMED_PID_PATH}`;
  const claimed = await runOn(
    ring0,
    machine.id,
    `mkdir -p ${MACHINE_HOME}/.kiln && if [ -s ${failed} ]; then printf 'failed: ' && head -c 300 ${failed}; elif [ -s ${claimedPid} ] && ! kill -0 "$(cat ${claimedPid})" 2> /dev/null; then echo died; elif mkdir ${marker} 2> /dev/null; then echo start; else echo started; fi`,
  );
  if (claimed.startsWith("failed: ")) return { failed: claimed.slice("failed: ".length).trim() };
  if (claimed === "died") return "died";
  if (claimed !== "start") return "running";
  try {
    const spec = decodeJob(job);
    const rules = known.rules ?? (await jobRulesSetting(deps, spec.repo));
    const secrets = known.secrets ?? (await jobSecrets(deps, spec));
    await ring0.writeFile(machine.id, {
      path: `${MACHINE_HOME}/${WORKER_SETTINGS_PATH}`,
      content: JSON.stringify({
        ...workerSettings(job.id, spec.harness, config, spec.repo, secrets.settings),
        ...(await trajectorySetting(deps, config, job.id, spec.repo)),
        ...rules,
      }),
      mode: 0o600,
    });
    await ring0.writeFile(machine.id, {
      path: `${MACHINE_HOME}/${START_SCRIPT_PATH}`,
      content: startScript(config.code, spec.harness),
      mode: 0o700,
    });
    await runOn(ring0, machine.id, START_COMMAND);
  } catch (error) {
    await ring0.exec(machine.id, { cmd: `rmdir ${marker}`, timeout_secs: 30 }).catch(() => undefined);
    throw error;
  }
  deps.log("machines.worker_started", { job: job.id, machine: machine.id });
  return "started";
}

/**
 * Wakes a job's hibernated machine, so it continues where it stopped, and starts its worker. ring0 counts a
 * machine's life from when it was created, so the machine gets a fresh one from now first. The machine keeps
 * the environment it was created with: a secret saved since isn't on it. Waking a machine another pass just
 * woke changes nothing, and the generation both read names one marker, so one worker starts.
 */
async function resumeMachine(deps: MachineDeps, config: LaunchConfig, machine: Machine, job: MessageView) {
  const now = (deps.now ?? Date.now)();
  const lived = Math.ceil((now - Date.parse(machine.createdAt)) / 1000);
  await deps.ring0.updateSandbox(machine.id, { hard_ttl_secs: lived + machineLifeSeconds(config) });
  const { generation } = await deps.ring0.wakeSandbox(machine.id);
  await deps.team.label(job.id, {
    set: { [RESUMED_AT_LABEL]: new Date(now).toISOString() },
    unset: [KEPT_UNTIL_LABEL],
  });
  deps.log("machines.resumed", { job: job.id, machine: machine.id, continuing: job.labels[RESUME_LABEL] });
  try {
    await startWorker(deps, config, { ...machine, state: "running", generation }, job);
  } catch (error) {
    deps.log("machines.start_deferred", { job: job.id, machine: machine.id, error: String(error) });
  }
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
 * Brings the machines in line with the jobs: a running machine for each ready or running job, within the
 * limit on jobs at once; a hibernated one for a paused job, or a failed one whose work is kept; none for
 * anything else, and one at most for a job. A ready job with a hibernated machine resumes on it. Once ring0
 * has no room for a machine, the pass asks it for no more: the jobs stay ready for the next.
 */
export async function reconcileMachines(deps: MachineDeps): Promise<ReconcileResult> {
  const { team, ring0, log, config } = deps;
  const now = (deps.now ?? Date.now)();
  const result: ReconcileResult = {
    launched: [],
    resumed: [],
    hibernated: [],
    deleted: [],
    failed: [],
    waiting: [],
    inferenceHeld: false,
    tokenHeld: false,
  };
  const [jobs, every] = await Promise.all([openJobs(team), jobMachines(ring0)]);
  const inferenceHeld = typeof config === "string" ? false : await holdForInference(deps, config, jobs, now);
  const tokenHeld = typeof config === "string" ? false : await holdForToken(deps, jobs);

  const machines: Machine[] = [];
  const taken = new Set<string>();
  for (const machine of every) {
    if (!isAlive(machine) || !taken.has(machine.job)) {
      if (isAlive(machine)) taken.add(machine.job);
      machines.push(machine);
      continue;
    }
    try {
      await ring0.destroySandbox(machine.id);
      result.deleted.push({ machine: machine.id, job: machine.job, why: "an earlier machine has its job" });
    } catch (error) {
      if (!isGone(error))
        log("machines.action_failed", { machine: machine.id, act: "delete", error: String(error) });
    }
  }

  const live: Machine[] = [];
  const kept = new Map<string, Machine>();
  for (const machine of machines) {
    const jobId = machine.job;
    let job: MessageView | undefined;
    try {
      job = jobs.get(jobId) ?? (await jobRoot(team, jobId));
    } catch (error) {
      log("machines.job_unreadable", { machine: machine.id, job: jobId, error: String(error) });
      if (machine.state === "hibernated") kept.set(jobId, machine);
      else live.push(machine);
      continue;
    }
    let action = disposition(machine, job, now, tokenHeld);
    try {
      if (
        job?.task?.state === "failed" &&
        job.labels[RESUME_LABEL] !== undefined &&
        !job.labels[KEPT_UNTIL_LABEL]
      ) {
        const until = new Date(now + keptMachineDays * 24 * 60 * 60_000).toISOString();
        await team.label(jobId, { set: { [KEPT_UNTIL_LABEL]: until } });
      }
      let said: string | undefined;
      let workerDied = false;
      if (action.act === "start" && job && typeof config !== "string") {
        const started = await startWorker(deps, config, machine, job);
        if (started === "died") {
          workerDied = true;
          action = { act: "delete", why: "its worker stopped mid-run", failedStart: true };
        } else if (typeof started === "object") {
          said = `setup failed: ${started.failed}`;
          action = { act: "delete", why: said, failedStart: true };
        }
      }
      if (action.act === "keep" || action.act === "start") {
        if (job?.task?.state === "claimed" && typeof config !== "string")
          await keepClearOfDeadline(deps, config, machine, now);
        if (machine.state === "hibernated") kept.set(jobId, machine);
        else live.push(machine);
      } else if (action.act === "hibernate") {
        await ring0.hibernateSandbox(machine.id);
        result.hibernated.push({ machine: machine.id, job: jobId, why: action.why });
        kept.set(jobId, { ...machine, state: "hibernated" });
      } else {
        if (action.failedStart && job && !said) {
          const tail = await readWorkerTail(ring0, machine);
          const diedMidRun = workerDied || Boolean(tail && logShowsClaim(tail));
          const parsed = tail ? (startError(tail) ?? rawDeathTail(tail)) : undefined;
          if (diedMidRun) {
            said = parsed ? `worker stopped mid-run: ${parsed}` : "worker stopped mid-run (no error logged)";
            if (tail) {
              const snippet = tail.length > DEATH_TAIL_CHARS ? tail.slice(-DEATH_TAIL_CHARS) : tail;
              await team
                .reply(
                  jobId,
                  `**Worker stopped mid-run** on ${machine.id} before settling.\n\n\`\`\`\n${snippet}\n\`\`\``,
                )
                .catch(() => {});
            }
          } else {
            said = parsed;
          }
        }
        await deleteMachine(ring0, machine.id);
        result.deleted.push({ machine: machine.id, job: jobId, why: action.why });
        if (job && job.labels[RESUME_LABEL] !== undefined) {
          await team.label(jobId, { unset: [RESUME_LABEL, KEPT_UNTIL_LABEL] });
        }
        if (action.failedStart && job) {
          const error = said ? startErrorLabel(said) : undefined;
          const failed = encodeFailedStarts({
            count: failedStartsOf(job.labels).count + 1,
            ...(error ? { error } : {}),
          });
          await team.label(jobId, { set: { [FAILED_STARTS_LABEL]: failed } });
          if (jobs.has(jobId))
            jobs.set(jobId, { ...job, labels: { ...job.labels, [FAILED_STARTS_LABEL]: failed } });
          log("machines.start_failed", { job: jobId, machine: machine.id, error: error ?? null });
        }
      }
    } catch (error) {
      if (!isGone(error)) {
        log("machines.action_failed", { machine: machine.id, act: action.act, error: String(error) });
        if (machine.state === "hibernated") kept.set(jobId, machine);
        else live.push(machine);
      }
    }
  }

  const covered = new Set(live.map((machine) => machine.job));
  const sortedReady = [...jobs.values()]
    .filter((job) => job.task?.state === "ready" && !covered.has(job.id))
    .sort((a, b) => compareQueuedJobs(a, b, (job) => kept.has((job as MessageView).id)));
  /*
   * Preserve kept-work priority and ordinary-job responsiveness: kept jobs first, then non-swarm jobs,
   * then swarm jobs interleaved round-robin across active swarms so no single swarm starves another.
   */
  const keptReady = sortedReady.filter((job) => kept.has(job.id));
  const ordinaryReady = sortedReady.filter((job) => !kept.has(job.id) && !job.labels[SWARM_LABEL]);
  const swarmBuckets = new Map<string, MessageView[]>();
  for (const job of sortedReady) {
    if (kept.has(job.id) || !job.labels[SWARM_LABEL]) continue;
    const key = job.labels[SWARM_LABEL];
    const bucket = swarmBuckets.get(key) ?? [];
    bucket.push(job);
    swarmBuckets.set(key, bucket);
  }
  const swarmReady: MessageView[] = [];
  for (let index = 0; ; index++) {
    let added = false;
    for (const bucket of swarmBuckets.values()) {
      const next = bucket[index];
      if (next) {
        swarmReady.push(next);
        added = true;
      }
    }
    if (!added) break;
  }
  const ready = [...keptReady, ...ordinaryReady, ...swarmReady];

  const liveJobInfo = (machine: Machine): { swarmId?: string; size: MachineSize; unitUsd?: number } => {
    const knownJob = jobs.get(machine.job);
    let swarmId: string | undefined;
    let unitUsd: number | undefined;
    let size: MachineSize = machine.size === "medium" ? "medium" : "small";
    if (knownJob) {
      try {
        const parsed = decodeJob(knownJob);
        swarmId = parsed.swarm;
        unitUsd = parsed.unitUsd;
        if (parsed.machine) size = parsed.machine;
      } catch {}
    }
    return { ...(swarmId ? { swarmId } : {}), size, ...(unitUsd !== undefined ? { unitUsd } : {}) };
  };
  const liveInfos = live.map(liveJobInfo);
  const swarmCache = new Map<string, SwarmView>();
  const refusedSizes = new Set<MachineSize>();
  const probedSizes = new Set<MachineSize>();
  const admittedOrdinary = new Set<string>();
  let liveCount = live.length;
  let planLimitHit = false;
  let capacityRetryAfterSecs: number | undefined;
  const heldSwarms = new Set<string>();
  const launchedSwarms = new Set<string>();

  type LiveInfo = { swarmId?: string; size: MachineSize; unitUsd?: number };
  interface AdmittedLaunch {
    readonly job: MessageView;
    readonly spec: JobSpec;
    readonly size: MachineSize;
    readonly hibernated: Machine | undefined;
    readonly info: LiveInfo;
  }
  type LaunchOutcome =
    | { readonly kind: "resumed" }
    | { readonly kind: "resume_gone" }
    | { readonly kind: "launched"; readonly machine: Machine }
    | { readonly kind: "failed" }
    | { readonly kind: "deferred" }
    | { readonly kind: "error"; readonly error: unknown };

  /*
   * Probe-first parallel fan-out: the first admitted launch of each machine size runs alone as a canary
   * so a Ring0 capacity/plan-limit refusal stops that size after 1 request. Once a size succeeds in this
   * pass, remaining admitted jobs launch concurrently in bursts so multi-unit swarms boot in seconds.
   */
  const LAUNCH_BURST_SIZE = 8;

  const executeAdmitted = async (item: AdmittedLaunch): Promise<LaunchOutcome> => {
    try {
      if (item.hibernated && typeof config !== "string") {
        try {
          await resumeMachine(deps, config, item.hibernated, item.job);
          return { kind: "resumed" };
        } catch (error) {
          if (!(error instanceof Ring0Error && WORK_GONE_STATUS.has(error.status))) throw error;
          log("machines.resume_failed", {
            job: item.job.id,
            machine: item.hibernated.id,
            error: String(error),
          });
          await ring0.destroySandbox(item.hibernated.id).catch(() => {});
          await team.label(item.job.id, { unset: [RESUME_LABEL, KEPT_UNTIL_LABEL, RESUMED_AT_LABEL] });
          return { kind: "resume_gone" };
        }
      }
      const { machine, failed } = await launchMachine(deps, item.job);
      if (machine) return { kind: "launched", machine };
      if (failed) return { kind: "failed" };
      return { kind: "deferred" };
    } catch (error) {
      return { kind: "error", error };
    }
  };

  for (let idx = 0; idx < ready.length; ) {
    const burst: AdmittedLaunch[] = [];
    while (idx < ready.length && burst.length < LAUNCH_BURST_SIZE) {
      const job = ready[idx];
      if (!job) break;
      const spec = decodeJob(job);
      const size: MachineSize = spec.machine ?? defaultMachine;
      const sizeBlocked = refusedSizes.has(size) || (size === "medium" && refusedSizes.has("small"));
      const ordinaryWaiting = ordinaryReady.some((candidate) => !admittedOrdinary.has(candidate.id));
      const swarmSlotCap =
        spec.swarm && ordinaryWaiting && maxRunningJobs > 1 ? maxRunningJobs - 1 : maxRunningJobs;
      const liveSwarmCount = liveInfos.filter((item) => Boolean(item.swarmId)).length;
      if (
        planLimitHit ||
        sizeBlocked ||
        tokenHeld ||
        (spec.harness === "claude" && inferenceHeld) ||
        liveCount >= maxRunningJobs ||
        (spec.swarm && liveSwarmCount >= swarmSlotCap)
      ) {
        if (spec.swarm && (planLimitHit || sizeBlocked)) heldSwarms.add(spec.swarm);
        result.waiting.push(job.id);
        idx++;
        continue;
      }
      if (spec.swarm) {
        const decision: SwarmAdmissionDecision = await admitSwarmJob(team, swarmCache, job, liveInfos);
        if (!decision.allow) {
          log(decision.parked ? "machines.swarm_parked" : "machines.swarm_deferred", {
            job: job.id,
            swarm: spec.swarm,
            reason: decision.reason,
          });
          if (decision.parked) await deps.onSwarmParked?.(spec.swarm).catch(() => {});
          result.waiting.push(job.id);
          idx++;
          continue;
        }
      }
      const needsProbe = !probedSizes.has(size);
      if (needsProbe && burst.length > 0) break;
      const info: LiveInfo = {
        ...(spec.swarm ? { swarmId: spec.swarm } : {}),
        size,
        ...(spec.unitUsd !== undefined ? { unitUsd: spec.unitUsd } : {}),
      };
      liveCount++;
      liveInfos.push(info);
      if (!spec.swarm) admittedOrdinary.add(job.id);
      burst.push({ job, spec, size, hibernated: kept.get(job.id), info });
      idx++;
      if (needsProbe) break;
    }

    if (burst.length === 0) continue;
    const outcomes = await Promise.all(burst.map(executeAdmitted));
    for (let b = 0; b < burst.length; b++) {
      const item = burst[b];
      const outcome = outcomes[b];
      if (!item || !outcome) continue;
      const releaseSlot = () => {
        liveCount = Math.max(0, liveCount - 1);
        const pos = liveInfos.indexOf(item.info);
        if (pos >= 0) liveInfos.splice(pos, 1);
      };
      if (outcome.kind === "resumed") {
        probedSizes.add(item.size);
        if (item.hibernated) live.push(item.hibernated);
        if (item.spec.swarm) launchedSwarms.add(item.spec.swarm);
        result.resumed.push(item.job.id);
      } else if (outcome.kind === "launched") {
        probedSizes.add(item.size);
        live.push(outcome.machine);
        if (item.spec.swarm) launchedSwarms.add(item.spec.swarm);
        result.launched.push(item.job.id);
      } else if (outcome.kind === "failed") {
        releaseSlot();
        result.failed.push(item.job.id);
      } else if (outcome.kind === "resume_gone" || outcome.kind === "deferred") {
        releaseSlot();
        result.waiting.push(item.job.id);
      } else {
        releaseSlot();
        const { error } = outcome;
        if (isPlanLimitRefusal(error)) {
          planLimitHit = true;
          const retrySecs = error instanceof Ring0Error ? (error.retryAfterSecs ?? 60) : 60;
          capacityRetryAfterSecs = Math.max(capacityRetryAfterSecs ?? 0, retrySecs);
          if (item.spec.swarm) heldSwarms.add(item.spec.swarm);
          log("machines.plan_limit_hit", {
            job: item.job.id,
            size: item.size,
            code: error instanceof Ring0Error ? error.code : undefined,
            retryAfterSecs: retrySecs,
            error: String(error),
          });
        } else if (isCapacityRefusal(error)) {
          refusedSizes.add(item.size);
          const retrySecs = error instanceof Ring0Error ? (error.retryAfterSecs ?? 60) : 60;
          capacityRetryAfterSecs = Math.max(capacityRetryAfterSecs ?? 0, retrySecs);
          if (item.spec.swarm) heldSwarms.add(item.spec.swarm);
          log("machines.capacity_refused", {
            job: item.job.id,
            size: item.size,
            code: error instanceof Ring0Error ? error.code : undefined,
            retryAfterSecs: retrySecs,
            error: String(error),
          });
        } else {
          log("machines.launch_failed", { job: item.job.id, error: String(error) });
        }
        result.waiting.push(item.job.id);
      }
    }
  }

  const capacityRefused = refusedSizes.size > 0;
  if (heldSwarms.size > 0 && deps.onSwarmHold) {
    const waitSecs = capacityRetryAfterSecs ?? 60;
    await deps
      .onSwarmHold([...heldSwarms], {
        kind: planLimitHit ? "plan_limit" : "capacity",
        until: new Date(now + waitSecs * 1000).toISOString(),
        message: planLimitHit
          ? "Ring0 plan concurrency or resource quota reached; waiting for running VMs to free slots."
          : "Ring0 cluster capacity is temporarily full; retrying automatically every minute.",
        attempts: 1,
      })
      .catch(() => {});
  }
  const clearedSwarms = [...launchedSwarms].filter((id) => !heldSwarms.has(id));
  if (clearedSwarms.length > 0 && deps.onSwarmClearHold) {
    await deps.onSwarmClearHold(clearedSwarms).catch(() => {});
  }

  return {
    ...result,
    inferenceHeld,
    tokenHeld,
    ...(capacityRefused ? { capacityRefused: true } : {}),
    ...(planLimitHit ? { planLimitHit: true } : {}),
    ...(capacityRetryAfterSecs !== undefined ? { capacityRetryAfterSecs } : {}),
  };
}

/** Deletes the machine a job's work is kept on, so its next run starts over from a fresh clone. */
export async function discardKeptMachine(
  deps: Pick<MachineDeps, "team" | "ring0">,
  jobId: string,
): Promise<boolean> {
  const machines = (await jobMachines(deps.ring0)).filter((machine) => machine.job === jobId);
  for (const machine of machines) await deleteMachine(deps.ring0, machine.id);
  await deps.team.label(jobId, { unset: [RESUME_LABEL, KEPT_UNTIL_LABEL] });
  return machines.length > 0;
}
