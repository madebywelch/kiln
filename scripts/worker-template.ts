/**
 * Builds or inspects the ring0.run custom template (`kiln-worker`) for job machines.
 *
 *   pnpm run worker:template                     # build/update synchronously if changed
 *   pnpm run worker:template --warm-pool 1       # also stage 1 warm small VM
 *   pnpm run worker:template --async             # kick off build in the background
 *   pnpm run worker:template --force             # rebuild even if pins didn't change
 *   pnpm run worker:template --status            # show current template status
 *   pnpm run worker:template --async --if-configured  # used during `pnpm build`
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WORKER_TEMPLATE_SLUG, workerCode } from "../lib/machines.ts";
import { createRing0Client, type Ring0WarmPoolTier } from "../lib/ring0.ts";
import {
  extractTemplateHash,
  parseWarmPoolSize,
  syncWorkerTemplate,
  workerTemplateSpec,
} from "../lib/worker-template.ts";
import { githubRepo, workerCodeUrl } from "./deploy-ring0.ts";

const ROOT = join(import.meta.dirname, "..");

function loadDotEnv(file: string): void {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function lockfileHash(): string | undefined {
  const path = join(ROOT, "pnpm-lock.yaml");
  if (!existsSync(path)) return undefined;
  return createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);
}

function resolvePrefetchUrl(): string | undefined {
  const fromEnv = workerCode(process.env);
  if (fromEnv) return fromEnv;
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" }).trim();
    const repo = githubRepo(remote);
    if (!repo) return undefined;
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const pushed = execFileSync("git", ["branch", "-r", "--contains", commit], { encoding: "utf8" }).trim();
    if (pushed) return workerCodeUrl(repo, commit);
    const originMain = execFileSync("git", ["rev-parse", "origin/main"], { encoding: "utf8" }).trim();
    return workerCodeUrl(repo, originMain);
  } catch {
    return undefined;
  }
}

function parseTier(raw: string | undefined): Ring0WarmPoolTier | undefined {
  if (!raw) return undefined;
  if (raw === "micro" || raw === "small" || raw === "default") return raw;
  throw new Error(`--tier must be micro, small, or default (got "${raw}")`);
}

function parseArgs(argv: readonly string[]) {
  let buildAsync = false;
  let force = false;
  let status = false;
  let ifConfigured = false;
  let warmPoolRaw = process.env.RING0_WORKER_WARM_POOL;
  let tierRaw = process.env.RING0_WORKER_WARM_TIER;
  let slug = process.env.KILN_WORKER_TEMPLATE?.trim() || WORKER_TEMPLATE_SLUG;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--async") buildAsync = true;
    else if (arg === "--force") force = true;
    else if (arg === "--status") status = true;
    else if (arg === "--if-configured") ifConfigured = true;
    else if (arg === "--warm-pool") warmPoolRaw = argv[++i];
    else if (arg === "--tier") tierRaw = argv[++i];
    else if (arg === "--slug") slug = argv[++i] ?? slug;
    else throw new Error(`unknown flag: ${arg}`);
  }

  return {
    buildAsync,
    force,
    status,
    ifConfigured,
    slug,
    warmPoolSize: parseWarmPoolSize(warmPoolRaw),
    warmPoolTier: parseTier(tierRaw),
  };
}

async function main(): Promise<void> {
  loadDotEnv(join(ROOT, ".env.local"));
  loadDotEnv(join(ROOT, ".env"));
  const args = parseArgs(process.argv.slice(2));
  const apiKey = process.env.RING0_API_KEY?.trim();
  if (!apiKey) {
    if (args.ifConfigured) return;
    throw new Error("RING0_API_KEY is required (set in .env.local or environment)");
  }
  if (process.env.KILN_WORKER_TEMPLATE !== undefined && !process.env.KILN_WORKER_TEMPLATE.trim()) {
    if (args.ifConfigured) return;
    throw new Error("KILN_WORKER_TEMPLATE is explicitly empty (disabled)");
  }

  const ring0 = createRing0Client({ apiKey, apiUrl: process.env.RING0_API_URL });
  const lockHash = lockfileHash();

  if (args.status) {
    const existing = await ring0.getTemplate(args.slug);
    const wanted = workerTemplateSpec({ lockfileHash: lockHash });
    if (!existing) {
      console.log(`template "${args.slug}": not created yet (wanted hash ${wanted.hash})`);
      return;
    }
    const haveHash = extractTemplateHash(existing.setup_script);
    console.log(
      JSON.stringify(
        {
          slug: existing.slug,
          version: existing.latest_version,
          status: existing.build_status,
          warmPool: `${existing.warm_pool_size} x ${existing.warm_pool_tier}`,
          hash: haveHash ?? null,
          wantedHash: wanted.hash,
          upToDate: haveHash === wanted.hash && existing.build_status === "ready",
          updatedAt: existing.updated_at,
          buildError: existing.build_error ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }

  const prefetchCodeUrl = resolvePrefetchUrl();
  const started = Date.now();
  try {
    const result = await syncWorkerTemplate(ring0, {
      slug: args.slug,
      prefetchCodeUrl,
      lockfileHash: lockHash,
      warmPoolSize: args.warmPoolSize,
      warmPoolTier: args.warmPoolTier,
      buildAsync: args.buildAsync,
      force: args.force,
    });
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    console.log(
      `ring0 template "${result.template.slug}": ${result.action} (v${result.template.latest_version}, status=${result.template.build_status}, warm_pool=${result.template.warm_pool_size}x${result.template.warm_pool_tier}, hash=${result.hash}, ${elapsed}s)`,
    );
  } catch (error) {
    if (args.ifConfigured) {
      console.warn(
        `warning: could not sync ring0 worker template "${args.slug}" (jobs will fall back to stock image or prior version): ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    throw error;
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
