import { beforeEach, describe, expect, it } from "vitest";
import { memoryDrive } from "../lib/drive.ts";
import { createRing0Client, RING0_REDACTED, type Ring0Client } from "../lib/ring0.ts";
import { daysUntil, expiryIssue, labelSecret, readSecretLabels } from "../lib/secret-labels.ts";
import {
  deleteSecret,
  environmentName,
  jobEnvironment,
  secretNameIssue,
  secretNames,
  secretNamesByGroup,
  setSecret,
} from "../lib/secrets.ts";
import { FakeRing0 } from "./fixtures/fake-ring0.ts";

let fake: FakeRing0;
let ring0: Ring0Client;

beforeEach(() => {
  fake = new FakeRing0();
  ring0 = createRing0Client({ apiKey: "ring0_test", fetch: fake.fetch, retryAttempts: 1 });
});

/** Every environment body kiln sent ring0, as JSON: what a value must never be in unless it is being saved. */
const written = () =>
  fake.requests.filter((request) => request.method === "PUT").map((request) => JSON.stringify(request.body));

describe("secretNameIssue", () => {
  it("accepts an ordinary variable name", () => {
    expect(secretNameIssue("LINEAR_API_KEY", "staging")).toBeNull();
  });

  it("refuses names that would shadow the worker's credentials or change how programs run", () => {
    for (const name of [
      "GH_TOKEN",
      "BOARD_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "PATH",
      "NODE_OPTIONS",
      "KILN_JOB_ID",
      "GIT_DIR",
      "RING0_SANDBOX_ID",
      "RING0_API_KEY",
      "LOGNAME",
    ]) {
      expect(secretNameIssue(name, "staging"), name).toMatch(/reserved/);
    }
    expect(secretNameIssue("RING0_RELEASE_DATABASE_URL", "staging")).toBeNull();
    expect(secretNameIssue("MCP_REVYL_API_KEY", "staging")).toMatch(/reserved/);
    expect(secretNameIssue("PROD_READ_MCP_TOKEN", "production-read")).toBeNull();
  });

  it("refuses names that aren't capitals, digits, and underscores", () => {
    for (const name of ["linear_key", "1KEY", "A-B", "", "A B"])
      expect(secretNameIssue(name, "staging"), name).toMatch(/capital/);
  });

  it("names production secrets with their group's prefix and staging ones plainly", () => {
    expect(secretNameIssue("DATABASE_URL", "staging")).toBeNull();
    expect(secretNameIssue("PROD_READ_DATABASE_URL", "production-read")).toBeNull();
    expect(secretNameIssue("PROD_WRITE_DEPLOY_TOKEN", "production-write")).toBeNull();
    expect(secretNameIssue("PROD_READ_GRAFANA_READ_TOKEN", "production-read")).toBeNull();
    expect(secretNameIssue("DATABASE_URL", "production-read")).toBe(
      "a production-read secret's name is PROD_READ_ and then what it is, so PROD_READ_DATABASE_URL",
    );
    expect(secretNameIssue("PROD_READ_DATABASE_URL", "production-write")).toContain(
      "so PROD_WRITE_DATABASE_URL",
    );
    expect(secretNameIssue("PROD_WRITE_DEPLOY_TOKEN", "staging")).toContain("so DEPLOY_TOKEN");
  });

  it("refuses every other way of saying where a secret reaches", () => {
    const renamed: [string, Parameters<typeof secretNameIssue>[1], string][] = [
      ["STAGING_FLY_API_TOKEN", "staging", "FLY_API_TOKEN"],
      ["DATABASE_URL_PROD", "production-read", "PROD_READ_DATABASE_URL"],
      ["PROD_READONLY_DATABASE_URL", "production-read", "PROD_READ_DATABASE_URL"],
      ["PROD_READ_STRIPE_READONLY_API_KEY", "production-read", "PROD_READ_STRIPE_API_KEY"],
    ];
    for (const [name, group, plain] of renamed)
      expect(secretNameIssue(name, group), name).toContain(`so ${plain}`);
    for (const name of ["PRODUCT_ID", "STAGED_ROLLOUT_KEY", "GRAFANA_READ_TOKEN", "DEVICE_KEY"])
      expect(secretNameIssue(name, "staging"), name).toBeNull();
    expect(secretNameIssue("PROD_READ_", "production-read")).toBe(
      "a production-read secret's name is PROD_READ_ and then what it is",
    );
  });
});

describe("jobEnvironment", () => {
  it("gives a job with no secrets no environment at all, and asks ring0 nothing", async () => {
    expect(await jobEnvironment(ring0, "web", "none")).toBeUndefined();
    expect(fake.requests).toEqual([]);
  });

  it("gives a job no environment while nothing was saved to its group, and never writes one", async () => {
    expect(await jobEnvironment(ring0, "web", "production-read")).toBeUndefined();
    expect(fake.environments.size).toBe(0);
    expect(fake.requests.map((r) => r.method)).toEqual(["GET"]);
  });

  it("names the environment and the secrets a job's machine starts with, sorted, and none of another group's", async () => {
    await setSecret(ring0, "web", "staging", "STRIPE_API_KEY", "sk_test_value");
    await setSecret(ring0, "web", "staging", "DATABASE_URL", "postgres://test");
    await setSecret(ring0, "web", "production-read", "PROD_READ_DATABASE_URL", "postgres://prod");
    expect(await jobEnvironment(ring0, "web", "staging")).toEqual({
      name: environmentName("web", "staging"),
      secrets: ["DATABASE_URL", "STRIPE_API_KEY"],
    });
  });
});

describe("setSecret, secretNames, and deleteSecret", () => {
  it("refuses empty, multi-line, reserved, where-named, and placeholder values before calling ring0", async () => {
    await expect(setSecret(ring0, "web", "staging", "LINEAR_API_KEY", "")).rejects.toThrow(/empty/);
    await expect(setSecret(ring0, "web", "staging", "LINEAR_API_KEY", "a\nb")).rejects.toThrow(/one line/);
    await expect(setSecret(ring0, "web", "staging", "GH_TOKEN", "x")).rejects.toThrow(/reserved/);
    await expect(setSecret(ring0, "web", "staging", "STAGING_KEY", "x")).rejects.toThrow(/so KEY/);
    await expect(setSecret(ring0, "web", "staging", "LINEAR_API_KEY", RING0_REDACTED)).rejects.toThrow(
      /can't be \[REDACTED\]/,
    );
    expect(fake.requests).toEqual([]);
  });

  it("stores a value in its group only and lists only names", async () => {
    await setSecret(ring0, "web", "staging", "LINEAR_API_KEY", "lin_secret_value");
    expect(fake.environments.get("kiln-web-staging")).toEqual({ LINEAR_API_KEY: "lin_secret_value" });
    const names = await secretNames(ring0, "web", "staging");
    expect(names).toEqual(["LINEAR_API_KEY"]);
    expect(JSON.stringify(names)).not.toContain("lin_secret_value");
    expect(await secretNames(ring0, "web", "production-read")).toEqual([]);
    expect(await secretNames(ring0, "web", "none")).toEqual([]);
    expect(await secretNamesByGroup(ring0, "web")).toEqual({
      staging: ["LINEAR_API_KEY"],
      "production-read": [],
      "production-write": [],
    });
  });

  it("keeps every other secret when one is saved, without their values passing through kiln again", async () => {
    await setSecret(ring0, "web", "staging", "LINEAR_API_KEY", "lin_secret_value");
    await setSecret(ring0, "web", "staging", "PLAIN_SETTING", "shown-by-ring0-in-the-clear");
    await setSecret(ring0, "web", "staging", "STRIPE_API_KEY", "sk_test_value");
    expect(fake.environments.get("kiln-web-staging")).toEqual({
      LINEAR_API_KEY: "lin_secret_value",
      PLAIN_SETTING: "shown-by-ring0-in-the-clear",
      STRIPE_API_KEY: "sk_test_value",
    });
    const last = written().at(-1) ?? "";
    expect(last).toContain("sk_test_value");
    expect(last).not.toContain("lin_secret_value");
    expect(last).not.toContain("shown-by-ring0-in-the-clear");
  });

  it("replaces a secret saved again, and keeps the rest", async () => {
    await setSecret(ring0, "web", "staging", "LINEAR_API_KEY", "old-linear-value");
    await setSecret(ring0, "web", "staging", "STRIPE_API_KEY", "sk_test_value");
    await setSecret(ring0, "web", "staging", "LINEAR_API_KEY", "new-linear-value");
    expect(fake.environments.get("kiln-web-staging")).toEqual({
      LINEAR_API_KEY: "new-linear-value",
      STRIPE_API_KEY: "sk_test_value",
    });
  });

  it("writes an environment that passes variables and nothing else, whatever it held before", async () => {
    await setSecret(ring0, "web", "staging", "LINEAR_API_KEY", "lin_secret_value");
    expect(fake.requests.find((request) => request.method === "PUT")?.body).toEqual({
      env_vars: { LINEAR_API_KEY: "lin_secret_value" },
      repos: [],
      setup_script: "",
      secret_files: [],
      safe_for_third_parties: false,
    });
  });

  it("deletes a secret from its group, keeping the rest, and says when there was none", async () => {
    await setSecret(ring0, "web", "staging", "HELLO_WORLD", "a-test-value");
    await setSecret(ring0, "web", "staging", "STRIPE_API_KEY", "sk_test_value");
    expect(await deleteSecret(ring0, "web", "production-read", "HELLO_WORLD")).toBe(false);
    expect(await deleteSecret(ring0, "web", "staging", "HELLO_WORLD")).toBe(true);
    expect(await deleteSecret(ring0, "web", "staging", "HELLO_WORLD")).toBe(false);
    expect(fake.environments.get("kiln-web-staging")).toEqual({ STRIPE_API_KEY: "sk_test_value" });
    expect(written().at(-1)).not.toContain("sk_test_value");
  });

  it("lists nothing for a group with no environment yet, without creating one", async () => {
    expect(await secretNames(ring0, "web", "staging")).toEqual([]);
    expect(fake.environments.size).toBe(0);
  });

  it("fails a save ring0 refuses, rather than report a secret that wasn't stored", async () => {
    const down = createRing0Client({
      apiKey: "ring0_test",
      retryAttempts: 1,
      fetch: async () => Response.json({ error: "internal", message: "boom" }, { status: 500 }),
    });
    await expect(setSecret(down, "web", "staging", "LINEAR_API_KEY", "lin_secret_value")).rejects.toThrow(
      /ring0 getEnvironment: 500/,
    );
  });
});

describe("secret labels", () => {
  it("records what a secret is beside it, and forgets it on delete", async () => {
    const store = memoryDrive();
    const label = {
      description: "Linear",
      savedBy: "U1",
      savedAt: "2026-11-23T00:00:00Z",
      expires: "2026-12-01",
    };
    await labelSecret(store, "kiln-web-staging", "LINEAR_API_KEY", label);
    await labelSecret(store, "kiln-web-staging", "OTHER_KEY", { ...label, description: "other" });
    expect((await readSecretLabels(store))["kiln-web-staging"]?.LINEAR_API_KEY).toEqual(label);
    await labelSecret(store, "kiln-web-staging", "LINEAR_API_KEY", null);
    expect(Object.keys((await readSecretLabels(store))["kiln-web-staging"] ?? {})).toEqual(["OTHER_KEY"]);
  });

  it("writes again over a label written meanwhile, instead of losing it", async () => {
    const store = memoryDrive();
    await labelSecret(store, "kiln-web-staging", "ZERO", { description: "z", savedBy: "U", savedAt: "t" });
    const racing = { ...store, read: store.read };
    let raced = false;
    racing.read = async (path) => {
      const file = await store.read(path);
      if (!raced) {
        raced = true;
        await labelSecret(store, "kiln-web-staging", "FIRST", {
          description: "a",
          savedBy: "U",
          savedAt: "t",
        });
      }
      return file;
    };
    await labelSecret(racing, "kiln-web-staging", "SECOND", { description: "b", savedBy: "U", savedAt: "t" });
    expect(Object.keys((await readSecretLabels(store))["kiln-web-staging"] ?? {}).sort()).toEqual([
      "FIRST",
      "SECOND",
      "ZERO",
    ]);
  });

  it("counts days to an expiry and checks its form", () => {
    const now = Date.parse("2026-11-23T12:00:00Z");
    expect(daysUntil("2026-11-26", now)).toBe(2);
    expect(daysUntil("2026-11-20", now)).toBeLessThan(0);
    expect(expiryIssue("2026-11-26")).toBeNull();
    expect(expiryIssue("next week")).toMatch(/YYYY-MM-DD/);
  });
});
