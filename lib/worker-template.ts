/**
 * Builds and syncs the ring0.run custom template (`kiln-worker`) that job machines boot from.
 *
 * Pre-baking the `user` account, system tools, Chrome, agent-browser, pnpm, Claude Code, uv,
 * Pi, and (optionally) kiln's prod pnpm store cuts fresh job cold-start setup from ~95-133s
 * down to seconds. `startScript` in `lib/machines.ts` remains idempotent, so any version bump
 * before a template rebuild still works automatically.
 */

import { createHash } from "node:crypto";
import { CLAUDE_CODE_VERSION, PI_PACKAGE, PI_PREFIX, PI_VERSION, UV_VERSION } from "./config.ts";
import {
  AGENT_BROWSER_VERSION,
  CHROME_PACKAGE,
  MACHINE_HOME,
  MACHINE_USER,
  PNPM_VERSION,
  WORKER_TEMPLATE_SLUG,
} from "./machines.ts";
import type { Ring0Client, Ring0TemplateRecord, Ring0WarmPoolTier } from "./ring0.ts";

export const WORKER_TEMPLATE_NAME = "kiln worker";
export const WORKER_TEMPLATE_BASE_IMAGE = "ubuntu-24.04";
export const WORKER_TEMPLATE_HASH_PREFIX = "# kiln-worker-template-hash: ";

const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

export interface WorkerTemplateScriptOptions {
  /** Optional public tarball URL of kiln's current commit to pre-warm user's pnpm prod store. */
  readonly prefetchCodeUrl?: string | undefined;
  /** Optional SHA-256 of `pnpm-lock.yaml`, hashed into the template version key so code-only commits don't trigger rebuilds. */
  readonly lockfileHash?: string | undefined;
}

export interface WorkerTemplateSpec {
  readonly hash: string;
  readonly description: string;
  readonly setupScript: string;
}

/** Parses an optional non-negative warm-pool count from an env var or flag, or undefined when unset. */
export function parseWarmPoolSize(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`warm pool size must be a non-negative integer, got "${raw}"`);
  }
  return parsed;
}

/** Extracts the embedded template content hash from a stored setup_script, if present. */
export function extractTemplateHash(setupScript: string | undefined): string | undefined {
  if (!setupScript) return undefined;
  for (const line of setupScript.split("\n")) {
    if (line.startsWith(WORKER_TEMPLATE_HASH_PREFIX)) {
      return line.slice(WORKER_TEMPLATE_HASH_PREFIX.length).trim() || undefined;
    }
  }
  return undefined;
}

/** Builds the deterministic root setup_script and content hash for `kiln-worker`. */
export function workerTemplateSpec(options: WorkerTemplateScriptOptions = {}): WorkerTemplateSpec {
  const user = MACHINE_USER;
  const home = MACHINE_HOME;
  const tools = ["gh", "rg", "zip", "unzip"].map((tool) => `command -v ${tool}`).join(" && ");
  const userLines = [
    "cd ~",
    `[ "$(claude --version 2> /dev/null | cut -d' ' -f1)" = ${CLAUDE_CODE_VERSION} ] || curl -fsSL --retry 3 https://claude.ai/install.sh | bash -s ${CLAUDE_CODE_VERSION} > /dev/null`,
    `[ "$(uv --version 2> /dev/null | cut -d' ' -f2)" = ${UV_VERSION} ] || curl -LsSf --retry 3 https://astral.sh/uv/${UV_VERSION}/install.sh | sh > /dev/null`,
    `[ "$(~/${PI_PREFIX}/bin/pi --version 2> /dev/null)" = ${PI_VERSION} ] || { rm -rf ~/${PI_PREFIX} && npm i -g --prefix ~/${PI_PREFIX} --ignore-scripts ${PI_PACKAGE}@${PI_VERSION} > /dev/null; }`,
  ];
  const rootLines = [
    "set -euo pipefail",
    "export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1",
    `id -u ${user} > /dev/null 2>&1 || { useradd --no-create-home --home-dir ${home} --shell /bin/bash ${user} && cp -a /etc/skel/. ${home}/ && chown -R ${user}:${user} ${home}; }`,
    `echo '${user} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/kiln && chmod 440 /etc/sudoers.d/kiln`,
    "echo force-unsafe-io > /etc/dpkg/dpkg.cfg.d/kiln && rm -f /var/lib/man-db/auto-update",
    `{ ${tools}; } > /dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends gh ripgrep zip unzip > /dev/null; }`,
    `command -v google-chrome-stable > /dev/null || { curl -fsSL --retry 3 -o /tmp/chrome.deb ${CHROME_PACKAGE} && apt-get install -y -qq /tmp/chrome.deb > /dev/null && rm -f /tmp/chrome.deb; }`,
    `[ "$(node -p "require('/usr/local/lib/node_modules/agent-browser/package.json').version" 2> /dev/null)" = ${AGENT_BROWSER_VERSION} ] || npm i -g agent-browser@${AGENT_BROWSER_VERSION} > /dev/null`,
    `[ "$(pnpm --version 2> /dev/null)" = ${PNPM_VERSION} ] || npm i -g pnpm@${PNPM_VERSION} > /dev/null`,
    `usermod -aG docker ${user}`,
    `mkdir -p ${home}/.kiln ${home}/work`,
    `chown -R ${user}:${user} ${home}`,
  ];
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        base: WORKER_TEMPLATE_BASE_IMAGE,
        rootLines,
        userLines,
        lockfileHash: options.lockfileHash ?? null,
      }),
    )
    .digest("hex")
    .slice(0, 16);

  const prefetchLines = options.prefetchCodeUrl
    ? [
        "rm -rf /tmp/kiln-prefetch && mkdir -p /tmp/kiln-prefetch",
        `if curl -fsSL --retry 3 ${shellQuote(options.prefetchCodeUrl)} | tar xz --strip-components=1 -C /tmp/kiln-prefetch; then (cd /tmp/kiln-prefetch && pnpm fetch --prod --ignore-scripts > /dev/null) || true; fi`,
        "rm -rf /tmp/kiln-prefetch",
      ]
    : [];

  const userScript = ["set -euo pipefail", ...userLines, ...prefetchLines].join("\n");
  const setupScript = [
    "#!/usr/bin/env bash",
    `${WORKER_TEMPLATE_HASH_PREFIX}${hash}`,
    ...rootLines,
    `runuser -u ${user} -- env HOME=${home} USER=${user} LOGNAME=${user} PATH=${home}/.local/bin:/usr/local/bin:/usr/bin:/bin bash -c ${shellQuote(userScript)}`,
    "",
  ].join("\n");

  const description = `kiln worker toolchain (claude ${CLAUDE_CODE_VERSION}, pi ${PI_VERSION}, uv ${UV_VERSION}, agent-browser ${AGENT_BROWSER_VERSION}, pnpm ${PNPM_VERSION})`;
  return { hash, description, setupScript };
}

export type WorkerTemplateApi = Pick<
  Ring0Client,
  "getTemplate" | "createTemplate" | "updateTemplate" | "buildTemplate"
>;

export interface SyncWorkerTemplateOptions extends WorkerTemplateScriptOptions {
  readonly slug?: string;
  readonly name?: string;
  readonly warmPoolSize?: number | undefined;
  readonly warmPoolTier?: Ring0WarmPoolTier | undefined;
  readonly buildAsync?: boolean;
  readonly force?: boolean;
  readonly pollIntervalMs?: number;
  readonly waitTimeoutMs?: number;
}

export interface SyncWorkerTemplateResult {
  readonly action: "unchanged" | "updated-pool" | "building" | "created" | "rebuilt";
  readonly hash: string;
  readonly template: Ring0TemplateRecord;
}

/** Polls a building template until it reaches `ready`, throws on `failed` or timeout. */
export async function waitForTemplateReady(
  ring0: Pick<Ring0Client, "getTemplate">,
  slug: string,
  opts: { readonly pollIntervalMs?: number; readonly timeoutMs?: number } = {},
): Promise<Ring0TemplateRecord> {
  const pollMs = opts.pollIntervalMs ?? 3_000;
  const deadline = Date.now() + (opts.timeoutMs ?? 600_000);
  for (;;) {
    const current = await ring0.getTemplate(slug);
    if (!current) throw new Error(`ring0 template "${slug}" disappeared while building`);
    if (current.build_status === "ready") return current;
    if (current.build_status === "failed") {
      throw new Error(`ring0 template "${slug}" build failed: ${current.build_error || "unknown error"}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ring0 template "${slug}" to finish building`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * Ensures the `kiln-worker` custom template exists on ring0 with the current pinned toolchain
 * (and optional warm pool). Rebuilds only when the content hash changed, the template has no
 * ready version, or `force` is set.
 */
export async function syncWorkerTemplate(
  ring0: WorkerTemplateApi,
  options: SyncWorkerTemplateOptions = {},
): Promise<SyncWorkerTemplateResult> {
  const slug = options.slug ?? WORKER_TEMPLATE_SLUG;
  const name = options.name ?? WORKER_TEMPLATE_NAME;
  const buildAsync = options.buildAsync ?? false;
  const spec = workerTemplateSpec({
    prefetchCodeUrl: options.prefetchCodeUrl,
    lockfileHash: options.lockfileHash,
  });

  const existing = await ring0.getTemplate(slug);
  if (!existing) {
    let created = await ring0.createTemplate({
      name,
      slug,
      description: spec.description,
      base_image: WORKER_TEMPLATE_BASE_IMAGE,
      setup_script: spec.setupScript,
      warm_pool_size: options.warmPoolSize ?? 0,
      warm_pool_tier: options.warmPoolTier ?? "small",
      build: true,
      build_async: buildAsync,
    });
    if (!buildAsync && created.build_status !== "ready") {
      created = await waitForTemplateReady(ring0, slug, {
        pollIntervalMs: options.pollIntervalMs,
        timeoutMs: options.waitTimeoutMs,
      });
    }
    return { action: "created", hash: spec.hash, template: created };
  }

  const storedHash = extractTemplateHash(existing.setup_script);
  const poolChanged =
    (options.warmPoolSize !== undefined && options.warmPoolSize !== existing.warm_pool_size) ||
    (options.warmPoolTier !== undefined && options.warmPoolTier !== existing.warm_pool_tier);

  if (!options.force && storedHash === spec.hash) {
    if (existing.build_status === "ready" && existing.latest_version > 0) {
      if (poolChanged) {
        const updated = await ring0.updateTemplate(slug, {
          ...(options.warmPoolSize !== undefined ? { warm_pool_size: options.warmPoolSize } : {}),
          ...(options.warmPoolTier !== undefined ? { warm_pool_tier: options.warmPoolTier } : {}),
        });
        return { action: "updated-pool", hash: spec.hash, template: updated };
      }
      return { action: "unchanged", hash: spec.hash, template: existing };
    }
    if (existing.build_status === "building") {
      if (!buildAsync) {
        const ready = await waitForTemplateReady(ring0, slug, {
          pollIntervalMs: options.pollIntervalMs,
          timeoutMs: options.waitTimeoutMs,
        });
        return { action: "building", hash: spec.hash, template: ready };
      }
      return { action: "building", hash: spec.hash, template: existing };
    }
  }

  await ring0.updateTemplate(slug, {
    description: spec.description,
    setup_script: spec.setupScript,
    ...(options.warmPoolSize !== undefined ? { warm_pool_size: options.warmPoolSize } : {}),
    ...(options.warmPoolTier !== undefined ? { warm_pool_tier: options.warmPoolTier } : {}),
  });
  let rebuilt = await ring0.buildTemplate(slug, { build_async: buildAsync });
  if (!buildAsync && rebuilt.build_status !== "ready") {
    rebuilt = await waitForTemplateReady(ring0, slug, {
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.waitTimeoutMs,
    });
  }
  return { action: "rebuilt", hash: spec.hash, template: rebuilt };
}
