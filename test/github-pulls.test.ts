import { describe, expect, it } from "vitest";
import type { ProjectRepo } from "../lib/deployment.ts";
import { openPullBranch, PullRequestError, pullRequestRepo, siblingPulls } from "../lib/github-pulls.ts";

const web = { key: "web", github: "acme/web", description: "the website" } satisfies ProjectRepo;
const api = {
  key: "api",
  github: "acme/api",
  baseBranch: "trunk",
  description: "the API",
} satisfies ProjectRepo;

const open = {
  state: "open",
  merged: false,
  head: { ref: "octo/fix-ci", sha: "a1b2c3d4", repo: { full_name: "acme/web" } },
  base: { ref: "main" },
};

/** A fetch that answers one pull request, recording what it was asked. */
function github(status: number, body: unknown) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string> });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { calls, fetchFn };
}

describe("openPullBranch", () => {
  it("returns an open pull request's branch and head, asked with the agent's token", async () => {
    const { calls, fetchFn } = github(200, open);
    await expect(openPullBranch("tok", web, 12, "continue", fetchFn)).resolves.toEqual({
      repo: "web",
      number: 12,
      branch: "octo/fix-ci",
      head: "a1b2c3d4",
    });
    expect(calls).toEqual([
      {
        url: "https://api.github.com/repos/acme/web/pulls/12",
        headers: expect.objectContaining({ authorization: "Bearer tok" }),
      },
    ]);
  });

  it("refuses without a token, before asking GitHub", async () => {
    const { calls, fetchFn } = github(200, open);
    await expect(openPullBranch(undefined, web, 12, "continue", fetchFn)).rejects.toThrow(/no GitHub token/);
    expect(calls).toEqual([]);
  });

  it.each([
    ["a missing pull request", 404, {}, /no pull request #12/],
    ["an error from GitHub", 502, {}, /answered 502/],
    ["a merged pull request", 200, { ...open, state: "closed", merged: true }, /is merged/],
    ["a closed pull request", 200, { ...open, state: "closed" }, /is closed/],
    [
      "a fork's pull request",
      200,
      { ...open, head: { ...open.head, repo: { full_name: "octo/web" } } },
      /fork/,
    ],
    ["a deleted fork's pull request", 200, { ...open, head: { ...open.head, repo: null } }, /fork/],
    ["a pull request with no head", 200, { state: "open" }, /no head branch/],
    ["the base branch", 200, { ...open, head: { ...open.head, ref: "main" } }, /base branch/],
  ])("refuses %s", async (_, status, body, error) => {
    const { fetchFn } = github(status, body);
    const refusal = openPullBranch("tok", web, 12, "continue", fetchFn);
    await expect(refusal).rejects.toThrow(PullRequestError);
    await expect(refusal).rejects.toThrow(error);
  });

  it.each([
    ["merged", { ...open, state: "closed", merged: true }, /start the job without stack_on/],
    ["closed", { ...open, state: "closed" }, /stack only on an open pull request/],
    ["a fork's", { ...open, head: { ...open.head, repo: { full_name: "octo/web" } } }, /can't stack on/],
    ["the base branch's", { ...open, head: { ...open.head, ref: "main" } }, /without stack_on/],
  ])("tells a stacking job what to do with a %s pull request", async (_, body, error) => {
    await expect(openPullBranch("tok", web, 12, "stack", github(200, body).fetchFn)).rejects.toThrow(error);
  });

  it("returns the same branch and head to stack on as to continue", async () => {
    await expect(openPullBranch("tok", web, 12, "stack", github(200, open).fetchFn)).resolves.toEqual({
      repo: "web",
      number: 12,
      branch: "octo/fix-ci",
      head: "a1b2c3d4",
    });
  });

  it("checks against the repo's own base branch", async () => {
    const onApi = { ...open, head: { ...open.head, ref: "trunk", repo: { full_name: "acme/api" } } };
    await expect(openPullBranch("tok", api, 3, "continue", github(200, onApi).fetchFn)).rejects.toThrow(
      /base branch/,
    );
    const onMain = { ...onApi, head: { ...onApi.head, ref: "main" } };
    await expect(
      openPullBranch("tok", api, 3, "continue", github(200, onMain).fetchFn),
    ).resolves.toMatchObject({
      branch: "main",
    });
  });
});

describe("pullRequestRepo", () => {
  it("takes a single repo's only repo, or the named one of a project's", () => {
    expect(pullRequestRepo([web], "change", undefined)).toBe(web);
    expect(pullRequestRepo([web, api], "change", "api")).toBe(api);
  });

  it("refuses an investigate job, an unnamed project repo, or one outside the project", () => {
    expect(() => pullRequestRepo([web], "investigate", undefined)).toThrow(
      /only a change job builds on a pull request/,
    );
    expect(() => pullRequestRepo([web, api], "change", undefined)).toThrow(/\(pull_request_repo\): web, api/);
    expect(() => pullRequestRepo([web], "change", "api")).toThrow(
      /isn't one of this project's repos \(web\)/,
    );
    expect(() => pullRequestRepo([], "change", undefined)).toThrow(PullRequestError);
  });
});

describe("siblingPulls", () => {
  const continued = { repo: "web", number: 12, branch: "octo/fix-ci", head: "a1b2c3d4" };
  const members = [web, api, { key: "docs", github: "acme/docs" }];

  it("finds the open pull requests from the same branch in the project's other repos", async () => {
    const asked: string[] = [];
    const fetchFn = (async (url: string) => {
      asked.push(url);
      return Response.json(url.includes("acme/api") ? [{ number: 35, head: { sha: "deadbeef" } }] : []);
    }) as typeof fetch;
    await expect(siblingPulls("tok", members, continued, fetchFn)).resolves.toEqual([
      { repo: "api", number: 35, head: "deadbeef" },
    ]);
    expect(asked).toEqual([
      "https://api.github.com/repos/acme/api/pulls?state=open&head=acme%3Aocto%2Ffix-ci&per_page=1",
      "https://api.github.com/repos/acme/docs/pulls?state=open&head=acme%3Aocto%2Ffix-ci&per_page=1",
    ]);
  });

  it("asks nothing without a token or other repos, and says when GitHub refuses", async () => {
    await expect(siblingPulls(undefined, members, continued, github(200, []).fetchFn)).resolves.toEqual([]);
    await expect(siblingPulls("tok", [web], continued, github(500, {}).fetchFn)).resolves.toEqual([]);
    await expect(siblingPulls("tok", members, continued, github(502, {}).fetchFn)).rejects.toThrow(
      /GitHub answered 502 looking for octo\/fix-ci in acme\/api/,
    );
  });
});
