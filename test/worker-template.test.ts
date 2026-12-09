import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { CLAUDE_CODE_VERSION, PI_VERSION, UV_VERSION } from "../lib/config.ts";
import { AGENT_BROWSER_VERSION, PNPM_VERSION, WORKER_TEMPLATE_SLUG } from "../lib/machines.ts";
import type { Ring0TemplateRecord } from "../lib/ring0.ts";
import {
  extractTemplateHash,
  parseWarmPoolSize,
  syncWorkerTemplate,
  type WorkerTemplateApi,
  workerTemplateSpec,
} from "../lib/worker-template.ts";

function fakeTemplateApi(opts: { readonly asyncReadyAfterPolls?: number; readonly failBuild?: string } = {}) {
  const store = new Map<string, Ring0TemplateRecord>();
  const calls: string[] = [];
  let remainingPolls = 0;

  const api: WorkerTemplateApi = {
    async getTemplate(slug) {
      calls.push(`get:${slug}`);
      const current = store.get(slug);
      if (!current) return undefined;
      if (current.build_status === "building" && remainingPolls > 0) {
        remainingPolls -= 1;
        if (remainingPolls === 0) {
          const settled: Ring0TemplateRecord = opts.failBuild
            ? { ...current, build_status: "failed", build_error: opts.failBuild }
            : { ...current, build_status: "ready", latest_version: current.latest_version + 1 };
          store.set(slug, settled);
          return settled;
        }
      }
      return current;
    },
    async createTemplate(req) {
      calls.push(`create:${req.slug}:async=${Boolean(req.build_async)}:pool=${req.warm_pool_size ?? 0}`);
      const slug = req.slug ?? req.name;
      const building = Boolean(req.build_async) || (opts.asyncReadyAfterPolls ?? 0) > 0;
      if (building && (opts.asyncReadyAfterPolls ?? 0) > 0) remainingPolls = opts.asyncReadyAfterPolls ?? 0;
      const record: Ring0TemplateRecord = {
        id: `tpl-${slug}`,
        org_id: "org-test",
        slug,
        name: req.name,
        description: req.description,
        base_image: req.base_image ?? "ubuntu-24.04",
        setup_script: req.setup_script,
        latest_version: building ? 0 : 1,
        build_status: building ? "building" : "ready",
        warm_pool_size: req.warm_pool_size ?? 0,
        warm_pool_tier: req.warm_pool_tier ?? "small",
        versions: [],
        created_at: "2026-12-09T00:00:00Z",
        updated_at: "2026-12-09T00:00:00Z",
      };
      store.set(slug, record);
      return record;
    },
    async updateTemplate(slug, patch) {
      calls.push(`update:${slug}`);
      const prev = store.get(slug);
      if (!prev) throw new Error(`missing template ${slug}`);
      const next: Ring0TemplateRecord = {
        ...prev,
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.setup_script !== undefined ? { setup_script: patch.setup_script } : {}),
        ...(patch.warm_pool_size !== undefined ? { warm_pool_size: patch.warm_pool_size } : {}),
        ...(patch.warm_pool_tier !== undefined ? { warm_pool_tier: patch.warm_pool_tier } : {}),
      };
      store.set(slug, next);
      return next;
    },
    async buildTemplate(slug, buildOpts) {
      calls.push(`build:${slug}:async=${Boolean(buildOpts?.build_async)}`);
      const prev = store.get(slug);
      if (!prev) throw new Error(`missing template ${slug}`);
      const building = Boolean(buildOpts?.build_async) || (opts.asyncReadyAfterPolls ?? 0) > 0;
      if (building && (opts.asyncReadyAfterPolls ?? 0) > 0) remainingPolls = opts.asyncReadyAfterPolls ?? 0;
      const next: Ring0TemplateRecord = {
        ...prev,
        latest_version: building ? prev.latest_version : prev.latest_version + 1,
        build_status: building ? "building" : "ready",
      };
      store.set(slug, next);
      return next;
    },
  };

  return { api, store, calls };
}

describe("workerTemplateSpec", () => {
  it("produces valid bash containing all pinned tool versions and a stable content hash", () => {
    const a = workerTemplateSpec({
      prefetchCodeUrl: "https://codeload.github.com/acme/kiln/tar.gz/aaa",
      lockfileHash: "lock-1",
    });
    const b = workerTemplateSpec({
      prefetchCodeUrl: "https://codeload.github.com/acme/kiln/tar.gz/bbb",
      lockfileHash: "lock-1",
    });
    const c = workerTemplateSpec({
      prefetchCodeUrl: "https://codeload.github.com/acme/kiln/tar.gz/bbb",
      lockfileHash: "lock-2",
    });

    expect(() => execFileSync("bash", ["-n"], { input: a.setupScript })).not.toThrow();
    expect(Buffer.byteLength(a.setupScript, "utf8")).toBeLessThan(65_536);
    expect(a.setupScript).toContain(CLAUDE_CODE_VERSION);
    expect(a.setupScript).toContain(UV_VERSION);
    expect(a.setupScript).toContain(PI_VERSION);
    expect(a.setupScript).toContain(AGENT_BROWSER_VERSION);
    expect(a.setupScript).toContain(PNPM_VERSION);
    expect(a.setupScript).toContain("pnpm fetch --prod --ignore-scripts");
    expect(extractTemplateHash(a.setupScript)).toBe(a.hash);
    expect(a.hash).toBe(b.hash);
    expect(c.hash).not.toBe(a.hash);
  });

  it("parses warm pool sizes cleanly and rejects invalid inputs", () => {
    expect(parseWarmPoolSize(undefined)).toBeUndefined();
    expect(parseWarmPoolSize("")).toBeUndefined();
    expect(parseWarmPoolSize("0")).toBe(0);
    expect(parseWarmPoolSize("2")).toBe(2);
    expect(() => parseWarmPoolSize("-1")).toThrow(/non-negative integer/);
    expect(() => parseWarmPoolSize("1.5")).toThrow(/non-negative integer/);
    expect(() => parseWarmPoolSize("abc")).toThrow(/non-negative integer/);
  });
});

describe("syncWorkerTemplate", () => {
  it("creates, skips unchanged, updates warm pool without rebuild, and rebuilds when lockfile changes", async () => {
    const { api, calls } = fakeTemplateApi();

    const first = await syncWorkerTemplate(api, {
      lockfileHash: "lock-1",
      warmPoolSize: 1,
      warmPoolTier: "small",
    });
    expect(first.action).toBe("created");
    expect(first.template.slug).toBe(WORKER_TEMPLATE_SLUG);
    expect(first.template.latest_version).toBe(1);
    expect(first.template.warm_pool_size).toBe(1);

    const second = await syncWorkerTemplate(api, { lockfileHash: "lock-1" });
    expect(second.action).toBe("unchanged");
    expect(second.template.warm_pool_size).toBe(1);

    const poolOnly = await syncWorkerTemplate(api, { lockfileHash: "lock-1", warmPoolSize: 2 });
    expect(poolOnly.action).toBe("updated-pool");
    expect(poolOnly.template.warm_pool_size).toBe(2);
    expect(poolOnly.template.latest_version).toBe(1);

    const third = await syncWorkerTemplate(api, { lockfileHash: "lock-2", buildAsync: true });
    expect(third.action).toBe("rebuilt");
    expect(third.template.build_status).toBe("building");
    expect(calls).toContain(`build:${WORKER_TEMPLATE_SLUG}:async=true`);

    const whileBuilding = await syncWorkerTemplate(api, { lockfileHash: "lock-2", buildAsync: true });
    expect(whileBuilding.action).toBe("building");
  });

  it("waits for build completion in sync mode and surfaces build failures", async () => {
    const ok = fakeTemplateApi({ asyncReadyAfterPolls: 2 });
    const res = await syncWorkerTemplate(ok.api, { lockfileHash: "lock-1", pollIntervalMs: 1 });
    expect(res.action).toBe("created");
    expect(res.template.build_status).toBe("ready");
    expect(res.template.latest_version).toBe(1);

    const bad = fakeTemplateApi({ asyncReadyAfterPolls: 1, failBuild: "apt-get failed" });
    await expect(syncWorkerTemplate(bad.api, { lockfileHash: "lock-1", pollIntervalMs: 1 })).rejects.toThrow(
      /apt-get failed/,
    );
  });
});
