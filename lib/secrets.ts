/**
 * A repo's or project's secrets live in ring0 environments, one per group: how
 * far its secrets reach. A job names the group it needs (`none` by default)
 * and its machine is created in that group's environment, so it sees that
 * group's secrets and no other group's or project's. Values go from a person,
 * through code, into ring0, and never come back: kiln reads names only, and a
 * value never passes through a model, a log, or the board.
 */

import { RING0_REDACTED, type Ring0Client } from "./ring0.ts";

/** What kiln asks of ring0 to keep secrets. */
export type SecretStore = Pick<Ring0Client, "getEnvironment" | "putEnvironment">;

/** How far a group's secrets reach. A secret's name says what it is; its group says where. */
export const SECRET_GROUPS = ["staging", "production-read", "production-write"] as const;
export type SecretGroup = (typeof SECRET_GROUPS)[number];
/** What a job gets: no secrets, or one group's. */
export const JOB_SECRETS = ["none", ...SECRET_GROUPS] as const;
export type JobSecrets = (typeof JOB_SECRETS)[number];

/** What each group holds, for the agent's tools and the forms people save secrets in. */
export const GROUP_MEANING: Readonly<Record<SecretGroup, string>> = {
  staging:
    "staging and development: test databases, sandbox and staging API keys, keys that only spend money",
  "production-read":
    "production, read only: read-only database logins, read-only API keys, billing and analytics reads",
  "production-write":
    "production, able to change it: write database logins, deploy tokens, cluster credentials, admin API keys",
};

/**
 * The ring0 environment a project's group lives in. A key is letters, digits, `.`, `-` and `_`, and short
 * enough that the name fits what ring0 takes with its group whole (MAX_PROJECT_KEY in lib/deployment.ts).
 */
export function environmentName(repoKey: string, group: SecretGroup): string {
  return `kiln-${repoKey}-${group}`;
}

/**
 * Names a repo secret may not take: the worker's own settings, ring0's own runtime variables, and the
 * variables that change how programs run. Names starting MCP_ are the every-job servers' secrets, which
 * the worker keeps from the coding CLI.
 */
const RESERVED = new Set([
  "AI_GATEWAY_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "BOARD_PROFILE",
  "BOARD_TOKEN",
  "BOARD_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "HARNESS_GH_TOKEN",
  "HOME",
  "INFERENCE_API_KEY",
  "INFERENCE_BASE_URL",
  "JOB_TIMEOUT_MINUTES",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "LOGNAME",
  "NODE_OPTIONS",
  "PATH",
  "RING0_API_KEY",
  "RING0_API_URL",
  "RING0_EDGE_URL",
  "RING0_ENV",
  "RING0_NODE_ID",
  "RING0_REGION",
  "RING0_SANDBOX_ID",
  "SHELL",
  "USER",
  "VERCEL_ORG_ID",
  "VERCEL_TOKEN",
  "WORK_DIR",
  "WORKER_HARNESS",
]);
const RESERVED_PREFIXES = ["KILN_", "GIT_", "MCP_"];

/**
 * Each group's name prefix. A production secret's name says so, so the repo's own code, which reads
 * plain names such as DATABASE_URL, never picks one up by accident: a job passes it on purpose, to
 * the one step that needs it. Staging names are plain, for the code and its tests to read as they are.
 */
export const GROUP_PREFIX: Readonly<Record<SecretGroup, string>> = {
  staging: "",
  "production-read": "PROD_READ_",
  "production-write": "PROD_WRITE_",
};

/** The group a secret's name puts it in: its prefix, or staging for a plain name. */
export function groupOfSecret(name: string): SecretGroup {
  if (name.startsWith(GROUP_PREFIX["production-write"])) return "production-write";
  if (name.startsWith(GROUP_PREFIX["production-read"])) return "production-read";
  return "staging";
}

/** Words that say where a secret reaches, which only a group's prefix may say. */
const WHERE_WORDS = new Set([
  "DEV",
  "DEVELOPMENT",
  "STAGE",
  "STAGING",
  "STG",
  "PROD",
  "PRODUCTION",
  "PRD",
  "READ",
  "READONLY",
  "RO",
  "WRITE",
  "RW",
]);

/** Why a name can't be a secret in this group, or null when it can. */
export function secretNameIssue(name: string, group: SecretGroup): string | null {
  if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) {
    return "use capital letters, digits, and underscores, starting with a letter, like LINEAR_API_KEY";
  }
  if (RESERVED.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return `${name} is reserved for kiln's workers`;
  }
  const prefix = GROUP_PREFIX[group];
  const named = SECRET_GROUPS.find((other) => GROUP_PREFIX[other] && name.startsWith(GROUP_PREFIX[other]));
  const what = named ? name.slice(GROUP_PREFIX[named].length) : name;
  const where = what
    .split("_")
    .filter((word) => WHERE_WORDS.has(word) && word !== "READ" && word !== "WRITE");
  if (named === group && what && where.length === 0) return null;
  if (!named && !prefix && where.length === 0) return null;
  const plain = what
    .split("_")
    .filter((word) => !where.includes(word))
    .join("_");
  const rule = prefix
    ? `a ${group} secret's name is ${prefix} and then what it is`
    : `a ${group} secret's name says only what it is`;
  return plain ? `${rule}, so ${prefix}${plain}` : rule;
}

export class SecretError extends Error {
  override readonly name = "SecretError";
}

/** The names in an environment, sorted, or undefined when there is no such environment. Never the values. */
async function namesIn(ring0: SecretStore, environment: string): Promise<string[] | undefined> {
  const found = await ring0.getEnvironment(environment);
  return found ? Object.keys(found.env_vars).sort() : undefined;
}

/**
 * Writes an environment's whole set of variables, as ring0 takes it: every name it keeps, with
 * RING0_REDACTED for the stored value, and the one that changes. So a value kiln wrote never comes back
 * to it, and two saves to one group at the same instant can lose one of them.
 */
async function writeNames(
  ring0: SecretStore,
  environment: string,
  keep: readonly string[],
  set: Readonly<Record<string, string>> = {},
): Promise<void> {
  await ring0.putEnvironment(environment, {
    env_vars: { ...Object.fromEntries(keep.map((name) => [name, RING0_REDACTED])), ...set },
  });
}

/**
 * The environment a job's machine is created in, with the names of the secrets it holds. Undefined for a
 * machine created in none: a job with no secrets, or one whose group no secret was ever saved to, which has
 * no environment yet. A launch never creates one: only a save writes an environment, so a launch can't
 * write over a save made at the same moment.
 */
export async function jobEnvironment(
  ring0: SecretStore,
  repoKey: string,
  secrets: JobSecrets,
): Promise<{ readonly name: string; readonly secrets: string[] } | undefined> {
  if (secrets === "none") return undefined;
  const name = environmentName(repoKey, secrets);
  const names = await namesIn(ring0, name);
  return names ? { name, secrets: names } : undefined;
}

export async function setSecret(
  ring0: SecretStore,
  repoKey: string,
  group: SecretGroup,
  name: string,
  value: string,
): Promise<void> {
  const issue = secretNameIssue(name, group);
  if (issue) throw new SecretError(issue);
  if (value.length === 0) throw new SecretError("the value is empty");
  if (/[\r\n]/.test(value)) throw new SecretError("the value must be one line");
  if (value === RING0_REDACTED) throw new SecretError(`the value can't be ${RING0_REDACTED}`);
  const environment = environmentName(repoKey, group);
  const names = (await namesIn(ring0, environment)) ?? [];
  await writeNames(
    ring0,
    environment,
    names.filter((other) => other !== name),
    { [name]: value },
  );
}

/** Deletes a secret from a group. False when the group had no such secret. */
export async function deleteSecret(
  ring0: SecretStore,
  repoKey: string,
  group: SecretGroup,
  name: string,
): Promise<boolean> {
  const environment = environmentName(repoKey, group);
  const names = (await namesIn(ring0, environment)) ?? [];
  if (!names.includes(name)) return false;
  await writeNames(
    ring0,
    environment,
    names.filter((other) => other !== name),
  );
  return true;
}

/** The names of a group's secrets, or of none for a job without secrets. Never the values. */
export async function secretNames(
  ring0: SecretStore,
  repoKey: string,
  secrets: JobSecrets,
): Promise<string[]> {
  if (secrets === "none") return [];
  return (await namesIn(ring0, environmentName(repoKey, secrets))) ?? [];
}

/** The names in every group of a repo or project. */
export async function secretNamesByGroup(
  ring0: SecretStore,
  repoKey: string,
): Promise<Record<SecretGroup, string[]>> {
  const names = (group: SecretGroup) => secretNames(ring0, repoKey, group);
  const [staging, read, write] = await Promise.all([
    names("staging"),
    names("production-read"),
    names("production-write"),
  ]);
  return { staging, "production-read": read, "production-write": write };
}
