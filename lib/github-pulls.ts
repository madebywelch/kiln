/**
 * An open pull request a change job builds on. Continuing one, the worker adds its commits to the pull
 * request's branch, so the same pull request stays open, with its CI history, review, labels, and draft or
 * ready state, instead of a new one replacing it. Stacking on one, the worker starts its own branch from the
 * pull request's and opens its pull request against it, so it shows only the job's own commits.
 */

import type { ProjectRepo } from "./deployment.ts";
import {
  type Activity,
  type Ci,
  type PullGitHub,
  type PullSnapshot,
  pullKey,
  type RestackOutcome,
} from "./pull-watch.ts";

export interface PullBranch {
  /** The repo's key in kiln.config.yaml. */
  readonly repo: string;
  readonly number: number;
  /** Its head branch: the one a continuing job pushes to, and the one a stacked job starts from. */
  readonly branch: string;
  /** Its head commit when the job was started: commits after it are the job's. */
  readonly head: string;
}

/** An open pull request in another of a project's repos, from the same branch as the one a job continues. */
export interface SiblingPull {
  /** The repo's key in kiln.config.yaml. */
  readonly repo: string;
  readonly number: number;
  /** Its head commit when the job was started: commits after it count as this job's work. */
  readonly head?: string | undefined;
}

/** What a job does with the pull request: adds to it, or stacks a pull request of its own on it. */
export type PullUse = "continue" | "stack";

export class PullRequestError extends Error {
  override readonly name = "PullRequestError";
}

interface PullResponse {
  state?: string;
  merged?: boolean;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string };
}

/**
 * The open pull request `number` on `github`, checked so a job can build on its branch: open, its branch in
 * the same repo (not a fork the token can't push to or base a pull request on), and not the repo's base branch.
 */
export async function openPullBranch(
  token: string | undefined,
  repo: { readonly key: string; readonly github: string; readonly baseBranch?: string | undefined },
  number: number,
  use: PullUse,
  fetchFn: typeof fetch = fetch,
): Promise<PullBranch> {
  if (!token)
    throw new PullRequestError(
      "no GitHub token on the agent's project (KILN_GH_TOKEN), so I can't read the pull request",
    );
  const response = await fetchFn(`https://api.github.com/repos/${repo.github}/pulls/${number}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (response.status === 404) throw new PullRequestError(`${repo.github} has no pull request #${number}`);
  if (!response.ok)
    throw new PullRequestError(`GitHub answered ${response.status} for ${repo.github}#${number}`);
  const pull = (await response.json()) as PullResponse;
  if (pull.state !== "open") {
    throw new PullRequestError(
      `${repo.github}#${number} is ${pull.merged ? "merged" : "closed"}; ${
        use === "continue"
          ? "continue only an open pull request, or start a new job"
          : pull.merged
            ? "its work is on the base branch now, so start the job without stack_on"
            : "stack only on an open pull request"
      }`,
    );
  }
  const branch = pull.head?.ref;
  const head = pull.head?.sha;
  if (!branch || !head) throw new PullRequestError(`GitHub gave no head branch for ${repo.github}#${number}`);
  if (pull.head?.repo?.full_name !== repo.github) {
    throw new PullRequestError(
      `${repo.github}#${number} comes from another repo (a fork), which jobs can't ${use === "continue" ? "push to" : "stack on"}`,
    );
  }
  if (branch === (repo.baseBranch ?? "main")) {
    throw new PullRequestError(
      `${repo.github}#${number} is from ${branch}, the base branch; ${use === "continue" ? "jobs never push to it" : "start the job without stack_on"}`,
    );
  }
  return { repo: repo.key, number, branch, head };
}

/**
 * The open pull requests from `continued`'s branch in a project's other repos. A project job uses one branch
 * name in every repo it changes, so the pull requests it opened together share it, and a job continuing one
 * of them checks out that branch in every repo where it exists and adds to each pull request.
 */
export async function siblingPulls(
  token: string | undefined,
  members: readonly { readonly key: string; readonly github: string }[],
  continued: PullBranch,
  fetchFn: typeof fetch = fetch,
): Promise<SiblingPull[]> {
  if (!token) return [];
  const found: SiblingPull[] = [];
  for (const member of members) {
    if (member.key === continued.repo) continue;
    const owner = member.github.split("/")[0] ?? "";
    const query = new URLSearchParams({ state: "open", head: `${owner}:${continued.branch}`, per_page: "1" });
    const response = await fetchFn(`https://api.github.com/repos/${member.github}/pulls?${query}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!response.ok)
      throw new PullRequestError(
        `GitHub answered ${response.status} looking for ${continued.branch} in ${member.github}`,
      );
    const [pull] = (await response.json()) as { number?: number; head?: { sha?: string } }[];
    if (typeof pull?.number === "number") {
      const head = typeof pull.head?.sha === "string" && pull.head.sha ? pull.head.sha : undefined;
      found.push({ repo: member.key, number: pull.number, ...(head ? { head } : {}) });
    }
  }
  return found;
}

/** The repo a pull request a job builds on is in: the only one, or the named one of a project's. */
export function pullRequestRepo(
  members: readonly ProjectRepo[],
  kind: string,
  named: string | undefined,
): ProjectRepo {
  if (kind !== "change") throw new PullRequestError("only a change job builds on a pull request");
  if (named) {
    const member = members.find((candidate) => candidate.key === named);
    if (!member)
      throw new PullRequestError(
        `${named} isn't one of this project's repos (${members.map((m) => m.key).join(", ")})`,
      );
    return member;
  }
  const [only, ...others] = members;
  if (!only || others.length > 0)
    throw new PullRequestError(
      `say which repo the pull request is on (pull_request_repo): ${members.map((m) => m.key).join(", ")}`,
    );
  return only;
}

/**
 * What the pull request watcher (lib/pull-watch.ts) asks GitHub: every watched pull request in one GraphQL
 * request per batch, and, to restack one, a retarget and GitHub's own "update branch".
 */

const PULL_FIELDS = `
  state merged isDraft mergeable headRefName headRefOid baseRefName
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion }
    ... on StatusContext { context state }
  } } } } } }
  reviews(last: 20) { nodes { author { login __typename } state body submittedAt url
    comments(first: 10) { nodes { path body } } } }
  comments(last: 20) { nodes { author { login __typename } body createdAt url } }`;

/** Pull requests per GraphQL request: each costs a little of GitHub's query budget. */
const PULLS_PER_QUERY = 20;

interface Author {
  login?: string;
  __typename?: string;
}
interface PullNode {
  state?: string;
  merged?: boolean;
  isDraft?: boolean;
  mergeable?: string;
  headRefName?: string;
  headRefOid?: string;
  baseRefName?: string;
  commits?: {
    nodes?: {
      commit?: {
        statusCheckRollup?: {
          contexts?: {
            nodes?: {
              __typename?: string;
              name?: string;
              status?: string;
              conclusion?: string | null;
              context?: string;
              state?: string;
            }[];
          };
        } | null;
      };
    }[];
  };
  reviews?: {
    nodes?: {
      author?: Author | null;
      state?: string;
      body?: string;
      submittedAt?: string | null;
      url?: string;
      comments?: { nodes?: { path?: string; body?: string }[] };
    }[];
  };
  comments?: { nodes?: { author?: Author | null; body?: string; createdAt?: string; url?: string }[] };
}

const FAILED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"]);
const isPerson = (author: Author | null | undefined): author is Author & { login: string } =>
  !!author?.login && author.__typename !== "Bot" && !author.login.endsWith("[bot]");
const REVIEW_WORDS: Readonly<Record<string, string>> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "requested changes",
  COMMENTED: "reviewed",
  DISMISSED: "reviewed (since dismissed)",
};

/** A pull request as the watcher sees it, from GitHub's GraphQL answer. */
export function pullSnapshot(github: string, number: number, node: PullNode): PullSnapshot {
  const checks = node.commits?.nodes?.at(-1)?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  const failing: string[] = [];
  let pending = false;
  for (const check of checks) {
    if (check.__typename === "CheckRun") {
      if (check.status !== "COMPLETED") pending = true;
      else if (FAILED_CONCLUSIONS.has(check.conclusion ?? "")) failing.push(check.name ?? "a check");
    } else if (check.__typename === "StatusContext") {
      if (check.state === "PENDING" || check.state === "EXPECTED") pending = true;
      else if (check.state === "FAILURE" || check.state === "ERROR")
        failing.push(check.context ?? "a status");
    }
  }
  const ci: Ci = failing.length ? "failed" : pending ? "pending" : checks.length ? "passed" : "none";
  const activity: Activity[] = [];
  for (const review of node.reviews?.nodes ?? []) {
    if (!isPerson(review.author) || !review.submittedAt || !REVIEW_WORDS[review.state ?? ""]) continue;
    const inline = (review.comments?.nodes ?? [])
      .filter((c) => c.body?.trim())
      .map((c) => `${c.path ? `${c.path}: ` : ""}${c.body?.trim()}`);
    activity.push({
      at: review.submittedAt,
      author: review.author.login,
      what: REVIEW_WORDS[review.state ?? ""] as string,
      body: [review.body?.trim() ?? "", ...inline].filter(Boolean).join("\n"),
      ...(review.url ? { url: review.url } : {}),
    });
  }
  for (const comment of node.comments?.nodes ?? []) {
    if (!isPerson(comment.author) || !comment.createdAt) continue;
    activity.push({
      at: comment.createdAt,
      author: comment.author.login,
      what: "commented",
      body: comment.body?.trim() ?? "",
      ...(comment.url ? { url: comment.url } : {}),
    });
  }
  activity.sort((a, b) => a.at.localeCompare(b.at));
  return {
    github,
    number,
    state: node.merged ? "merged" : node.state === "OPEN" ? "open" : "closed",
    draft: node.isDraft === true,
    head: node.headRefOid ?? "",
    headBranch: node.headRefName ?? "",
    base: node.baseRefName ?? "",
    ci,
    failing,
    conflict: node.mergeable === "CONFLICTING" ? true : node.mergeable === "MERGEABLE" ? false : undefined,
    activity,
  };
}

/** The watcher's GitHub, on the agent's token. */
export function githubForWatch(token: string, fetchFn: typeof fetch = fetch): PullGitHub {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" };
  return {
    async pulls(pulls) {
      const out = new Map<string, PullSnapshot | null>();
      for (let start = 0; start < pulls.length; start += PULLS_PER_QUERY) {
        const batch = pulls.slice(start, start + PULLS_PER_QUERY);
        const variables: Record<string, string | number> = {};
        const params: string[] = [];
        const fields = batch.map((pull, i) => {
          const [owner, name] = pull.github.split("/");
          variables[`o${i}`] = owner ?? "";
          variables[`r${i}`] = name ?? "";
          variables[`n${i}`] = pull.number;
          params.push(`$o${i}: String!, $r${i}: String!, $n${i}: Int!`);
          return `p${i}: repository(owner: $o${i}, name: $r${i}) { pullRequest(number: $n${i}) { ${PULL_FIELDS} } }`;
        });
        const response = await fetchFn("https://api.github.com/graphql", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ query: `query(${params.join(", ")}) { ${fields.join("\n")} }`, variables }),
        });
        if (!response.ok) throw new PullRequestError(`GitHub's GraphQL API answered ${response.status}`);
        const { data, errors = [] } = (await response.json()) as {
          data?: Record<string, { pullRequest?: PullNode | null } | null> | null;
          errors?: { type?: string; message?: string }[];
        };
        const said = (list: typeof errors) =>
          [...new Set(list.map((e) => e.message ?? e.type ?? "?"))].join("; ");
        if (!data) throw new PullRequestError(`GitHub's GraphQL API answered without data: ${said(errors)}`);
        const refused = errors.filter((error) => error.type !== "NOT_FOUND");
        if (refused.length)
          throw new PullRequestError(`GitHub's GraphQL API refused part of the look: ${said(refused)}`);
        batch.forEach((pull, i) => {
          const node = data[`p${i}`]?.pullRequest;
          out.set(pullKey(pull), node ? pullSnapshot(pull.github, pull.number, node) : null);
        });
      }
      return out;
    },
    async restack(pull, base): Promise<RestackOutcome> {
      const url = `https://api.github.com/repos/${pull.github}/pulls/${pull.number}`;
      const retarget = await fetchFn(url, { method: "PATCH", headers, body: JSON.stringify({ base }) });
      if (!retarget.ok)
        throw new PullRequestError(
          `GitHub answered ${retarget.status} retargeting ${pullKey(pull)} to ${base}`,
        );
      const update = await fetchFn(`${url}/update-branch`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ expected_head_sha: pull.head }),
      });
      if (update.ok) return { kind: "moved" };
      const { message } = (await update.json().catch(() => ({}))) as { message?: string };
      if (update.status === 422 && /conflict/i.test(message ?? "")) return { kind: "conflict" };
      return { kind: "refused", why: `GitHub answered ${update.status}${message ? `: ${message}` : ""}` };
    },
  };
}
