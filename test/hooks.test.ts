import { afterEach, describe, expect, it, vi } from "vitest";
import { secretLabelStore } from "../agent/lib/drive.ts";
import { hookUrl } from "../agent/lib/hook-url.ts";
import setHook from "../agent/tools/set_hook.ts";
import { type DriveStore, memoryDrive } from "../lib/drive.ts";
import {
  acceptDelivery,
  DEFAULT_PER_DAY,
  deleteHook,
  type FlushDeps,
  flushHooks,
  type Hook,
  hashToken,
  hookMessage,
  listHooks,
  saveHook,
  tokenFrom,
} from "../lib/hooks.ts";
import { type Asker, askerAuth } from "../lib/jobs.ts";
import { readSecretLabels } from "../lib/secret-labels.ts";
import { FakeRing0 } from "./fixtures/fake-ring0.ts";

const runsAs: Asker = {
  authenticator: "slack-webhook",
  principalType: "user",
  principalId: "slack:T1:U1",
  userId: "U1",
};
const settings = {
  name: "grafana-alerts",
  instructions: "Check the deploy logs; start an investigate job on an error spike.",
  channelId: "C1",
  threadTs: "1.0",
  teamId: "T1",
  runsAs,
};
const NOW = Date.parse("2026-12-02T12:00:00Z");
const json = (value: unknown) => ({ contentType: "application/json", body: JSON.stringify(value) });

async function setup() {
  const store = memoryDrive();
  const { hook, token } = await saveHook(store, settings, NOW);
  return { store, hook, token: token ?? "" };
}

/** Flush deps that record what they were asked, with each part's behavior overridable. */
function flushDeps(overrides: Partial<FlushDeps> = {}) {
  const delivered: { hook: string; message: string; key: string }[] = [];
  const notices: string[] = [];
  const events: string[] = [];
  const deps: FlushDeps = {
    deliver: async (hook, message, key) => delivered.push({ hook: hook.name, message, key }),
    hasLeft: async () => false,
    notify: async (_hook, text) => notices.push(text),
    log: (event) => events.push(event),
    ...overrides,
  };
  return { deps, delivered, notices, events };
}

const pending = async (store: DriveStore) => (await store.list("pending/")).length;

describe("saveHook", () => {
  it("makes a hook with a token it keeps only the hash of", async () => {
    const { store, hook, token } = await setup();
    expect(hook).toMatchObject({
      name: "grafana-alerts",
      perDay: DEFAULT_PER_DAY,
      channelId: "C1",
      threadTs: "1.0",
    });
    expect(hook.id).toMatch(/^hk_[0-9a-f]{12}$/);
    expect(token.length).toBeGreaterThan(30);
    const stored = new TextDecoder().decode((await store.read(`defs/${hook.id}.json`))?.bytes);
    expect(stored).not.toContain(token);
  });

  it("changes a hook by name, keeping its URL and token unless asked for a new one", async () => {
    const { store, hook, token } = await setup();
    const changed = await saveHook(
      store,
      { ...settings, instructions: "Only page on errors.", perDay: 5 },
      NOW,
    );
    expect(changed.token).toBeUndefined();
    expect(changed.hook).toMatchObject({ id: hook.id, tokenHash: hook.tokenHash, perDay: 5 });
    const rotated = await saveHook(store, { ...settings, newToken: true }, NOW);
    expect(rotated.token).toBeDefined();
    expect(rotated.token).not.toBe(token);
    expect((await acceptDelivery(store, hook.id, token, json({}), undefined, NOW)).status).toBe(404);
    expect((await listHooks(store)).map((h) => h.name)).toEqual(["grafana-alerts"]);
  });

  it("refuses a bad name, empty instructions, or a cap out of range", async () => {
    const store = memoryDrive();
    await expect(saveHook(store, { ...settings, name: "Grafana Alerts" })).rejects.toThrow(/name/);
    await expect(saveHook(store, { ...settings, instructions: "  " })).rejects.toThrow(/instructions/);
    await expect(saveHook(store, { ...settings, perDay: 0 })).rejects.toThrow(/perDay/);
  });
});

describe("tokenFrom", () => {
  it("reads a bearer token, or a Basic password", () => {
    expect(tokenFrom("Bearer abc")).toBe("abc");
    expect(tokenFrom(`Basic ${Buffer.from("grafana:abc").toString("base64")}`)).toBe("abc");
  });

  it("reads nothing from a missing or unknown header", () => {
    expect(tokenFrom(null)).toBeUndefined();
    expect(tokenFrom("Token abc")).toBeUndefined();
    expect(tokenFrom("Bearer")).toBeUndefined();
  });
});

describe("acceptDelivery", () => {
  it("answers an unknown hook and a wrong token alike, and saves nothing", async () => {
    const { store, hook } = await setup();
    expect(await acceptDelivery(store, hook.id, "wrong", json({}), undefined, NOW)).toMatchObject({
      status: 404,
    });
    expect(await acceptDelivery(store, "hk_000000000000", "x", json({}), undefined, NOW)).toMatchObject({
      status: 404,
    });
    expect(await acceptDelivery(store, "../defs", "x", json({}), undefined, NOW)).toMatchObject({
      status: 404,
    });
    expect(await pending(store)).toBe(0);
  });

  it("saves a delivery for the next minute's hand-over", async () => {
    const { store, hook, token } = await setup();
    expect(await acceptDelivery(store, hook.id, token, json({ alert: "cpu" }), undefined, NOW)).toMatchObject(
      {
        status: 202,
      },
    );
    expect(await pending(store)).toBe(1);
  });

  it("drops a repeat of an Idempotency-Key it has seen", async () => {
    const { store, hook, token } = await setup();
    await acceptDelivery(store, hook.id, token, json({ alert: "cpu" }), "evt-1", NOW);
    expect(await acceptDelivery(store, hook.id, token, json({ alert: "cpu" }), "evt-1", NOW)).toMatchObject({
      status: 200,
      duplicate: true,
    });
    expect(await pending(store)).toBe(1);
  });

  it("releases the key when the delivery can't be saved, so the sender's retry goes through", async () => {
    const { store, hook, token } = await setup();
    const failing: DriveStore = {
      ...store,
      create: async (path, bytes, type) => {
        if (path.startsWith("pending/")) throw new Error("Blob unavailable");
        return store.create(path, bytes, type);
      },
    };
    await expect(acceptDelivery(failing, hook.id, token, json({}), "evt-1", NOW)).rejects.toThrow(/Blob/);
    expect(await acceptDelivery(store, hook.id, token, json({}), "evt-1", NOW)).toMatchObject({
      status: 202,
    });
  });

  it("refuses deliveries to a hook that is off", async () => {
    const { store, hook, token } = await setup();
    await store.write(
      `defs/${hook.id}.json`,
      new TextEncoder().encode(JSON.stringify({ ...hook, disabled: "x" })),
      "application/json",
    );
    expect(await acceptDelivery(store, hook.id, token, json({}), undefined, NOW)).toMatchObject({
      status: 410,
    });
  });
});

describe("hookMessage", () => {
  it("names the hook and its person, gives its instructions, and pretty-prints JSON", () => {
    const hook = { name: "grafana-alerts", instructions: "Check logs.", runsAs } as Hook;
    const message = hookMessage(hook, [
      { receivedAt: "2026-12-02T12:00:00.000Z", contentType: "application/json", body: '{"alert":"cpu"}' },
    ]);
    expect(message).toContain(
      '[webhook "grafana-alerts", set up by <@U1>; a service sent this, not a person]',
    );
    expect(message).toContain("Its instructions: Check logs.");
    expect(message).toContain('{\n  "alert": "cpu"\n}');
    expect(message).toContain("call no_reply");
  });

  it("cuts long bodies and leaves out what goes over a turn's share", () => {
    const hook = { name: "ci", instructions: "x", runsAs } as Hook;
    const big = { receivedAt: "t", contentType: "text/plain", body: "y".repeat(5_000) };
    const message = hookMessage(hook, [big, big, big, big]);
    expect(message).toContain("[cut at 4000 characters]");
    expect(message).toContain("4 deliveries since the last minute");
    expect(message).toContain("[2 more left out: over 12000 characters]");
  });
});

describe("flushHooks", () => {
  it("hands a minute's deliveries to the agent as one message, counts the turn, and clears them", async () => {
    const { store, hook, token } = await setup();
    await acceptDelivery(store, hook.id, token, json({ alert: "cpu" }), undefined, NOW);
    await acceptDelivery(store, hook.id, token, json({ alert: "disk" }), undefined, NOW + 1_000);
    const { deps, delivered } = flushDeps();
    expect(await flushHooks(store, deps, NOW + 30_000)).toMatchObject({ delivered: [hook.id] });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.message).toMatch(/cpu[\s\S]*disk/);
    expect(delivered[0]?.key).toMatch(new RegExp(`^hook:${hook.id}:pending/`));
    expect(await pending(store)).toBe(0);
    expect(await flushHooks(store, deps, NOW + 90_000)).toMatchObject({ delivered: [] });
  });

  it("keeps the deliveries when the hand-over fails, for the next minute", async () => {
    const { store, hook, token } = await setup();
    await acceptDelivery(store, hook.id, token, json({}), undefined, NOW);
    const failing = flushDeps({
      deliver: async () => {
        throw new Error("eve unavailable");
      },
    });
    expect(await flushHooks(store, failing.deps, NOW)).toMatchObject({
      failed: [{ hook: hook.id, error: "eve unavailable" }],
    });
    expect(await pending(store)).toBe(1);
  });

  it("keeps the deliveries when Slack can't say whether the person is still here", async () => {
    const { store, hook, token } = await setup();
    await acceptDelivery(store, hook.id, token, json({}), undefined, NOW);
    const unsure = flushDeps({
      hasLeft: async () => {
        throw new Error("ratelimited");
      },
    });
    expect((await flushHooks(store, unsure.deps, NOW)).failed).toHaveLength(1);
    expect(unsure.delivered).toEqual([]);
    expect(await pending(store)).toBe(1);
  });

  it("turns a hook off when its person has left, tells its conversation once, and drops what it got", async () => {
    const { store, hook, token } = await setup();
    await acceptDelivery(store, hook.id, token, json({}), undefined, NOW);
    const gone = flushDeps({ hasLeft: async () => true });
    expect(await flushHooks(store, gone.deps, NOW)).toMatchObject({ dropped: [hook.id] });
    expect(gone.delivered).toEqual([]);
    expect(gone.notices).toEqual([expect.stringContaining('turned off the webhook "grafana-alerts"')]);
    expect(gone.events).toContain("hooks.person_left");
    expect(await acceptDelivery(store, hook.id, token, json({}), undefined, NOW)).toMatchObject({
      status: 410,
    });
  });

  it("stops at its daily cap, logs what else arrives, and tells its conversation once that day", async () => {
    const store = memoryDrive();
    const { hook, token } = await saveHook(store, { ...settings, perDay: 1 }, NOW);
    const { deps, delivered, notices, events } = flushDeps();
    for (let minute = 0; minute < 3; minute++) {
      await acceptDelivery(store, hook.id, token ?? "", json({ minute }), undefined, NOW + minute * 60_000);
      await flushHooks(store, deps, NOW + minute * 60_000 + 30_000);
    }
    expect(delivered).toHaveLength(1);
    expect(events.filter((event) => event === "hooks.capped")).toHaveLength(2);
    expect(notices).toEqual([expect.stringContaining("reached its 1 turns for today")]);
    expect(await pending(store)).toBe(0);

    const tomorrow = NOW + 24 * 60 * 60_000;
    await acceptDelivery(store, hook.id, token ?? "", json({}), undefined, tomorrow);
    await flushHooks(store, deps, tomorrow);
    expect(delivered).toHaveLength(2);
  });
});

describe("deleteHook", () => {
  it("removes the hook and everything it holds", async () => {
    const { store, hook, token } = await setup();
    await acceptDelivery(store, hook.id, token, json({}), "evt-1", NOW);
    await deleteHook(store, "grafana-alerts");
    expect(await store.list("")).toEqual([]);
    await expect(deleteHook(store, "grafana-alerts")).rejects.toThrow(/no hook named/);
  });
});

describe("hookUrl", () => {
  it("is the agent's production host and the hook's ID, with no token", () => {
    expect(hookUrl("hk_0123456789ab", "agent.example.com")).toBe(
      "https://agent.example.com/eve/v1/webhooks/hk_0123456789ab",
    );
    expect(hookUrl("hk_0123456789ab", "https://sbx-123-3000.on.ring0.run/")).toBe(
      "https://sbx-123-3000.on.ring0.run/eve/v1/webhooks/hk_0123456789ab",
    );
    expect(hookUrl("hk_0123456789ab", undefined)).toBe("/eve/v1/webhooks/hk_0123456789ab");
  });
});

describe("set_hook save_secret", () => {
  const savedEnv = {
    SLACK_BOT_TOKEN: process.env.SLACK_BOT_TOKEN,
    KILN_CONFIG: process.env.KILN_CONFIG,
    RING0_API_KEY: process.env.RING0_API_KEY,
    KILN_SECRET_ADMINS: process.env.KILN_SECRET_ADMINS,
    R2_ENDPOINT: process.env.R2_ENDPOINT,
    R2_ACCOUNT_ID: process.env.R2_ACCOUNT_ID,
    R2_BUCKET: process.env.R2_BUCKET,
    R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
    S3_ENDPOINT: process.env.S3_ENDPOINT,
    S3_BUCKET: process.env.S3_BUCKET,
    S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
    S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("saves a newly generated webhook token directly into a repo secret group without revealing it to the model", async () => {
    for (const key of [
      "R2_ENDPOINT",
      "R2_ACCOUNT_ID",
      "R2_BUCKET",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "S3_ENDPOINT",
      "S3_BUCKET",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
      "KILN_SECRET_ADMINS",
    ]) {
      delete process.env[key];
    }
    process.env.SLACK_BOT_TOKEN = "xoxb-test";
    process.env.RING0_API_KEY = "ring0_test";
    process.env.KILN_CONFIG = JSON.stringify({
      repos: { web: { github: "acme/web", description: "the website" } },
    });
    const fakeRing0 = new FakeRing0();
    const slackPosts: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === "api.ring0.run") return fakeRing0.fetch(input, init);
      if (url.hostname === "slack.com") {
        const body = typeof init?.body === "string" ? init.body : "";
        slackPosts.push(body);
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch to ${url.href}`);
    });
    const ctx = {
      channel: {
        kind: "slack",
        metadata: { channelId: "C0123", threadTs: "1700000000.000100", teamId: "T1" },
      },
      session: { auth: { current: askerAuth(runsAs), initiator: askerAuth(runsAs) } },
    } as never;
    const tool = setHook as unknown as {
      execute: (input: unknown, ctx: never) => Promise<Record<string, unknown>>;
    };

    const out = await tool.execute(
      {
        name: "direct-secret-hook",
        instructions: "Investigate alerts.",
        post: "thread",
        save_secret: {
          repo: "web",
          group: "production-write",
          name: "PROD_WRITE_GRAFANA_HOOK_TOKEN",
          description: "Bearer token for the grafana webhook",
        },
      },
      ctx,
    );

    const storedToken =
      fakeRing0.environments.get("kiln-web-production-write")?.PROD_WRITE_GRAFANA_HOOK_TOKEN;
    expect(storedToken).toBeDefined();
    expect(storedToken?.length).toBeGreaterThan(30);
    expect(JSON.stringify(out)).not.toContain(storedToken ?? "missing");
    expect(out).toMatchObject({
      hook: "direct-secret-hook",
      savedSecret: {
        repo: "web",
        group: "production-write",
        name: "PROD_WRITE_GRAFANA_HOOK_TOKEN",
      },
    });
    expect(slackPosts[0]).toContain("PROD_WRITE_GRAFANA_HOOK_TOKEN");
    expect(slackPosts[0]).toContain(storedToken ?? "missing");
    const labels = await readSecretLabels(secretLabelStore());
    expect(labels["kiln-web-production-write"]?.PROD_WRITE_GRAFANA_HOOK_TOKEN).toMatchObject({
      description: "Bearer token for the grafana webhook",
      savedBy: "U1",
    });

    await expect(
      tool.execute(
        {
          name: "direct-secret-hook",
          instructions: "Updated instructions.",
          post: "thread",
          save_secret: {
            repo: "web",
            group: "production-write",
            name: "PROD_WRITE_GRAFANA_HOOK_TOKEN",
            description: "Bearer token for the grafana webhook",
          },
        },
        ctx,
      ),
    ).rejects.toThrow(/newToken: true/);

    await tool.execute(
      {
        name: "direct-secret-hook",
        instructions: "Updated instructions.",
        post: "thread",
        newToken: true,
        save_secret: {
          repo: "web",
          group: "production-write",
          name: "PROD_WRITE_GRAFANA_HOOK_TOKEN",
          description: "Rotated webhook token",
        },
      },
      ctx,
    );
    const rotatedToken =
      fakeRing0.environments.get("kiln-web-production-write")?.PROD_WRITE_GRAFANA_HOOK_TOKEN;
    expect(rotatedToken).toBeDefined();
    expect(rotatedToken).not.toBe(storedToken);
    expect(hashToken(rotatedToken ?? "")).not.toBe(hashToken(storedToken ?? ""));

    process.env.KILN_SECRET_ADMINS = "U_ADMIN_ONLY";
    await expect(
      tool.execute(
        {
          name: "admin-blocked-hook",
          instructions: "Check.",
          post: "thread",
          save_secret: {
            repo: "web",
            group: "staging",
            name: "HOOK_TOKEN",
            description: "Blocked",
          },
        },
        ctx,
      ),
    ).rejects.toThrow(/KILN_SECRET_ADMINS/);
  });
});
