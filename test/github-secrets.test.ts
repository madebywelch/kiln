import sodium from "libsodium-wrappers";
import { beforeEach, describe, expect, it } from "vitest";
import { memoryDrive } from "../lib/drive.ts";
import {
  type CopyDeps,
  copyIssue,
  githubName,
  githubNameIssue,
  putGitHubSecret,
  updateGitHubCopies,
} from "../lib/github-secrets.ts";
import { labelSecret, readSecretLabels } from "../lib/secret-labels.ts";

/** GitHub's secrets API: hands out a real public key and opens what it is sent, as GitHub would. */
class FakeGitHub {
  readonly secrets = new Map<string, string>();
  readonly environments = new Set(["acme/web/production"]);
  readonly requests: { method: string; path: string; authorization: string | null }[] = [];
  status: number | null = null;
  #keys: { readonly publicKey: Uint8Array; readonly privateKey: Uint8Array } | undefined;

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    await sodium.ready;
    this.#keys ??= sodium.crypto_box_keypair();
    const keys = this.#keys;
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const authorization = new Headers(init?.headers).get("authorization");
    this.requests.push({ method, path: url.pathname, authorization });
    if (this.status)
      return Response.json({ message: "Resource not accessible by integration" }, { status: this.status });
    const match =
      /^\/repos\/([^/]+\/[^/]+)\/(?:environments\/([^/]+)\/secrets|actions\/secrets)\/([^/]+)$/.exec(
        url.pathname,
      );
    if (!match) return Response.json({ message: "Not Found" }, { status: 404 });
    const [, repo, environment, name] = match;
    if (environment && !this.environments.has(`${repo}/${decodeURIComponent(environment)}`))
      return Response.json({ message: "Not Found" }, { status: 404 });
    if (method === "GET" && name === "public-key")
      return Response.json({
        key_id: "key-1",
        key: sodium.to_base64(keys.publicKey, sodium.base64_variants.ORIGINAL),
      });
    if (method === "PUT") {
      const body = JSON.parse(String(init?.body)) as { encrypted_value: string; key_id: string };
      if (body.key_id !== "key-1") return Response.json({ message: "bad key" }, { status: 422 });
      const sealed = sodium.from_base64(body.encrypted_value, sodium.base64_variants.ORIGINAL);
      const value = sodium.to_string(sodium.crypto_box_seal_open(sealed, keys.publicKey, keys.privateKey));
      this.secrets.set(`${repo}${environment ? `/${environment}` : ""}:${name}`, value);
      return new Response(null, { status: 201 });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  }) as typeof fetch;
}

let github: FakeGitHub;
let deps: CopyDeps;

beforeEach(() => {
  github = new FakeGitHub();
  deps = {
    labels: memoryDrive(),
    token: "ghp_agent",
    githubRepos: (key) => (key === "web" ? ["acme/web", "acme/api"] : []),
    fetch: github.fetch,
  };
});

describe("putGitHubSecret", () => {
  it("seals the value with the repo's key, so GitHub opens exactly what was saved", async () => {
    await putGitHubSecret(
      "ghp_agent",
      { repo: "acme/web", name: "FLY_API_TOKEN" },
      "fly v1 tok,en",
      github.fetch,
    );
    await putGitHubSecret(
      "ghp_agent",
      { repo: "acme/web", environment: "production", name: "FLY_API_TOKEN" },
      "prod-token",
      github.fetch,
    );
    expect(github.secrets.get("acme/web:FLY_API_TOKEN")).toBe("fly v1 tok,en");
    expect(github.secrets.get("acme/web/production:FLY_API_TOKEN")).toBe("prod-token");
    expect(github.requests.every((r) => r.authorization === "Bearer ghp_agent")).toBe(true);
    expect(github.requests.map((r) => `${r.method} ${r.path}`)).toContain(
      "PUT /repos/acme/web/environments/production/secrets/FLY_API_TOKEN",
    );
  });

  it("says to create a missing environment instead of creating one without protection rules", async () => {
    await expect(
      putGitHubSecret("t", { repo: "acme/web", environment: "staging", name: "KEY" }, "v", github.fetch),
    ).rejects.toThrow(
      "acme/web has no staging environment, or the agent's GitHub token can't see it. Create it first",
    );
    expect(github.requests.some((r) => r.method === "PUT")).toBe(false);
  });

  it("names the permissions the token lacks", async () => {
    github.status = 403;
    await expect(
      putGitHubSecret("t", { repo: "acme/web", environment: "production", name: "KEY" }, "v", github.fetch),
    ).rejects.toThrow(/needs Secrets read and write, and Environments read and write, on acme\/web/);
  });
});

describe("GitHub names", () => {
  it("drops the group's prefix, which a GitHub environment says instead", () => {
    expect(githubName("PROD_WRITE_FLY_API_TOKEN", "production-write")).toBe("FLY_API_TOKEN");
    expect(githubName("PROD_READ_DATABASE_URL", "production-read")).toBe("DATABASE_URL");
    expect(githubName("RETELL_API_KEY", "staging")).toBe("RETELL_API_KEY");
  });

  it("refuses names GitHub won't take", () => {
    expect(githubNameIssue("FLY_API_TOKEN")).toBeNull();
    expect(githubNameIssue("GITHUB_TOKEN")).toMatch(/reserves/);
    expect(githubNameIssue("1KEY")).toMatch(/capitals/);
  });
});

describe("copyIssue", () => {
  const secret = { repo: "web", group: "production-write" as const };
  const copy = { repo: "acme/web", environment: "production", name: "FLY_API_TOKEN" };

  it("refuses another repo, a reserved name, and a missing token", () => {
    expect(copyIssue(deps, secret, { ...copy, repo: "evil/repo" })).toBe(
      "evil/repo isn't one of web's repos (acme/web, acme/api)",
    );
    expect(copyIssue(deps, secret, { ...copy, name: "GITHUB_X" })).toMatch(/reserves/);
    expect(copyIssue({ ...deps, token: undefined }, secret, copy)).toMatch(/no GitHub token/);
  });

  it("allows a project's own repo, and production only into an environment", () => {
    expect(copyIssue(deps, secret, copy)).toBeNull();
    expect(copyIssue(deps, secret, { ...copy, repo: "ACME/API" })).toBeNull();
    expect(copyIssue(deps, secret, { repo: "acme/web", name: "FLY_API_TOKEN" })).toMatch(
      /only into a GitHub environment/,
    );
    expect(copyIssue(deps, { ...secret, group: "staging" }, { repo: "acme/web", name: "KEY" })).toBeNull();
  });
});

describe("updateGitHubCopies", () => {
  const secret = { repo: "web", group: "production-write" as const, name: "PROD_WRITE_FLY_API_TOKEN" };
  const production = { repo: "acme/web", environment: "production", name: "FLY_API_TOKEN" };
  const recorded = async () =>
    (await readSecretLabels(deps.labels))["kiln-web-production-write"]?.PROD_WRITE_FLY_API_TOKEN?.github;

  it("says nothing, and asks GitHub nothing, for a secret with no copies", async () => {
    expect(await updateGitHubCopies(deps, secret, "fly-token-value")).toBeUndefined();
    expect(github.requests).toEqual([]);
  });

  it("copies nothing to a target that isn't allowed, records nothing, and says why without the value", async () => {
    const said = await updateGitHubCopies(deps, secret, "fly-token-value", [
      { repo: "evil/repo", environment: "production", name: "FLY_API_TOKEN" },
      { repo: "acme/web", name: "FLY_API_TOKEN" },
    ]);
    expect(said).toBe(
      "Not copied to GitHub: evil/repo's production environment as FLY_API_TOKEN: evil/repo isn't one of web's repos (acme/web, acme/api); acme/web as FLY_API_TOKEN: production-write secrets go only into a GitHub environment, whose protection rules say which branches and people can deploy with them.",
    );
    expect(github.requests).toEqual([]);
    expect(await recorded()).toBeUndefined();
  });

  it("records no copy GitHub refused, so a later save doesn't keep trying it", async () => {
    const said = await updateGitHubCopies(deps, secret, "fly-token-value", [
      { repo: "acme/web", environment: "preview", name: "FLY_API_TOKEN" },
    ]);
    expect(said).toMatch(
      /^Not copied to GitHub: acme\/web's preview environment as FLY_API_TOKEN: acme\/web has no preview environment/,
    );
    expect(said).not.toContain("fly-token-value");
    expect(await recorded()).toBeUndefined();
  });

  it("says a missing token stopped the copy", async () => {
    expect(await updateGitHubCopies({ ...deps, token: undefined }, secret, "v", [production])).toBe(
      "Not copied to GitHub: the agent has no GitHub token (KILN_GH_TOKEN).",
    );
  });

  it("seals the value in hand into each target asked for, records each once, and never says the value", async () => {
    const value = "FlyV1 fm2_lJPE?a=1&b=2";
    const said = await updateGitHubCopies(deps, secret, value, [production]);
    expect(said).toBe("Copied to GitHub: acme/web's production environment as FLY_API_TOKEN.");
    expect(github.secrets.get("acme/web/production:FLY_API_TOKEN")).toBe(value);
    expect(await recorded()).toEqual([production]);
    expect(await updateGitHubCopies(deps, secret, value, [production])).toBe(
      "Updated in GitHub: acme/web's production environment as FLY_API_TOKEN.",
    );
    expect(await recorded()).toEqual([production]);
  });

  it("keeps what a label already says when it records a copy", async () => {
    const label = { description: "Fly deploy token", savedBy: "U1", savedAt: "2026-12-01T00:00:00Z" };
    await labelSecret(deps.labels, "kiln-web-production-write", "PROD_WRITE_FLY_API_TOKEN", label);
    await updateGitHubCopies(deps, secret, "fly-token-value", [production]);
    expect(
      (await readSecretLabels(deps.labels))["kiln-web-production-write"]?.PROD_WRITE_FLY_API_TOKEN,
    ).toEqual({ ...label, github: [production] });
  });

  it("puts a value saved again into every recorded copy, and names the ones GitHub refused", async () => {
    await updateGitHubCopies(deps, secret, "old-token-value", [production]);
    expect(await updateGitHubCopies(deps, secret, "new-token")).toBe(
      "Updated in GitHub: acme/web's production environment as FLY_API_TOKEN.",
    );
    expect(github.secrets.get("acme/web/production:FLY_API_TOKEN")).toBe("new-token");
    github.status = 403;
    expect(await updateGitHubCopies(deps, secret, "newer")).toMatch(
      /^Not updated in GitHub: acme\/web's production environment as FLY_API_TOKEN: the agent's GitHub token/,
    );
    expect(await recorded()).toEqual([production]);
  });
});
