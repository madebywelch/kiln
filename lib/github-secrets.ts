/**
 * Copies a kiln secret into GitHub Actions, for a repo's deploy workflows,
 * without a model or a sandbox seeing it. kiln never reads a saved secret back,
 * so a copy is made while the value is in hand: the Slack form that saves a
 * secret also seals it with each target's public key, as GitHub requires, and
 * PUTs it, to the targets asked for with the secret and to every copy an
 * earlier save recorded. The agent does everything else on GitHub with `gh` in
 * its sandbox: environments and their protection rules, workflows, listing and
 * deleting GitHub secrets.
 */

import sodium from "libsodium-wrappers";
import type { DriveStore } from "./drive.ts";
import { readSecretLabels, updateSecretLabel } from "./secret-labels.ts";
import { environmentName, GROUP_PREFIX, type SecretGroup } from "./secrets.ts";

type Fetch = typeof fetch;

const API = "https://api.github.com";

/** Where a secret is copied in GitHub. */
export interface GitHubCopy {
  /** owner/name. */
  readonly repo: string;
  /** A GitHub environment; without one, a repository Actions secret. */
  readonly environment?: string;
  /** The secret's name in GitHub. */
  readonly name: string;
}

export class GitHubSecretError extends Error {}

/**
 * A secret's name in GitHub: its kiln name without the group's prefix. In GitHub, the environment
 * says how far a secret reaches, and a workflow reads the plain name its code expects.
 */
export const githubName = (name: string, group: SecretGroup): string =>
  name.slice(GROUP_PREFIX[group].length);

/** Why a name can't be a GitHub secret's, or null when it can. */
export function githubNameIssue(name: string): string | null {
  if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(name))
    return `${name || "an empty name"} can't be a GitHub secret's name: capitals, digits, and underscores, not starting with a digit`;
  if (name.startsWith("GITHUB_")) return `GitHub reserves names starting GITHUB_, so ${name} can't be one`;
  return null;
}

export const describeCopy = (copy: GitHubCopy): string =>
  `${copy.repo}${copy.environment ? `'s ${copy.environment} environment` : ""} as ${copy.name}`;

export const sameCopy = (a: GitHubCopy, b: GitHubCopy): boolean =>
  a.repo.toLowerCase() === b.repo.toLowerCase() &&
  (a.environment ?? "") === (b.environment ?? "") &&
  a.name === b.name;

/** The value sealed with a GitHub public key (libsodium's sealed box), base64, as GitHub's API takes it. */
export async function sealSecret(value: string, publicKey: string): Promise<string> {
  await sodium.ready;
  const key = sodium.from_base64(publicKey, sodium.base64_variants.ORIGINAL);
  return sodium.to_base64(
    sodium.crypto_box_seal(sodium.from_string(value), key),
    sodium.base64_variants.ORIGINAL,
  );
}

function failure(status: number, copy: GitHubCopy, message: string): string {
  const where = copy.environment ? `${copy.repo}'s ${copy.environment} environment` : copy.repo;
  if (status === 404)
    return copy.environment
      ? `${copy.repo} has no ${copy.environment} environment, or the agent's GitHub token can't see it. Create it first, with its protection rules: gh api -X PUT repos/${copy.repo}/environments/${copy.environment}`
      : `the agent's GitHub token can't see ${copy.repo}`;
  if (status === 401 || status === 403)
    return `the agent's GitHub token can't write secrets in ${where} (${status}): it needs Secrets read and write${copy.environment ? ", and Environments read and write" : ""}, on ${copy.repo}`;
  return `GitHub answered ${status} for ${where}: ${message.slice(0, 200)}`;
}

/** Creates or replaces one GitHub Actions secret. Throws GitHubSecretError with what to do. */
export async function putGitHubSecret(
  token: string,
  copy: GitHubCopy,
  value: string,
  fetchFn: Fetch = fetch,
): Promise<void> {
  const issue = githubNameIssue(copy.name);
  if (issue) throw new GitHubSecretError(issue);
  if (!/^[\w.-]+\/[\w.-]+$/.test(copy.repo)) throw new GitHubSecretError(`${copy.repo} isn't owner/name`);
  const base = copy.environment
    ? `/repos/${copy.repo}/environments/${encodeURIComponent(copy.environment)}/secrets`
    : `/repos/${copy.repo}/actions/secrets`;
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const response = await fetchFn(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "kiln",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.ok) return response.status === 204 || response.status === 201 ? undefined : response.json();
    let message = "";
    try {
      message = String(((await response.json()) as { message?: unknown }).message ?? "");
    } catch {}
    throw new GitHubSecretError(failure(response.status, copy, message));
  };
  const { key_id, key } = (await call("GET", `${base}/public-key`)) as { key_id: string; key: string };
  await call("PUT", `${base}/${copy.name}`, { encrypted_value: await sealSecret(value, key), key_id });
}

export interface CopyDeps {
  /** Where secret labels live; each copy is recorded on its secret's label. */
  readonly labels: DriveStore;
  /** The agent's GitHub token, used here in its own function and never in a sandbox. */
  readonly token: string | undefined;
  /** The GitHub repos (owner/name) of a kiln repo or project. */
  readonly githubRepos: (key: string) => readonly string[];
  readonly fetch?: Fetch;
}

/** A kiln secret: its repo or project, its group, and its name. */
export interface SecretRef {
  readonly repo: string;
  readonly group: SecretGroup;
  readonly name: string;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Why a secret can't go to this GitHub target, or null when it can. */
export function copyIssue(
  deps: Pick<CopyDeps, "token" | "githubRepos">,
  secret: Pick<SecretRef, "repo" | "group">,
  copy: GitHubCopy,
): string | null {
  if (!deps.token) return "the agent has no GitHub token (KILN_GH_TOKEN)";
  const repos = deps.githubRepos(secret.repo);
  if (!repos.some((repo) => repo.toLowerCase() === copy.repo.toLowerCase()))
    return `${copy.repo} isn't one of ${secret.repo}'s repos (${repos.join(", ") || "none"})`;
  if (secret.group !== "staging" && !copy.environment)
    return `${secret.group} secrets go only into a GitHub environment, whose protection rules say which branches and people can deploy with them`;
  return githubNameIssue(copy.name);
}

/**
 * Puts a secret's value, in hand from the form that just saved it, in GitHub Actions: in every copy an
 * earlier save recorded on its label, and in each of `add`, the targets asked for with the secret, recording
 * those that worked so the next save updates them too. Returns what happened, as a sentence for the thread
 * without the value, or undefined when the secret has no copies.
 */
export async function updateGitHubCopies(
  deps: CopyDeps,
  secret: SecretRef,
  value: string,
  add: readonly GitHubCopy[] = [],
): Promise<string | undefined> {
  const environment = environmentName(secret.repo, secret.group);
  const recorded = (await readSecretLabels(deps.labels))[environment]?.[secret.name]?.github ?? [];
  const asked = add.filter((copy) => !recorded.some((other) => sameCopy(other, copy)));
  if (recorded.length + asked.length === 0) return undefined;
  if (!deps.token) return "Not copied to GitHub: the agent has no GitHub token (KILN_GH_TOKEN).";
  const updated: string[] = [];
  const stale: string[] = [];
  const copied: GitHubCopy[] = [];
  const refused: string[] = [];
  for (const copy of recorded) {
    try {
      await putGitHubSecret(deps.token, copy, value, deps.fetch);
      updated.push(describeCopy(copy));
    } catch (error) {
      stale.push(`${describeCopy(copy)}: ${errorText(error)}`);
    }
  }
  for (const copy of asked) {
    try {
      const issue = copyIssue(deps, secret, copy);
      if (issue) throw new GitHubSecretError(issue);
      await putGitHubSecret(deps.token, copy, value, deps.fetch);
      copied.push(copy);
    } catch (error) {
      refused.push(`${describeCopy(copy)}: ${errorText(error)}`);
    }
  }
  if (copied.length > 0)
    await updateSecretLabel(deps.labels, environment, secret.name, (label) => ({
      ...(label ?? { description: "", savedBy: "", savedAt: "" }),
      github: [
        ...(label?.github ?? []).filter((other) => !copied.some((copy) => sameCopy(other, copy))),
        ...copied,
      ],
    }));
  return [
    copied.length ? `Copied to GitHub: ${copied.map(describeCopy).join("; ")}.` : "",
    refused.length ? `Not copied to GitHub: ${refused.join("; ")}.` : "",
    updated.length ? `Updated in GitHub: ${updated.join("; ")}.` : "",
    stale.length ? `Not updated in GitHub: ${stale.join("; ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
