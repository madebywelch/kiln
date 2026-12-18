/**
 * Eve 1.6 custom sandbox provider backed by ring0.run bare-metal KVM microVMs.
 *
 * Implements `defineSandboxProvider()` from `eve/sandbox/provider`:
 * - `prepare()` bakes workspace seeds, skills, and authored `prepare` setup into a labeled
 *   ring0 snapshot archived to R2, keeping its template builder microVM stopped ($0/sec) so
 *   ZFS CoW clones via `from_snapshot` succeed.
 * - `start()` idempotently opens or creates one microVM per Eve session from that snapshot.
 * - `resume()` wakes a hibernated microVM, or throws `SandboxSessionGoneError`.
 * - `onSessionIdle()` hibernates the microVM to $0/sec compute while keeping RAM and disk, or
 *   deletes one opened with `whenIdle: "delete"`.
 * - `onSessionEnd()` destroys the microVM cleanly.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import type { SandboxNetworkPolicy, SandboxNetworkRule, SandboxProcess } from "eve/sandbox";
import {
  defineSandboxProvider,
  SANDBOX_AGENT_ENV,
  type SandboxConnection,
  type SandboxJson,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
} from "eve/sandbox/provider";
import {
  createRing0Client,
  type Ring0Client,
  type Ring0CredentialRule,
  Ring0Error,
  type Ring0NetworkPolicy,
  type Ring0SandboxRecord,
  type Ring0SandboxSize,
  type Ring0TemplateRecord,
  type Ring0WarmPoolTier,
  withPreviewPath,
} from "./ring0.ts";

/** Name prefix for Eve session sandboxes on ring0. */
export const RING0_SESSION_PREFIX = "eve-sbx-ring0-";
/** Name and snapshot label prefix for Eve template microVMs and snapshots on ring0. */
export const RING0_TEMPLATE_PREFIX = "eve-sbx-tpl-ring0-";

const DEFAULT_WORKSPACE_ROOT = "/workspace";
const DEFAULT_SIZE: Ring0SandboxSize = "micro";
const DEFAULT_IDLE_HIBERNATE_SECS = 180;
const DEFAULT_HARD_TTL_SECS = 3 * 86_400;
const DEFAULT_COMMAND_TIMEOUT_SECS = 600;
const MAX_READ_BYTES = 55 * 1024 * 1024;
/**
 * Threshold above which `writeFiles` streams chunks over `POST /commands` stdin instead of
 * `PUT /files`. ring0's API currently uses Axum's 2 MiB body limit (about 1.4 MiB raw after
 * base64 encoding), so anything over 1 MiB takes the chunked path.
 */
export const DIRECT_WRITE_LIMIT_BYTES = 1_000_000;
const CHUNK_RAW_BYTES = 384 * 1024;
const PID_FILE_PREFIX = "/tmp/.eve-sbx-spawn-";
const SHELL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RING0_TEMPLATE_SCRIPT_MAX_BYTES = 65_536;
const AGENT_TEMPLATE_KEY_PREFIX = "# kiln-template-key: ";

export type Ring0PolicyInput = SandboxNetworkPolicy | Ring0NetworkPolicy;

export interface Ring0SandboxTemplateOptions {
  /** Custom ring0 template slug (for example `"kiln-agent"`). */
  readonly slug: string;
  /** Display name for the ring0 template. Defaults to `slug`. */
  readonly name?: string;
  /** Curated ring0 base image. Defaults to `"ubuntu-24.04"`. */
  readonly baseImage?: string;
  /** Shell commands baked into the immutable ring0 template (runs as root during template build). */
  readonly setupScript?: string;
  /** Optional warm-pool VM count (omit to preserve an existing template's warm pool; defaults to 0 on create). */
  readonly warmPoolSize?: number;
  /** Warm-pool size tier. Defaults to the environment's `size` when micro/small/default. */
  readonly warmPoolTier?: Ring0WarmPoolTier;
}

export interface Ring0SandboxEnvironmentOptions {
  /** Ring0 API key. Defaults to `process.env.RING0_API_KEY`. */
  readonly apiKey?: string;
  /** Control Plane API base URL. Defaults to `process.env.RING0_API_URL` or `https://api.ring0.run`. */
  readonly apiUrl?: string;
  /** Preview Edge base URL. Defaults to `process.env.RING0_EDGE_URL` or `https://on.ring0.run`. */
  readonly edgeUrl?: string;
  /** MicroVM compute tier. Defaults to `"micro"`. */
  readonly size?: Ring0SandboxSize;
  /** Host-side idle auto-hibernation backstop in seconds (0 disables). Defaults to 180. */
  readonly idleHibernateSecs?: number;
  /** Hard TTL in seconds before auto-stop. Defaults to 3 days. */
  readonly hardTtlSecs?: number;
  /** Per-command execution timeout in seconds passed to ring0 (ring0 defaults to 60s when omitted). Defaults to 600. */
  readonly commandTimeoutSecs?: number;
  /** Base environment variables merged above `SANDBOX_AGENT_ENV`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Default network policy applied when creating a session microVM. */
  readonly networkPolicy?: Ring0PolicyInput;
  /** Absolute workspace root inside the microVM. Defaults to `"/workspace"`. */
  readonly workspaceRoot?: string;
  /** Whether to archive template snapshots to R2 for cross-host hydration. Defaults to `true`. */
  readonly archiveTemplateSnapshots?: boolean;
  /** Prefix for session sandbox names. Defaults to `"eve-sbx-ring0-"`. */
  readonly namePrefix?: string;
  /** Prefix for template sandbox names and snapshot labels. Defaults to `"eve-sbx-tpl-ring0-"`. */
  readonly templatePrefix?: string;
  /**
   * When set, `prepare()` builds and versions a native ring0 custom template (immutable R2 image,
   * no lingering stopped builder VM) instead of taking a manual ZFS snapshot.
   */
  readonly template?: Ring0SandboxTemplateOptions;
  /** Custom fetch implementation (for tests). */
  readonly fetch?: typeof globalThis.fetch;
  /** Base retry backoff in milliseconds (primarily for tests). */
  readonly retryBaseMs?: number;
}

export interface Ring0SandboxOpenOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly networkPolicy?: Ring0PolicyInput;
  readonly size?: Ring0SandboxSize;
  readonly idleHibernateSecs?: number;
  readonly hardTtlSecs?: number;
  /**
   * What happens to the microVM once its session is idle: `"hibernate"` (the default) keeps its RAM
   * and disk for the session's next turn; `"delete"` removes it, for a session nothing will reach
   * again. A session that does take another turn gets a fresh microVM.
   */
  readonly whenIdle?: "hibernate" | "delete";
}

export interface Ring0PreviewUrlResult {
  readonly sandboxId: string;
  readonly url: string;
  readonly port: number;
  readonly expiresAt: string;
}

export interface Ring0SandboxExtensions {
  readonly sandboxId: string;
  readonly name: string;
  /** Whether this microVM is deleted once its session goes idle instead of hibernating. */
  readonly deleteWhenIdle: boolean;
  readonly previewUrl: (port: number, subpath?: string) => string;
  readonly createPreviewUrl: (
    port: number,
    opts?: { readonly path?: string; readonly ttlSecs?: number },
  ) => Promise<Ring0PreviewUrlResult>;
  readonly setNetworkPolicy: (policy: Ring0PolicyInput) => Promise<void>;
  readonly hibernate: () => Promise<void>;
}

interface Ring0PreparedArtifact {
  readonly snapshotId: string | null;
  readonly templateRef: string | null;
  readonly [key: string]: SandboxJson;
}

interface Ring0SessionState {
  readonly version: 1;
  readonly sandboxId: string;
  readonly sandboxName: string;
  /** Whether the microVM was opened with `whenIdle: "delete"`. */
  readonly deleteWhenIdle: boolean;
  readonly [key: string]: SandboxJson;
}

const OPEN_POLICY: Ring0NetworkPolicy = {
  outbound: "open",
  inbound: "ring0-only",
  allow_domains: [],
  credentials: [],
  budgets: [],
  approvals: [],
};

const DENY_POLICY: Ring0NetworkPolicy = {
  outbound: "deny",
  inbound: "ring0-only",
  allow_domains: [],
  credentials: [],
  budgets: [],
  approvals: [],
};

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Deterministic, bounded ring0 sandbox name derived solely from `sessionId` and prefix. */
export function ring0SessionName(sessionId: string, prefix = RING0_SESSION_PREFIX): string {
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return `${prefix}${hash}`;
}

function isNativeRing0Policy(policy: Ring0PolicyInput): policy is Ring0NetworkPolicy {
  return typeof policy === "object" && policy !== null && "outbound" in policy;
}

function extractRuleMatch(rule: SandboxNetworkRule): {
  readonly methods: readonly string[];
  readonly pathPrefix: string;
} {
  const match = rule.match;
  if (!match) return { methods: [], pathPrefix: "" };
  if (match.headers?.length) {
    throw new Error("ring0 networkPolicy does not support match.headers filters");
  }
  if (match.queryString?.length) {
    throw new Error("ring0 networkPolicy does not support match.queryString filters");
  }
  let pathPrefix = "";
  if (match.path) {
    if ("startsWith" in match.path) {
      pathPrefix = match.path.startsWith;
    } else {
      throw new Error("ring0 networkPolicy supports match.path.startsWith only");
    }
  }
  return { methods: match.method ? [...match.method] : [], pathPrefix };
}

/**
 * Translates an Eve `SandboxNetworkPolicy` (or native `Ring0NetworkPolicy`) into ring0's
 * Safe YOLO `NetworkPolicy`. Uses empty `placeholder` by default for Eve `transform` headers
 * so ring0 injects the header unconditionally (matching Eve/Vercel Sandbox semantics) unless
 * an explicit placeholder override is provided. Rejects unsupported Eve matchers or subnet
 * rules instead of silently weakening the policy.
 */
export function translateEveNetworkPolicy(
  policy: Ring0PolicyInput | undefined,
  options: { readonly placeholders?: Readonly<Record<string, string>> } = {},
): Ring0NetworkPolicy | undefined {
  if (policy === undefined) return undefined;
  if (policy === "allow-all") return OPEN_POLICY;
  if (policy === "deny-all") return DENY_POLICY;
  if (isNativeRing0Policy(policy)) {
    return {
      outbound: policy.outbound ?? "open",
      inbound: policy.inbound ?? "ring0-only",
      allow_domains: [...(policy.allow_domains ?? [])],
      credentials: [...(policy.credentials ?? [])],
      budgets: [...(policy.budgets ?? [])],
      approvals: [...(policy.approvals ?? [])],
    };
  }

  if (policy.subnets && ((policy.subnets.allow?.length ?? 0) > 0 || (policy.subnets.deny?.length ?? 0) > 0)) {
    throw new Error("ring0 networkPolicy does not support subnet CIDR rules");
  }

  if (!policy.allow) return DENY_POLICY;

  if (Array.isArray(policy.allow)) {
    const domains = policy.allow.map((d) => d.trim()).filter(Boolean);
    if (domains.includes("*")) return OPEN_POLICY;
    return {
      outbound: "allow",
      inbound: "ring0-only",
      allow_domains: [...new Set(domains)],
      credentials: [],
      budgets: [],
      approvals: [],
    };
  }

  const allowDomains = new Set<string>();
  const credentials: Ring0CredentialRule[] = [];
  let wildcardOpen = false;

  for (const [rawDomain, rules] of Object.entries(policy.allow)) {
    const domain = rawDomain.trim();
    if (!domain) continue;
    if (domain === "*") {
      if (rules.length === 0) {
        wildcardOpen = true;
        continue;
      }
      throw new Error("ring0 networkPolicy does not support transform or forward rules on wildcard '*'");
    }
    allowDomains.add(domain);
    for (const rule of rules) {
      const { methods, pathPrefix } = extractRuleMatch(rule);
      if ("transform" in rule) {
        for (const entry of rule.transform) {
          if (!entry.headers) continue;
          for (const [headerName, secretRef] of Object.entries(entry.headers)) {
            if (typeof secretRef !== "string") continue;
            const placeholderKey = `${domain}:${headerName.toLowerCase()}`;
            const placeholder =
              options.placeholders?.[placeholderKey] ?? options.placeholders?.[domain] ?? "";
            credentials.push({
              domain,
              methods,
              path_prefix: pathPrefix,
              header_name: headerName,
              placeholder,
              secret_ref: secretRef,
              forward_url: "",
              attach_oidc_token: false,
            });
          }
        }
      } else if ("forwardURL" in rule) {
        credentials.push({
          domain,
          methods,
          path_prefix: pathPrefix,
          header_name: "x-ring0-forward",
          placeholder: "",
          secret_ref: "",
          forward_url: rule.forwardURL,
          attach_oidc_token: false,
        });
      }
    }
  }

  return {
    outbound: wildcardOpen ? "open" : "allow",
    inbound: "ring0-only",
    allow_domains: wildcardOpen ? [] : [...allowDomains],
    credentials,
    budgets: [],
    approvals: [],
  };
}

/**
 * Formats per-call environment overrides as shell `export` statements executed inside `bash -lc`
 * after login profile initialization. Works around ring0's login profile re-exporting boot `env_vars`
 * over per-request `env`.
 */
export function envExportsPrefix(env: Readonly<Record<string, string>>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!SHELL_IDENT.test(key)) continue;
    parts.push(`export ${key}=${shellQuote(value)}`);
  }
  return parts.length > 0 ? `${parts.join("; ")}; ` : "";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseArtifact(value: unknown): Ring0PreparedArtifact {
  if (!isObjectRecord(value)) return { snapshotId: null, templateRef: null };
  if (value.snapshotId !== undefined && value.snapshotId !== null && typeof value.snapshotId !== "string") {
    throw new Error("Invalid ring0 prepared sandbox artifact: snapshotId must be a string.");
  }
  if (
    value.templateRef !== undefined &&
    value.templateRef !== null &&
    typeof value.templateRef !== "string"
  ) {
    throw new Error("Invalid ring0 prepared sandbox artifact: templateRef must be a string.");
  }
  return {
    snapshotId: typeof value.snapshotId === "string" ? value.snapshotId : null,
    templateRef: typeof value.templateRef === "string" ? value.templateRef : null,
  };
}

function parseSessionState(value: unknown): Ring0SessionState | null {
  if (!isObjectRecord(value)) return null;
  if (value.version !== 1) return null;
  if (typeof value.sandboxId !== "string" || typeof value.sandboxName !== "string") return null;
  return {
    version: 1,
    sandboxId: value.sandboxId,
    sandboxName: value.sandboxName,
    deleteWhenIdle: value.deleteWhenIdle === true,
  };
}

function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof Ring0Error)) return false;
  if (error.status === 404) return true;
  const text = `${error.code} ${error.message}`.toLowerCase();
  return text.includes("not_found") || text.includes("not found") || text.includes("no such file");
}

function isHibernatedPrecondition(error: unknown): boolean {
  if (!(error instanceof Ring0Error)) return false;
  if (error.status !== 409) return false;
  return error.message.toUpperCase().includes("HIBERNATED");
}

function isAlreadyHibernatedOrStopped(error: unknown): boolean {
  if (!(error instanceof Ring0Error)) return false;
  if (error.status === 404) return true;
  const text = `${error.code} ${error.message}`.toLowerCase();
  return (
    text.includes("sandbox_state_hibernated") ||
    text.includes("sandbox_state_stopped") ||
    text.includes("already hibernated") ||
    text.includes("cannot hibernate") ||
    text.includes("not running") ||
    text.includes("invalid_state")
  );
}

function isSnapshotMissingError(error: unknown): boolean {
  if (!(error instanceof Ring0Error)) return false;
  const text = `${error.code} ${error.message}`.toLowerCase();
  if ((error.status === 404 || error.status === 400) && text.includes("snapshot")) return true;
  if (error.status === 409 && (text.includes("dataset does not exist") || text.includes("zfs clone"))) {
    return true;
  }
  return false;
}

function isTemplateMissingError(error: unknown): boolean {
  if (!(error instanceof Ring0Error)) return false;
  const text = `${error.code} ${error.message}`.toLowerCase();
  return (error.status === 404 || error.status === 400 || error.status === 409) && text.includes("template");
}

function extractAgentTemplateKey(setupScript: string | undefined): string | undefined {
  if (!setupScript) return undefined;
  for (const line of setupScript.split("\n")) {
    if (line.startsWith(AGENT_TEMPLATE_KEY_PREFIX)) {
      return line.slice(AGENT_TEMPLATE_KEY_PREFIX.length).trim() || undefined;
    }
  }
  return undefined;
}

function bundleResourcesBase64(resourcesDir: string | undefined): string | undefined {
  if (!resourcesDir) return undefined;
  const dirs = ["workspace", "skills"].filter((name) => existsSync(join(resourcesDir, name)));
  if (dirs.length === 0) return undefined;
  const tarGz = execFileSync("tar", ["-czf", "-", "-C", resourcesDir, ...dirs], {
    maxBuffer: 4 * 1024 * 1024,
  });
  return tarGz.toString("base64");
}

function buildNativeTemplateScript(params: {
  readonly key: string;
  readonly workspaceRoot: string;
  readonly resourcesBase64?: string;
  readonly setupScript?: string;
}): string {
  const lines = [
    "#!/usr/bin/env bash",
    `${AGENT_TEMPLATE_KEY_PREFIX}${params.key}`,
    "set -euo pipefail",
    `mkdir -p -- ${shellQuote(params.workspaceRoot)} /root/.agents/skills`,
  ];
  if (params.resourcesBase64) {
    const wrapped = params.resourcesBase64.replace(/.{1,120}/g, "$&\n").trimEnd();
    lines.push(
      "rm -rf /tmp/kiln-resources && mkdir -p /tmp/kiln-resources",
      "base64 -d <<'__KILN_RESOURCES__' | tar -xzf - -C /tmp/kiln-resources",
      wrapped,
      "__KILN_RESOURCES__",
      `if [ -d /tmp/kiln-resources/workspace ]; then cp -a /tmp/kiln-resources/workspace/. ${shellQuote(params.workspaceRoot)}/; fi`,
      "if [ -d /tmp/kiln-resources/skills ]; then cp -a /tmp/kiln-resources/skills/. /root/.agents/skills/; fi",
      "rm -rf /tmp/kiln-resources",
    );
  }
  if (params.setupScript?.trim()) {
    lines.push(params.setupScript.trim());
  }
  lines.push("");
  return lines.join("\n");
}

function defaultWarmPoolTier(size: Ring0SandboxSize): Ring0WarmPoolTier {
  return size === "micro" || size === "small" || size === "default" ? size : "micro";
}

async function waitForNativeTemplate(
  client: Ring0Client,
  slug: string,
  pollMs = 2_000,
  timeoutMs = 600_000,
): Promise<Ring0TemplateRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await client.getTemplate(slug);
    if (!current) throw new Error(`ring0 template "${slug}" disappeared while building`);
    if (current.build_status === "ready") return current;
    if (current.build_status === "failed") {
      throw new Error(`ring0 template "${slug}" build failed: ${current.build_error || "unknown error"}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ring0 template "${slug}" build`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

function isConflictError(error: unknown): boolean {
  return error instanceof Ring0Error && error.status === 409;
}

function makeKillTreeCommand(pidFile: string): string {
  const quoted = shellQuote(pidFile);
  return [
    `target="$(cat ${quoted} 2>/dev/null)" || exit 0`,
    `[ -n "$target" ] || exit 0`,
    `kill_tree() {`,
    `  local parent="$1" dir child ppid line`,
    `  for dir in /proc/[0-9]*; do`,
    `    child="\${dir#/proc/}"`,
    `    ppid=""`,
    `    while IFS= read -r line; do`,
    `      case "$line" in PPid:*) ppid="\${line#PPid:}"; ppid="\${ppid//[^0-9]/}"; break ;; esac`,
    `    done < "$dir/status" 2>/dev/null`,
    `    [ "$ppid" = "$parent" ] && kill_tree "$child"`,
    `  done`,
    `  kill -9 "$parent" 2>/dev/null || true`,
    `}`,
    `kill_tree "$target"`,
    `rm -f ${quoted}`,
    `exit 0`,
  ].join("\n");
}

async function runLimited<T>(
  items: readonly T[],
  width: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const worker = async () => {
    while (index < items.length) {
      const current = items[index++] as T;
      await fn(current);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
}

function isLiveState(state: Ring0SandboxRecord["state"]): boolean {
  return state !== "stopped" && state !== "error";
}

function sortOldestFirst(sandboxes: readonly Ring0SandboxRecord[]): Ring0SandboxRecord[] {
  return [...sandboxes].sort((a, b) => {
    const timeDiff = Date.parse(a.created_at) - Date.parse(b.created_at);
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

async function ensureAwake(
  client: Ring0Client,
  sandbox: Ring0SandboxRecord,
  signal?: AbortSignal,
): Promise<Ring0SandboxRecord> {
  if (sandbox.state === "running") return sandbox;
  if (sandbox.state === "hibernated") {
    const woken = await client.wakeSandbox(sandbox.id, { reason: "clean_hibernate" }, signal);
    return woken.sandbox;
  }
  if (sandbox.state === "creating") {
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = await client.getSandbox(sandbox.id, signal);
      if (current.state === "running") return current;
      if (current.state === "hibernated") {
        return (await client.wakeSandbox(current.id, { reason: "clean_hibernate" }, signal)).sandbox;
      }
      if (!isLiveState(current.state)) {
        throw new SandboxSessionGoneError(`Ring0 sandbox "${sandbox.id}" entered state "${current.state}".`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new SandboxSessionGoneError(`Ring0 sandbox "${sandbox.id}" is in state "${sandbox.state}".`);
}

interface ParsedSseEvent {
  readonly event: string;
  readonly data: string;
}

/** Parses an SSE byte stream into `event`/`data` frames as chunks arrive. */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ParsedSseEvent, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];

  const flush = (): ParsedSseEvent | undefined => {
    if (!eventName && dataLines.length === 0) return undefined;
    const item = { event: eventName || "message", data: dataLines.join("\n") };
    eventName = "";
    dataLines = [];
    return item;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line === "") {
          const item = flush();
          if (item) yield item;
          continue;
        }
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          const rest = line.slice(5);
          dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith("event:")) eventName = rawLine.slice(6).trim();
        else if (rawLine.startsWith("data:")) {
          const rest = rawLine.slice(5);
          dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
        }
      }
    }
    const tail = flush();
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

function createRing0Connection(
  client: Ring0Client,
  sandboxId: string,
  sandboxName: string,
  workspaceRoot: string,
  commandTimeoutSecs: number,
  deleteWhenIdle = false,
  initialNetworkPolicy?: Ring0NetworkPolicy,
): SandboxConnection<Ring0SandboxExtensions> {
  const encoder = new TextEncoder();
  let activeNetworkPolicy = initialNetworkPolicy;

  async function withAutoWake<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (!isHibernatedPrecondition(error)) throw error;
      await client.wakeSandbox(sandboxId, { reason: "clean_hibernate" }, signal);
      if (activeNetworkPolicy) {
        await client.updateNetworkPolicy(sandboxId, activeNetworkPolicy, signal);
      }
      return await action();
    }
  }

  async function killRemote(pidFile: string): Promise<void> {
    await client.exec(sandboxId, { cmd: makeKillTreeCommand(pidFile), timeout_secs: 10 }).catch(() => {});
  }

  async function writeLargeFile(path: string, content: Uint8Array, signal?: AbortSignal): Promise<void> {
    const dir = posix.dirname(path);
    const tmp = `${dir}/.kiln-upload-${randomBytes(6).toString("hex")}.tmp`;
    const mk = await withAutoWake(
      () =>
        client.exec(
          sandboxId,
          { cmd: `mkdir -p -- ${shellQuote(dir)} && : > ${shellQuote(tmp)}`, timeout_secs: 30 },
          signal,
        ),
      signal,
    );
    if (mk.exit_code !== 0) {
      throw new Error(`Failed to prepare upload for "${path}": ${mk.stderr || mk.stdout}`);
    }
    try {
      for (let offset = 0; offset < content.byteLength; offset += CHUNK_RAW_BYTES) {
        const slice = content.subarray(offset, Math.min(offset + CHUNK_RAW_BYTES, content.byteLength));
        const b64 = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString("base64");
        const step = await withAutoWake(
          () =>
            client.exec(
              sandboxId,
              { cmd: `base64 -d >> ${shellQuote(tmp)}`, stdin: b64, timeout_secs: 60 },
              signal,
            ),
          signal,
        );
        if (step.exit_code !== 0) {
          throw new Error(`Failed to write chunk for "${path}": ${step.stderr || step.stdout}`);
        }
      }
      const move = await withAutoWake(
        () =>
          client.exec(
            sandboxId,
            { cmd: `mv -f -- ${shellQuote(tmp)} ${shellQuote(path)}`, timeout_secs: 30 },
            signal,
          ),
        signal,
      );
      if (move.exit_code !== 0) {
        throw new Error(`Failed to finalize "${path}": ${move.stderr || move.stdout}`);
      }
    } catch (error) {
      await client.exec(sandboxId, { cmd: `rm -f -- ${shellQuote(tmp)}`, timeout_secs: 10 }).catch(() => {});
      throw error;
    }
  }

  return {
    workspaceRoot,
    extensions: {
      sandboxId,
      name: sandboxName,
      deleteWhenIdle,
      previewUrl: (port, subpath) => client.previewUrl(sandboxId, port, subpath),
      createPreviewUrl: async (port, opts) => {
        const minted = await client.createPreviewToken(sandboxId, { port, ttl_secs: opts?.ttlSecs });
        return {
          sandboxId,
          url: withPreviewPath(minted.url, opts?.path),
          port: minted.port,
          expiresAt: new Date(minted.expires_at_unix * 1000).toISOString(),
        };
      },
      setNetworkPolicy: async (policy) => {
        const translated = translateEveNetworkPolicy(policy);
        if (!translated) throw new Error("networkPolicy is required");
        activeNetworkPolicy = translated;
        await withAutoWake(() => client.updateNetworkPolicy(sandboxId, translated));
      },
      hibernate: async () => {
        try {
          await client.hibernateSandbox(sandboxId);
        } catch (error) {
          if (!isAlreadyHibernatedOrStopped(error)) throw error;
        }
      },
    },
    async spawn(options): Promise<SandboxProcess> {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
      }
      if (options.stdin === true) {
        throw new Error("The ring0 sandbox provider does not support interactive stdin on spawn.");
      }
      const pidFile = `${PID_FILE_PREFIX}${randomUUID()}.pid`;
      const quotedPid = shellQuote(pidFile);
      const innerCommand = `${envExportsPrefix(options.env)}${options.command}`;
      const wrapped = `echo "$$" > ${quotedPid}; bash -lc ${shellQuote(innerCommand)}; status=$?; rm -f ${quotedPid}; exit $status`;
      const envPayload = Object.keys(options.env).length > 0 ? options.env : undefined;

      const controller = new AbortController();
      let killed = false;
      const kill = async () => {
        if (killed) return;
        killed = true;
        controller.abort();
        await killRemote(pidFile);
      };

      const onAbort = () => {
        void kill();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const runSignal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;

      let stdoutCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;
      let stderrCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;
      let closed = false;
      const closeStreams = () => {
        if (closed) return;
        closed = true;
        stdoutCtrl?.close();
        stderrCtrl?.close();
      };
      const failStreams = (error: unknown) => {
        if (closed) return;
        closed = true;
        stdoutCtrl?.error(error);
        stderrCtrl?.error(error);
      };

      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          stdoutCtrl = c;
        },
      });
      const stderr = new ReadableStream<Uint8Array>({
        start(c) {
          stderrCtrl = c;
        },
      });

      const response = await withAutoWake(
        () =>
          client
            .execStream(
              sandboxId,
              {
                cmd: wrapped,
                cwd: options.workingDirectory,
                env: envPayload,
                timeout_secs: commandTimeoutSecs,
              },
              runSignal,
            )
            .catch(async (error: unknown) => {
              if (error instanceof Ring0Error && error.status === 404) {
                const jsonRes = await client.exec(
                  sandboxId,
                  {
                    cmd: wrapped,
                    cwd: options.workingDirectory,
                    env: envPayload,
                    timeout_secs: commandTimeoutSecs,
                  },
                  runSignal,
                );
                return new Response(JSON.stringify(jsonRes), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              }
              throw error;
            }),
        runSignal,
      );

      const contentType = response.headers.get("content-type") ?? "";
      const waitPromise = (async (): Promise<{ exitCode: number }> => {
        try {
          if (contentType.includes("text/event-stream") && response.body) {
            let exitCode = 0;
            for await (const frame of parseSseStream(response.body)) {
              const payload = frame.data
                ? (JSON.parse(frame.data) as { readonly data?: string; readonly exit_code?: number })
                : {};
              if (frame.event === "stdout" && payload.data) {
                stdoutCtrl?.enqueue(encoder.encode(payload.data));
              } else if (frame.event === "stderr" && payload.data) {
                stderrCtrl?.enqueue(encoder.encode(payload.data));
              } else if (frame.event === "exit") {
                exitCode = typeof payload.exit_code === "number" ? payload.exit_code : 0;
              }
            }
            closeStreams();
            return { exitCode };
          }
          const result = (await response.json()) as {
            readonly exit_code: number;
            readonly stdout: string;
            readonly stderr: string;
          };
          if (result.stdout) stdoutCtrl?.enqueue(encoder.encode(result.stdout));
          if (result.stderr) stderrCtrl?.enqueue(encoder.encode(result.stderr));
          closeStreams();
          return { exitCode: result.exit_code };
        } catch (error) {
          failStreams(error);
          throw error;
        } finally {
          options.signal?.removeEventListener("abort", onAbort);
        }
      })();
      waitPromise.catch(() => {});

      return {
        stdout,
        stderr,
        wait: () => waitPromise,
        kill,
      };
    },
    async readFile({ signal, path }) {
      try {
        return await withAutoWake(
          () => client.readFileBytes(sandboxId, path, { max_bytes: MAX_READ_BYTES }, signal),
          signal,
        );
      } catch (error) {
        if (!(error instanceof Ring0Error)) throw error;
        if (error.status !== 404 && error.status !== 400 && error.status !== 502) throw error;
        const probe = await withAutoWake(
          () =>
            client.exec(
              sandboxId,
              {
                cmd: `p=${shellQuote(path)}; if [ ! -e "$p" ]; then exit 43; elif [ -d "$p" ]; then exit 44; else exit 0; fi`,
                timeout_secs: 15,
              },
              signal,
            ),
          signal,
        );
        if (probe.exit_code === 43) return null;
        if (probe.exit_code === 44) {
          throw new Error(`EISDIR: illegal operation on a directory, read "${path}"`);
        }
        throw error;
      }
    },
    async writeFiles({ signal, files }) {
      if (files.length === 0) return;
      await runLimited(files, 4, async (file) => {
        if (file.content.byteLength > DIRECT_WRITE_LIMIT_BYTES) {
          await writeLargeFile(file.path, file.content, signal);
          return;
        }
        const base64 = Buffer.from(
          file.content.buffer,
          file.content.byteOffset,
          file.content.byteLength,
        ).toString("base64");
        await withAutoWake(
          () => client.writeFile(sandboxId, { path: file.path, content_base64: base64 }, signal),
          signal,
        );
      });
    },
    async removePath({ signal, force, path, recursive }) {
      const flags = `${recursive ? "r" : ""}${force ? "f" : ""}`;
      const cmd = flags ? `rm -${flags} -- ${shellQuote(path)}` : `rm -- ${shellQuote(path)}`;
      const result = await withAutoWake(
        () => client.exec(sandboxId, { cmd, timeout_secs: 30 }, signal),
        signal,
      );
      if (result.exit_code !== 0) {
        throw new Error(`Failed to remove "${path}" from ring0 sandbox: ${result.stderr || result.stdout}`);
      }
    },
    async stop() {
      try {
        await client.hibernateSandbox(sandboxId);
      } catch (error) {
        if (!isAlreadyHibernatedOrStopped(error)) throw error;
      }
    },
    async close() {},
  };
}

/** Eve 1.6 sandbox provider backed by ring0.run bare-metal KVM microVMs. */
export const Ring0Sandbox = defineSandboxProvider<
  Ring0SandboxEnvironmentOptions,
  Ring0SandboxOpenOptions | undefined,
  Ring0PreparedArtifact,
  Ring0SessionState,
  Ring0SandboxExtensions
>({
  name: "ring0",
  stateProtocolVersion: 1,
  environment(options) {
    const workspaceRoot = options.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
    const defaultSize = options.size ?? DEFAULT_SIZE;
    const defaultIdleHibernateSecs = options.idleHibernateSecs ?? DEFAULT_IDLE_HIBERNATE_SECS;
    const defaultHardTtlSecs = options.hardTtlSecs ?? DEFAULT_HARD_TTL_SECS;
    const commandTimeoutSecs = options.commandTimeoutSecs ?? DEFAULT_COMMAND_TIMEOUT_SECS;
    const archiveTemplateSnapshots = options.archiveTemplateSnapshots ?? true;
    const namePrefix = options.namePrefix ?? RING0_SESSION_PREFIX;
    const templatePrefix = options.templatePrefix ?? RING0_TEMPLATE_PREFIX;

    const getClient = (retryAttempts?: number): Ring0Client => {
      const apiKey = options.apiKey ?? process.env.RING0_API_KEY?.trim() ?? "";
      if (!apiKey) {
        throw new Error("RING0_API_KEY is required to run the ring0 sandbox provider.");
      }
      return createRing0Client({
        apiKey,
        apiUrl: options.apiUrl ?? process.env.RING0_API_URL,
        edgeUrl: options.edgeUrl ?? process.env.RING0_EDGE_URL,
        retryAttempts,
        ...(options.retryBaseMs !== undefined ? { retryBaseMs: options.retryBaseMs } : {}),
        fetch: options.fetch,
      });
    };

    const findLiveByName = async (
      client: Ring0Client,
      sandboxName: string,
      signal?: AbortSignal,
    ): Promise<Ring0SandboxRecord[]> => {
      const all = await client.listSandboxes(signal);
      return sortOldestFirst(all.filter((s) => s.name === sandboxName && isLiveState(s.state)));
    };

    const ensureWorkspaceRoot = async (
      client: Ring0Client,
      sandboxId: string,
      signal?: AbortSignal,
    ): Promise<void> => {
      const result = await client.exec(
        sandboxId,
        { cmd: `mkdir -p -- ${shellQuote(workspaceRoot)}`, timeout_secs: 30 },
        signal,
      );
      if (result.exit_code !== 0) {
        throw new Error(
          `Failed to create workspace root "${workspaceRoot}" in ring0 sandbox: ${result.stderr || result.stdout}`,
        );
      }
    };

    return {
      toolSessions: true,

      async prepare(ctx) {
        const client = getClient(10);
        if (options.template) {
          const tpl = options.template;
          const baseImage = tpl.baseImage ?? "ubuntu-24.04";
          const warmPoolTier = tpl.warmPoolTier ?? defaultWarmPoolTier(defaultSize);
          const key = ctx
            .templateKey({
              slug: tpl.slug,
              baseImage,
              setupScript: tpl.setupScript ?? "",
              size: defaultSize,
              workspaceRoot,
              version: 2,
            })
            .slice(0, 32);
          const resourcesBase64 = bundleResourcesBase64(await ctx.resourcesDirectory());
          const script = buildNativeTemplateScript({
            key,
            workspaceRoot,
            resourcesBase64,
            setupScript: tpl.setupScript,
          });
          if (Buffer.byteLength(script, "utf8") <= RING0_TEMPLATE_SCRIPT_MAX_BYTES) {
            const existing = await client.getTemplate(tpl.slug);
            const templateEnv = { HOME: "/root", ...SANDBOX_AGENT_ENV };
            if (
              existing &&
              extractAgentTemplateKey(existing.setup_script) === key &&
              existing.build_status === "ready" &&
              existing.latest_version > 0
            ) {
              if (
                (tpl.warmPoolSize !== undefined && tpl.warmPoolSize !== existing.warm_pool_size) ||
                (tpl.warmPoolTier !== undefined && tpl.warmPoolTier !== existing.warm_pool_tier)
              ) {
                await client.updateTemplate(tpl.slug, {
                  ...(tpl.warmPoolSize !== undefined ? { warm_pool_size: tpl.warmPoolSize } : {}),
                  ...(tpl.warmPoolTier !== undefined ? { warm_pool_tier: tpl.warmPoolTier } : {}),
                });
              }
              const ref = `${tpl.slug}@v${existing.latest_version}`;
              ctx.log(`reusing ring0 template "${ref}"`);
              return { snapshotId: null, templateRef: ref };
            }

            let built: Ring0TemplateRecord;
            if (existing) {
              ctx.log(`building ring0 template "${tpl.slug}"`);
              try {
                await client.updateTemplate(tpl.slug, {
                  setup_script: script,
                  env_vars: templateEnv,
                  ...(tpl.warmPoolSize !== undefined ? { warm_pool_size: tpl.warmPoolSize } : {}),
                  ...(tpl.warmPoolTier !== undefined ? { warm_pool_tier: tpl.warmPoolTier } : {}),
                });
                built = await client.buildTemplate(tpl.slug, { build_async: false });
              } catch (error) {
                if (
                  error instanceof Ring0Error &&
                  error.kind === "capacity" &&
                  existing.build_status === "ready" &&
                  existing.latest_version > 0
                ) {
                  const fallback = `${tpl.slug}@v${existing.latest_version}`;
                  ctx.log(
                    `ring0 capacity exhausted while rebuilding "${tpl.slug}"; keeping existing ready "${fallback}" (${error.message})`,
                  );
                  return { snapshotId: null, templateRef: fallback };
                }
                throw error;
              }
            } else {
              ctx.log(`creating ring0 template "${tpl.slug}" (${baseImage})`);
              built = await client.createTemplate({
                name: tpl.name ?? tpl.slug,
                slug: tpl.slug,
                base_image: baseImage,
                setup_script: script,
                env_vars: templateEnv,
                warm_pool_size: tpl.warmPoolSize ?? 0,
                warm_pool_tier: warmPoolTier,
                build: true,
                build_async: false,
              });
            }
            if (built.build_status !== "ready") {
              built = await waitForNativeTemplate(client, tpl.slug);
            }
            const ref = `${tpl.slug}@v${built.latest_version}`;
            ctx.log(`ring0 template "${ref}" ready`);
            return { snapshotId: null, templateRef: ref };
          }
          ctx.log(
            `ring0 template "${tpl.slug}" setup_script exceeds ${RING0_TEMPLATE_SCRIPT_MAX_BYTES} bytes; falling back to snapshot template`,
          );
        }

        if (ctx.isEmpty) return { snapshotId: null, templateRef: null };
        const templateLabel = `${templatePrefix}${ctx
          .templateKey({ size: defaultSize, workspaceRoot, version: 1 })
          .slice(0, 32)}`;

        const [existingSnapshots, existingSandboxes] = await Promise.all([
          client.listSnapshots(),
          client.listSandboxes(),
        ]);
        const backingSandboxIds = new Set(existingSandboxes.map((s) => s.id));
        const usable = existingSnapshots.filter(
          (s) => s.label === templateLabel && backingSandboxIds.has(s.sandbox_id),
        );
        const cached = usable.find((s) => s.uploaded_to_r2) ?? usable[0];
        if (cached) {
          ctx.log("reusing prepared sandbox template");
          return { snapshotId: cached.snapshot_id, templateRef: null };
        }

        ctx.log(`creating template microVM "${templateLabel}" (${defaultSize})`);
        const builder = await client.createSandbox({
          name: templateLabel,
          size: defaultSize,
          idle_hibernate_secs: 600,
          hard_ttl_secs: 1800,
          env_vars: { HOME: "/root", ...SANDBOX_AGENT_ENV },
          network_policy: OPEN_POLICY,
        });

        try {
          await ensureWorkspaceRoot(client, builder.id);
          const connection = createRing0Connection(
            client,
            builder.id,
            templateLabel,
            workspaceRoot,
            commandTimeoutSecs,
          );
          await ctx.populate(connection);
          await client.exec(builder.id, { cmd: "sync", timeout_secs: 30 });
          ctx.log(`snapshotting template "${templateLabel}"`);
          const snapshot = await client.createSnapshot(builder.id, {
            label: templateLabel,
            upload_to_r2: archiveTemplateSnapshots,
          });
          await client.stopSandbox(builder.id, { take_final_snapshot: false });
          return { snapshotId: snapshot.snapshot_id, templateRef: null };
        } catch (error) {
          await client.destroySandbox(builder.id).catch((cleanupError: unknown) => {
            ctx.log(`could not destroy failed template microVM ${builder.id}: ${String(cleanupError)}`);
          });
          throw error;
        }
      },

      async start(ctx, openOptions, rawArtifact) {
        const artifact = parseArtifact(rawArtifact);
        const client = getClient();
        const sandboxName = ring0SessionName(ctx.session.id, namePrefix);
        const deleteWhenIdle = openOptions?.whenIdle === "delete";
        const policy = translateEveNetworkPolicy(openOptions?.networkPolicy ?? options.networkPolicy);
        const opened = (sandbox: Ring0SandboxRecord) => ({
          connection: createRing0Connection(
            client,
            sandbox.id,
            sandboxName,
            workspaceRoot,
            commandTimeoutSecs,
            deleteWhenIdle,
            policy,
          ),
          state: {
            version: 1,
            sandboxId: sandbox.id,
            sandboxName,
            deleteWhenIdle,
          } satisfies Ring0SessionState,
        });

        const existing = await findLiveByName(client, sandboxName);
        const firstExisting = existing[0];
        if (firstExisting) {
          const awake = await ensureAwake(client, firstExisting);
          if (policy) await client.updateNetworkPolicy(awake.id, policy);
          return opened(awake);
        }

        const mergedEnv: Record<string, string> = {
          HOME: "/root",
          ...SANDBOX_AGENT_ENV,
          ...options.env,
          ...openOptions?.env,
        };

        let created: Ring0SandboxRecord;
        try {
          created = await client.createSandbox({
            name: sandboxName,
            size: openOptions?.size ?? defaultSize,
            ...(artifact.templateRef
              ? { template: artifact.templateRef }
              : { from_snapshot: artifact.snapshotId ?? undefined }),
            idle_hibernate_secs: openOptions?.idleHibernateSecs ?? defaultIdleHibernateSecs,
            hard_ttl_secs: openOptions?.hardTtlSecs ?? defaultHardTtlSecs,
            env_vars: mergedEnv,
            network_policy: policy,
          });
        } catch (error) {
          if (artifact.templateRef && isTemplateMissingError(error)) {
            throw new SandboxTemplateNotProvisionedError({
              providerName: "ring0",
              reason: error instanceof Error ? error.message : String(error),
              templateKey: artifact.templateRef,
            });
          }
          if (artifact.snapshotId && isSnapshotMissingError(error)) {
            throw new SandboxTemplateNotProvisionedError({
              providerName: "ring0",
              reason: error instanceof Error ? error.message : String(error),
              templateKey: artifact.snapshotId,
            });
          }
          if (isConflictError(error)) {
            const raced = (await findLiveByName(client, sandboxName))[0];
            if (raced) return opened(await ensureAwake(client, raced));
          }
          throw error;
        }

        const concurrent = await findLiveByName(client, sandboxName);
        const winner = concurrent[0];
        if (winner && winner.id !== created.id) {
          await client.destroySandbox(created.id).catch(() => {});
          return opened(await ensureAwake(client, winner));
        }

        const awake = await ensureAwake(client, created);
        if (!artifact.snapshotId && !artifact.templateRef) {
          await ensureWorkspaceRoot(client, awake.id);
        }
        return opened(awake);
      },

      async resume(_ctx, _rawArtifact, rawState) {
        const state = parseSessionState(rawState);
        if (!state) {
          throw new SandboxSessionGoneError("Ring0 sandbox session state is invalid.");
        }
        const client = getClient();
        let record: Ring0SandboxRecord;
        try {
          record = await client.getSandbox(state.sandboxId);
        } catch (error) {
          if (isNotFoundError(error)) {
            throw new SandboxSessionGoneError(`Ring0 sandbox "${state.sandboxId}" no longer exists.`);
          }
          throw error;
        }
        if (!isLiveState(record.state)) {
          throw new SandboxSessionGoneError(
            `Ring0 sandbox "${state.sandboxId}" is ${record.state} and cannot resume.`,
          );
        }
        try {
          await ensureAwake(client, record);
        } catch (error) {
          if (isNotFoundError(error) || isSnapshotMissingError(error)) {
            throw new SandboxSessionGoneError(
              `Ring0 sandbox "${state.sandboxId}" could not wake: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          throw error;
        }
        const policy = translateEveNetworkPolicy(options.networkPolicy);
        if (policy) {
          await client.updateNetworkPolicy(state.sandboxId, policy);
        }
        return createRing0Connection(
          client,
          state.sandboxId,
          state.sandboxName,
          workspaceRoot,
          commandTimeoutSecs,
          state.deleteWhenIdle,
          policy,
        );
      },

      async onSessionIdle(ctx, rawState, { signal }) {
        const client = getClient();
        const state = parseSessionState(rawState);
        const sandboxName = state?.sandboxName ?? ring0SessionName(ctx.session.id, namePrefix);

        if (state?.deleteWhenIdle) {
          try {
            await client.destroySandbox(state.sandboxId, signal);
          } catch (error) {
            if (!isNotFoundError(error)) throw error;
          }
          console.log(JSON.stringify({ event: "sandbox.deleted_when_idle", sandbox: sandboxName }));
          return;
        }

        let target: Ring0SandboxRecord | undefined;
        if (state) {
          try {
            target = await client.getSandbox(state.sandboxId, signal);
          } catch (error) {
            if (!isNotFoundError(error)) throw error;
          }
        } else {
          target = (await findLiveByName(client, sandboxName, signal))[0];
        }

        if (target?.state !== "running") return;
        try {
          await client.hibernateSandbox(target.id, undefined, signal);
        } catch (error) {
          if (!isAlreadyHibernatedOrStopped(error)) throw error;
        }
      },

      async onSessionEnd(ctx, rawState, { signal }) {
        const client = getClient();
        const state = parseSessionState(rawState);
        const sandboxName = state?.sandboxName ?? ring0SessionName(ctx.session.id, namePrefix);
        const ids = new Set<string>();
        if (state?.sandboxId) ids.add(state.sandboxId);
        const listed = await client.listSandboxes(signal).catch(() => [] as Ring0SandboxRecord[]);
        for (const sandbox of listed) {
          if (sandbox.name === sandboxName) ids.add(sandbox.id);
        }
        for (const id of ids) {
          try {
            await client.destroySandbox(id, signal);
          } catch (error) {
            if (!isNotFoundError(error)) throw error;
          }
        }
      },
    };
  },
});
