/**
 * A small client for the ring0.run Control Plane API (`/api/v1`): the bare-metal
 * KVM microVMs the agent's sandbox and every job run on, their template snapshots,
 * the environments that hold each project's secrets, and Safe YOLO egress
 * policies. Takes `fetch` so tests run without the network.
 */

export const DEFAULT_RING0_API_URL = "https://api.ring0.run";
export const DEFAULT_RING0_EDGE_URL = "https://on.ring0.run";

export type Ring0SandboxSize = "micro" | "small" | "default" | "large" | "xlarge";
export type Ring0WarmPoolTier = "micro" | "small" | "default";
export type Ring0TemplateBuildStatus = "pending" | "building" | "ready" | "failed";
export type Ring0SandboxState = "creating" | "running" | "hibernated" | "stopped" | "error";
export type Ring0OutboundMode = "open" | "deny" | "allow";
export type Ring0InboundMode = "ring0-only" | "open";
export type Ring0WakeReason = "clean_hibernate" | "crash_rollback" | "live_fork";

export interface Ring0CredentialRule {
  readonly domain: string;
  readonly methods?: readonly string[];
  readonly path_prefix?: string;
  readonly header_name: string;
  readonly placeholder: string;
  readonly secret_ref: string;
  readonly forward_url?: string;
  readonly attach_oidc_token?: boolean;
}

export interface Ring0BudgetRule {
  readonly id: string;
  readonly domain: string;
  readonly methods?: readonly string[];
  readonly path_prefix?: string;
  readonly max_requests: number;
  readonly window_secs: number;
}

export interface Ring0ApprovalRule {
  readonly id: string;
  readonly domain: string;
  readonly methods?: readonly string[];
  readonly path_prefix?: string;
  readonly webhook_url?: string;
  readonly timeout_secs?: number;
}

export interface Ring0NetworkPolicy {
  readonly outbound?: Ring0OutboundMode;
  readonly inbound?: Ring0InboundMode;
  readonly allow_domains?: readonly string[];
  readonly credentials?: readonly Ring0CredentialRule[];
  readonly budgets?: readonly Ring0BudgetRule[];
  readonly approvals?: readonly Ring0ApprovalRule[];
}

export interface Ring0SandboxRecord {
  readonly id: string;
  readonly name?: string;
  readonly size: Ring0SandboxSize;
  readonly region: string;
  readonly state: Ring0SandboxState;
  readonly nested_kvm: boolean;
  readonly generation: number;
  readonly node_id: string;
  readonly guest_ip?: string;
  readonly vlan_id?: string;
  readonly vlan_slug?: string;
  readonly vlan_ip?: string;
  readonly ssh_command: string;
  readonly preview_base_url: string;
  readonly idle_hibernate_secs: number;
  readonly hard_ttl_secs: number;
  readonly last_state_change_unix: number;
  readonly created_at: string;
}

export interface CreateRing0SandboxRequest {
  readonly name?: string;
  readonly size?: Ring0SandboxSize;
  readonly region?: string;
  readonly nested_kvm?: boolean;
  readonly from_snapshot?: string;
  readonly template?: string;
  readonly environment?: string;
  readonly vlan?: string;
  readonly idle_hibernate_secs?: number;
  readonly hard_ttl_secs?: number;
  readonly env_vars?: Readonly<Record<string, string>>;
  readonly setup_script?: string;
  readonly network_policy?: Ring0NetworkPolicy;
}

export interface Ring0VlanMember {
  readonly sandbox_id: string;
  readonly name?: string;
  readonly state: string;
  readonly vlan_ip?: string;
  readonly internal_dns?: string;
}

export interface Ring0VlanRecord {
  readonly id: string;
  readonly org_id: string;
  readonly slug: string;
  readonly name: string;
  readonly cidr: string;
  readonly is_default: boolean;
  readonly member_count: number;
  readonly running_count: number;
  readonly members: readonly Ring0VlanMember[];
}

export interface Ring0VlanTailscaleStatus {
  readonly vlan_id: string;
  readonly state: string;
  readonly tailscale_ip?: string | null;
  readonly hostname?: string | null;
  readonly advertise_vlan_routes: boolean;
  readonly accept_tailnet_routes: boolean;
  readonly allowed_tailnet_cidrs: readonly string[];
  readonly advertised_routes: readonly string[];
  readonly peer_count: number;
  readonly last_error?: string | null;
}

export interface Ring0VlanTailscaleView {
  readonly vlan_id: string;
  readonly vlan_slug: string;
  readonly vlan_cidr: string;
  readonly configured: boolean;
  readonly status: Ring0VlanTailscaleStatus;
}

export interface ConfigureRing0VlanTailscaleRequest {
  readonly auth_key?: string;
  readonly hostname?: string;
  readonly advertise_vlan_routes?: boolean;
  readonly accept_tailnet_routes?: boolean;
  readonly allowed_tailnet_cidrs?: readonly string[];
}

export interface UpdateRing0SandboxRequest {
  readonly name?: string;
  readonly idle_hibernate_secs?: number;
  readonly hard_ttl_secs?: number;
}

export interface Ring0ExecRequest {
  readonly cmd: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeout_secs?: number;
  readonly stdin?: string;
  readonly max_output_bytes?: number;
}

export interface Ring0ExecResponse {
  readonly exit_code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly duration_ms: number;
  readonly truncated: boolean;
}

export interface Ring0HibernateResponse {
  readonly sandbox: Ring0SandboxRecord;
  readonly snapshot_id: string;
  readonly snapshot_ms: number;
  readonly local_nvme_mib: number;
  readonly r2_zstd_mib: number;
}

export interface Ring0WakeResponse {
  readonly sandbox: Ring0SandboxRecord;
  readonly wake_ms: number;
  readonly generation: number;
}

export interface Ring0StopResponse {
  readonly sandbox: Ring0SandboxRecord;
  readonly snapshot_id: string;
}

export interface Ring0SnapshotRecord {
  readonly snapshot_id: string;
  readonly sandbox_id: string;
  readonly label: string;
  readonly delta_mib: number;
  readonly uploaded_to_r2: boolean;
  readonly created_at: string;
}

export interface Ring0TemplateVersion {
  readonly version: number;
  readonly snapshot_id: string;
  readonly r2_sandbox_id?: string | null;
  readonly r2_snapshot_name?: string | null;
  readonly delta_mib: number;
  readonly created_at: string;
}

export interface Ring0TemplateRecord {
  readonly id: string;
  readonly org_id: string;
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly base_image: string;
  readonly dockerfile?: string;
  readonly setup_script?: string;
  readonly env_vars?: Readonly<Record<string, string>>;
  readonly latest_version: number;
  readonly latest_snapshot_id?: string | null;
  readonly r2_sandbox_id?: string | null;
  readonly r2_snapshot_name?: string | null;
  readonly build_status: Ring0TemplateBuildStatus;
  readonly build_log?: string;
  readonly build_error?: string | null;
  readonly warm_pool_size: number;
  readonly warm_pool_tier: Ring0WarmPoolTier;
  readonly versions: readonly Ring0TemplateVersion[];
  readonly created_at: string;
  readonly updated_at: string;
}

export interface Ring0OfficialTemplate {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly base_image: string;
  readonly official: boolean;
  readonly is_default: boolean;
  readonly default_size: Ring0SandboxSize;
  readonly tags: readonly string[];
}

export interface Ring0TemplatesListResponse {
  readonly templates: readonly Ring0TemplateRecord[];
  readonly official_templates: readonly Ring0OfficialTemplate[];
}

export interface CreateRing0TemplateRequest {
  readonly name: string;
  readonly slug?: string;
  readonly description?: string;
  readonly base_image?: string;
  readonly dockerfile?: string;
  readonly setup_script?: string;
  readonly env_vars?: Readonly<Record<string, string>>;
  readonly warm_pool_size?: number;
  readonly warm_pool_tier?: Ring0WarmPoolTier;
  readonly build?: boolean;
  readonly build_async?: boolean;
}

export interface UpdateRing0TemplateRequest {
  readonly description?: string;
  readonly dockerfile?: string;
  readonly setup_script?: string;
  readonly env_vars?: Readonly<Record<string, string>>;
  readonly warm_pool_size?: number;
  readonly warm_pool_tier?: Ring0WarmPoolTier;
}

export interface BuildRing0TemplateRequest {
  readonly build_async?: boolean;
}

export interface Ring0WriteFileRequest {
  readonly path: string;
  readonly content?: string;
  readonly content_base64?: string;
  readonly mode?: number;
}

export interface Ring0WriteFileResponse {
  readonly path: string;
  readonly bytes_written: number;
}

export interface Ring0SecretView {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly allowed_domains: readonly string[];
  readonly value_preview: string;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

/** What ring0 shows in place of a variable's value, and what a write sends to keep the stored one. */
export const RING0_REDACTED = "[REDACTED]";

/** A named set of variables: a microVM created with `environment` starts with them in its environment. */
export interface Ring0EnvironmentView {
  readonly name: string;
  /**
   * Every variable by name. ring0 shows RING0_REDACTED for a value it takes for a secret and the stored
   * value for any other, so read the names and never hand the values on.
   */
  readonly env_vars: Readonly<Record<string, string>>;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PutRing0EnvironmentRequest {
  /**
   * The whole set: a variable left out is deleted, and RING0_REDACTED as a value keeps the one stored
   * under that name.
   */
  readonly env_vars: Readonly<Record<string, string>>;
}

export interface Ring0PreviewTokenRequest {
  readonly port: number;
  /** Token lifetime in seconds. ring0 defaults to 3600 (1h) and clamps at 86400 (24h). */
  readonly ttl_secs?: number;
}

export interface Ring0PreviewTokenResponse {
  readonly url: string;
  readonly token: string;
  readonly port: number;
  readonly expires_at_unix: number;
}

export type Ring0PreviewPortAuthMode = "private" | "password" | "key" | "public_webhook";

export interface Ring0PreviewPortInput {
  readonly port: number;
  readonly auth_mode: Ring0PreviewPortAuthMode;
  readonly label?: string;
}

export interface Ring0PreviewPortRecord {
  readonly port: number;
  readonly auth_mode: Ring0PreviewPortAuthMode;
  readonly label?: string;
  readonly preview_url?: string;
}

export interface Ring0PreviewPortsResponse {
  readonly sandbox_id: string;
  readonly preview_ports: readonly Ring0PreviewPortRecord[];
}

export interface Ring0BalanceSummary {
  readonly credits_remaining_usd?: number;
  readonly remaining_credits_usd?: number;
  readonly current_burn_rate_usd_per_hr: number;
  readonly running_sandboxes: number;
  readonly hibernated_sandboxes: number;
  readonly stopped_sandboxes: number;
  readonly max_concurrent_sandboxes?: number;
  readonly max_active_vcpus?: number;
  readonly max_active_ram_mib?: number;
  readonly max_stored_sandboxes?: number;
}

export interface Ring0ClientOptions {
  readonly apiKey: string;
  readonly apiUrl?: string;
  readonly edgeUrl?: string;
  readonly timeoutMs?: number;
  readonly retryAttempts?: number;
  readonly retryBaseMs?: number;
  /** Whether to retry capacity/plan-limit 429s in-client. Defaults to true; set false for background schedulers that hold on Retry-After. */
  readonly retryCapacity?: boolean;
  readonly fetch?: typeof globalThis.fetch;
}

/** Classification of ring0 errors so callers separate transient capacity waits from plan limits and hard failures. */
export type Ring0ErrorKind = "capacity" | "plan_limit" | "transient" | "fatal";

const PLAN_LIMIT_RE =
  /concurrency_limit_exceeded|active_vcpu_limit_exceeded|active_ram_limit_exceeded|stored_sandbox_limit_exceeded/i;
const CAPACITY_RE = /resource_?exhausted|no compute node|capacity/i;

export function classifyRing0Error(status: number, code: string, message: string): Ring0ErrorKind {
  const combined = `${code} ${message}`;
  if (status === 429 && PLAN_LIMIT_RE.test(combined)) return "plan_limit";
  if (status === 429) return "capacity";
  if (status === 400 && /template_build_failed/i.test(code) && CAPACITY_RE.test(combined)) return "capacity";
  if (
    status === 408 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 0
  ) {
    return "transient";
  }
  return "fatal";
}

/** Parses an HTTP Retry-After header value (seconds or HTTP-date) into positive seconds. */
export function parseRetryAfterSecs(header: string | null, nowMs: number = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Math.ceil(Number(trimmed));
    return Number.isFinite(secs) && secs > 0 ? secs : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const secs = Math.ceil((dateMs - nowMs) / 1000);
    return secs > 0 ? secs : undefined;
  }
  return undefined;
}

export class Ring0Error extends Error {
  override readonly name = "Ring0Error";
  readonly status: number;
  readonly code: string;
  readonly body: unknown;
  readonly operation: string;
  readonly kind: Ring0ErrorKind;
  readonly retryAfterSecs: number | undefined;

  constructor(
    operation: string,
    status: number,
    code: string,
    message: string,
    body?: unknown,
    retryAfterSecs?: number,
  ) {
    super(`ring0 ${operation}: ${status} ${code} ${message}`.trim());
    this.status = status;
    this.code = code;
    this.body = body;
    this.operation = operation;
    this.kind = classifyRing0Error(status, code, message);
    this.retryAfterSecs = retryAfterSecs;
  }
}

export interface Ring0Client {
  readonly apiUrl: string;
  readonly edgeUrl: string;
  previewUrl(sandboxId: string, port: number, subpath?: string): string;
  createPreviewToken(
    id: string,
    request: Ring0PreviewTokenRequest,
    signal?: AbortSignal,
  ): Promise<Ring0PreviewTokenResponse>;
  setPreviewPorts(
    id: string,
    ports: readonly Ring0PreviewPortInput[],
    signal?: AbortSignal,
  ): Promise<Ring0PreviewPortsResponse>;
  listSandboxes(signal?: AbortSignal): Promise<Ring0SandboxRecord[]>;
  getSandbox(id: string, signal?: AbortSignal): Promise<Ring0SandboxRecord>;
  createSandbox(request: CreateRing0SandboxRequest, signal?: AbortSignal): Promise<Ring0SandboxRecord>;
  updateSandbox(
    id: string,
    patch: UpdateRing0SandboxRequest,
    signal?: AbortSignal,
  ): Promise<Ring0SandboxRecord>;
  destroySandbox(id: string, signal?: AbortSignal): Promise<void>;
  hibernateSandbox(
    id: string,
    opts?: { readonly upload_to_r2?: boolean },
    signal?: AbortSignal,
  ): Promise<Ring0HibernateResponse>;
  wakeSandbox(
    id: string,
    opts?: { readonly reason?: Ring0WakeReason },
    signal?: AbortSignal,
  ): Promise<Ring0WakeResponse>;
  stopSandbox(
    id: string,
    opts?: { readonly take_final_snapshot?: boolean },
    signal?: AbortSignal,
  ): Promise<Ring0StopResponse>;
  exec(id: string, request: Ring0ExecRequest, signal?: AbortSignal): Promise<Ring0ExecResponse>;
  execStream(id: string, request: Ring0ExecRequest, signal?: AbortSignal): Promise<Response>;
  readFileBytes(
    id: string,
    path: string,
    opts?: { readonly max_bytes?: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  writeFile(
    id: string,
    request: Ring0WriteFileRequest,
    signal?: AbortSignal,
  ): Promise<Ring0WriteFileResponse>;
  updateNetworkPolicy(
    id: string,
    policy: Ring0NetworkPolicy,
    signal?: AbortSignal,
  ): Promise<{ readonly applied: boolean }>;
  listSnapshots(signal?: AbortSignal): Promise<Ring0SnapshotRecord[]>;
  createSnapshot(
    id: string,
    opts?: { readonly label?: string; readonly upload_to_r2?: boolean },
    signal?: AbortSignal,
  ): Promise<Ring0SnapshotRecord>;
  deleteSnapshot(snapshotId: string, signal?: AbortSignal): Promise<void>;
  listTemplates(signal?: AbortSignal): Promise<Ring0TemplatesListResponse>;
  /** A custom template by ID or slug, or undefined when none exists (or only an official template matches). */
  getTemplate(idOrSlug: string, signal?: AbortSignal): Promise<Ring0TemplateRecord | undefined>;
  createTemplate(request: CreateRing0TemplateRequest, signal?: AbortSignal): Promise<Ring0TemplateRecord>;
  updateTemplate(
    idOrSlug: string,
    patch: UpdateRing0TemplateRequest,
    signal?: AbortSignal,
  ): Promise<Ring0TemplateRecord>;
  buildTemplate(
    idOrSlug: string,
    opts?: BuildRing0TemplateRequest,
    signal?: AbortSignal,
  ): Promise<Ring0TemplateRecord>;
  deleteTemplate(idOrSlug: string, signal?: AbortSignal): Promise<void>;
  listSecrets(signal?: AbortSignal): Promise<Ring0SecretView[]>;
  createSecret(
    input: {
      readonly name: string;
      readonly value: string;
      readonly description?: string;
      readonly allowed_domains?: readonly string[];
    },
    signal?: AbortSignal,
  ): Promise<Ring0SecretView>;
  rotateSecret(
    name: string,
    input: {
      readonly value?: string;
      readonly description?: string;
      readonly allowed_domains?: readonly string[];
    },
    signal?: AbortSignal,
  ): Promise<Ring0SecretView>;
  deleteSecret(name: string, signal?: AbortSignal): Promise<void>;
  /** An environment by name, or undefined when there is none. */
  getEnvironment(name: string, signal?: AbortSignal): Promise<Ring0EnvironmentView | undefined>;
  /** Creates the environment or replaces its variables. It passes variables and nothing else. */
  putEnvironment(
    name: string,
    request: PutRing0EnvironmentRequest,
    signal?: AbortSignal,
  ): Promise<Ring0EnvironmentView>;
  listVlans(signal?: AbortSignal): Promise<Ring0VlanRecord[]>;
  createVlan(
    request: { readonly name: string; readonly slug?: string },
    signal?: AbortSignal,
  ): Promise<Ring0VlanRecord>;
  getVlanTailscale(idOrSlug: string, signal?: AbortSignal): Promise<Ring0VlanTailscaleView>;
  configureVlanTailscale(
    idOrSlug: string,
    request: ConfigureRing0VlanTailscaleRequest,
    signal?: AbortSignal,
  ): Promise<Ring0VlanTailscaleView>;
  getBalance(signal?: AbortSignal): Promise<Ring0BalanceSummary>;
}

function normalizeApiUrl(raw?: string): string {
  const clean = (raw || DEFAULT_RING0_API_URL).trim().replace(/\/+$/, "");
  return clean.endsWith("/api/v1") ? clean.slice(0, -"/api/v1".length) : clean;
}

function normalizeEdgeUrl(raw?: string): string {
  return (raw || DEFAULT_RING0_EDGE_URL).trim().replace(/\/+$/, "");
}

/**
 * Applies an optional relative path/query (such as `/dashboard` or `/report?view=1`) to a
 * minted ring0 preview URL while keeping its origin and `_token` query parameter intact.
 */
export function withPreviewPath(mintedUrl: string, path?: string): string {
  const trimmed = path?.trim();
  if (!trimmed || trimmed === "/") return mintedUrl;
  const base = new URL(mintedUrl);
  const token = base.searchParams.get("_token");
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (normalized.startsWith("//")) {
    throw new Error(`preview path must be relative to the sandbox origin: ${path}`);
  }
  const target = new URL(normalized, base.origin);
  if (target.origin !== base.origin) {
    throw new Error(`preview path must stay on the sandbox origin: ${path}`);
  }
  if (token) target.searchParams.set("_token", token);
  return target.toString();
}

function stripUndefined(record: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

function combinedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  if (signal && timeout) return AbortSignal.any([signal, timeout]);
  return signal ?? timeout;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function parseError(response: Response, operation: string): Promise<Ring0Error> {
  const text = await response.text().catch(() => "");
  const retryAfterSecs = parseRetryAfterSecs(response.headers?.get("retry-after") ?? null);
  let body: unknown = text;
  let code = `http_${response.status}`;
  let message = text || response.statusText;
  try {
    const parsed = text ? (JSON.parse(text) as unknown) : undefined;
    if (parsed && typeof parsed === "object") {
      body = parsed;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.error === "string") code = obj.error;
      if (typeof obj.message === "string") message = obj.message;
    }
  } catch {
    body = text;
  }
  return new Ring0Error(operation, response.status, code, message, body, retryAfterSecs);
}

const RETRYABLE_STATUS = new Set([408, 429, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 30_000;

export function createRing0Client(options: Ring0ClientOptions): Ring0Client {
  const apiUrl = normalizeApiUrl(options.apiUrl);
  const edgeUrl = normalizeEdgeUrl(options.edgeUrl);
  const apiKey = options.apiKey;
  const defaultTimeoutMs = options.timeoutMs ?? 60_000;
  const retryAttempts = options.retryAttempts ?? 5;
  const retryBaseMs = options.retryBaseMs ?? 1_000;
  const retryCapacityDefault = options.retryCapacity ?? true;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  async function rawRequest(
    operation: string,
    method: string,
    path: string,
    opts: {
      readonly body?: unknown;
      readonly headers?: Readonly<Record<string, string>>;
      readonly query?: Readonly<Record<string, string | number | undefined>>;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly retry?: boolean;
      readonly retryTemplateCapacity?: boolean;
    } = {},
  ): Promise<Response> {
    let url = `${apiUrl}/api/v1${path}`;
    if (opts.query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined) params.set(k, String(v));
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }

    const headers: Record<string, string> = {
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...opts.headers,
    };
    const serialized = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const maxAttempts = opts.retry ? Math.max(1, retryAttempts) : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method,
          headers,
          body: serialized,
          signal: combinedSignal(opts.signal, opts.timeoutMs ?? defaultTimeoutMs),
        });
      } catch (error) {
        if (attempt + 1 < maxAttempts && !opts.signal?.aborted) {
          const delayMs = Math.min(retryBaseMs * 2 ** attempt, 10_000);
          await sleep(delayMs, opts.signal);
          continue;
        }
        throw error;
      }
      if (response.ok) return response;
      const err = await parseError(response, operation);
      const canRetry =
        attempt + 1 < maxAttempts &&
        err.kind !== "plan_limit" &&
        ((RETRYABLE_STATUS.has(response.status) && (err.kind !== "capacity" || retryCapacityDefault)) ||
          (opts.retryTemplateCapacity === true && err.kind === "capacity"));
      if (canRetry) {
        const baseDelay = Math.min(retryBaseMs * 2 ** attempt, 10_000);
        const delayMs =
          err.retryAfterSecs !== undefined
            ? Math.min(err.retryAfterSecs * 1000, MAX_RETRY_DELAY_MS)
            : baseDelay;
        await sleep(delayMs, opts.signal);
        continue;
      }
      throw err;
    }
    throw new Ring0Error(operation, 0, "retry_exhausted", "request exhausted retries");
  }

  async function jsonRequest<T>(
    operation: string,
    method: string,
    path: string,
    opts: {
      readonly body?: unknown;
      readonly query?: Readonly<Record<string, string | number | undefined>>;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly retry?: boolean;
      readonly retryTemplateCapacity?: boolean;
    } = {},
  ): Promise<T> {
    const response = await rawRequest(operation, method, path, opts);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  return {
    apiUrl,
    edgeUrl,
    previewUrl(sandboxId: string, port: number, subpath = ""): string {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`invalid port: ${port}`);
      }
      const clean = subpath ? (subpath.startsWith("/") ? subpath : `/${subpath}`) : "";
      return `${edgeUrl}/s/${encodeURIComponent(sandboxId)}/${port}${clean}`;
    },
    createPreviewToken(id, request, signal) {
      if (!Number.isInteger(request.port) || request.port < 1 || request.port > 65535) {
        throw new Error(`invalid port: ${request.port}`);
      }
      if (request.ttl_secs !== undefined && (!Number.isFinite(request.ttl_secs) || request.ttl_secs <= 0)) {
        throw new Error(`invalid ttl_secs: ${request.ttl_secs}`);
      }
      return jsonRequest<Ring0PreviewTokenResponse>(
        "createPreviewToken",
        "POST",
        `/sandboxes/${encodeURIComponent(id)}/preview-token`,
        {
          body: stripUndefined({
            port: request.port,
            ttl_secs: request.ttl_secs !== undefined ? Math.round(request.ttl_secs) : undefined,
          }),
          signal,
          retry: true,
        },
      );
    },
    setPreviewPorts(id, ports, signal) {
      return jsonRequest<Ring0PreviewPortsResponse>(
        "setPreviewPorts",
        "PUT",
        `/sandboxes/${encodeURIComponent(id)}/preview-ports`,
        {
          body: { ports: ports.map((port) => stripUndefined({ ...port })) },
          signal,
        },
      );
    },
    listSandboxes: (signal) =>
      jsonRequest<Ring0SandboxRecord[]>("listSandboxes", "GET", "/sandboxes", { signal, retry: true }),
    getSandbox: (id, signal) =>
      jsonRequest<Ring0SandboxRecord>("getSandbox", "GET", `/sandboxes/${encodeURIComponent(id)}`, {
        signal,
        retry: true,
      }),
    createSandbox: (request, signal) =>
      jsonRequest<Ring0SandboxRecord>("createSandbox", "POST", "/sandboxes", {
        body: stripUndefined({ ...request }),
        signal,
        timeoutMs: 120_000,
        retry: true,
      }),
    updateSandbox: (id, patch, signal) =>
      jsonRequest<Ring0SandboxRecord>("updateSandbox", "PATCH", `/sandboxes/${encodeURIComponent(id)}`, {
        body: stripUndefined({ ...patch }),
        signal,
      }),
    destroySandbox: async (id, signal) => {
      await rawRequest("destroySandbox", "DELETE", `/sandboxes/${encodeURIComponent(id)}`, {
        signal,
        retry: true,
      });
    },
    hibernateSandbox: (id, opts, signal) => {
      const body = opts ? stripUndefined({ upload_to_r2: opts.upload_to_r2 }) : {};
      return jsonRequest<Ring0HibernateResponse>(
        "hibernateSandbox",
        "POST",
        `/sandboxes/${encodeURIComponent(id)}/hibernate`,
        {
          body: Object.keys(body).length > 0 ? body : undefined,
          signal,
          timeoutMs: 120_000,
        },
      );
    },
    wakeSandbox: (id, opts, signal) => {
      const body = opts ? stripUndefined({ reason: opts.reason }) : {};
      return jsonRequest<Ring0WakeResponse>(
        "wakeSandbox",
        "POST",
        `/sandboxes/${encodeURIComponent(id)}/wake`,
        {
          body: Object.keys(body).length > 0 ? body : undefined,
          signal,
          timeoutMs: 120_000,
          retry: true,
        },
      );
    },
    stopSandbox: (id, opts, signal) => {
      const body = opts ? stripUndefined({ take_final_snapshot: opts.take_final_snapshot }) : {};
      return jsonRequest<Ring0StopResponse>(
        "stopSandbox",
        "POST",
        `/sandboxes/${encodeURIComponent(id)}/stop`,
        {
          body: Object.keys(body).length > 0 ? body : undefined,
          signal,
          timeoutMs: 120_000,
        },
      );
    },
    exec: (id, request, signal) => {
      const timeoutMs =
        typeof request.timeout_secs === "number" && request.timeout_secs > 0
          ? Math.max(defaultTimeoutMs, (request.timeout_secs + 15) * 1000)
          : Math.max(defaultTimeoutMs, 300_000);
      return jsonRequest<Ring0ExecResponse>("exec", "POST", `/sandboxes/${encodeURIComponent(id)}/commands`, {
        body: stripUndefined({ ...request }),
        signal,
        timeoutMs,
      });
    },
    execStream: (id, request, signal) => {
      const timeoutMs =
        typeof request.timeout_secs === "number" && request.timeout_secs > 0
          ? Math.max(defaultTimeoutMs, (request.timeout_secs + 15) * 1000)
          : 0;
      return rawRequest("execStream", "POST", `/sandboxes/${encodeURIComponent(id)}/commands/stream`, {
        body: stripUndefined({ ...request }),
        headers: { Accept: "text/event-stream" },
        signal,
        timeoutMs,
      });
    },
    readFileBytes: async (id, path, opts, signal) => {
      const response = await rawRequest("readFile", "GET", `/sandboxes/${encodeURIComponent(id)}/files`, {
        query: { path, max_bytes: opts?.max_bytes },
        headers: { Accept: "application/octet-stream" },
        signal,
      });
      return new Uint8Array(await response.arrayBuffer());
    },
    writeFile: (id, request, signal) =>
      jsonRequest<Ring0WriteFileResponse>("writeFile", "PUT", `/sandboxes/${encodeURIComponent(id)}/files`, {
        body: stripUndefined({ ...request }),
        signal,
        timeoutMs: 120_000,
      }),
    updateNetworkPolicy: (id, policy, signal) =>
      jsonRequest<{ readonly applied: boolean }>(
        "updateNetworkPolicy",
        "PUT",
        `/sandboxes/${encodeURIComponent(id)}/network-policy`,
        { body: policy, signal, retry: true },
      ),
    listSnapshots: (signal) =>
      jsonRequest<Ring0SnapshotRecord[]>("listSnapshots", "GET", "/snapshots", { signal, retry: true }),
    createSnapshot: (id, opts, signal) => {
      const body = opts ? stripUndefined({ label: opts.label, upload_to_r2: opts.upload_to_r2 }) : {};
      return jsonRequest<Ring0SnapshotRecord>(
        "createSnapshot",
        "POST",
        `/sandboxes/${encodeURIComponent(id)}/snapshots`,
        {
          body: Object.keys(body).length > 0 ? body : undefined,
          signal,
          timeoutMs: 300_000,
        },
      );
    },
    deleteSnapshot: async (snapshotId, signal) => {
      await rawRequest("deleteSnapshot", "DELETE", `/snapshots/${encodeURIComponent(snapshotId)}`, {
        signal,
        retry: true,
      });
    },
    listTemplates: async (signal) => {
      const data = await jsonRequest<Partial<Ring0TemplatesListResponse>>(
        "listTemplates",
        "GET",
        "/templates",
        {
          signal,
          retry: true,
        },
      );
      return {
        templates: Array.isArray(data?.templates) ? data.templates : [],
        official_templates: Array.isArray(data?.official_templates) ? data.official_templates : [],
      };
    },
    getTemplate: async (idOrSlug, signal) => {
      try {
        const data = await jsonRequest<
          Ring0TemplateRecord | { readonly template?: Ring0TemplateRecord; readonly official?: boolean }
        >("getTemplate", "GET", `/templates/${encodeURIComponent(idOrSlug)}`, { signal, retry: true });
        if (!data || typeof data !== "object") return undefined;
        if ("official" in data && data.official) return undefined;
        if ("template" in data && data.template) return data.template;
        return "slug" in data ? (data as Ring0TemplateRecord) : undefined;
      } catch (error) {
        if (error instanceof Ring0Error && error.status === 404) return undefined;
        throw error;
      }
    },
    createTemplate: async (request, signal) => {
      const data = await jsonRequest<Ring0TemplateRecord | { readonly template?: Ring0TemplateRecord }>(
        "createTemplate",
        "POST",
        "/templates",
        {
          body: stripUndefined({ ...request }),
          signal,
          timeoutMs: request.build_async ? 60_000 : 600_000,
          retry: true,
          retryTemplateCapacity: true,
        },
      );
      return "template" in data && data.template ? data.template : (data as Ring0TemplateRecord);
    },
    updateTemplate: async (idOrSlug, patch, signal) => {
      const data = await jsonRequest<Ring0TemplateRecord | { readonly template?: Ring0TemplateRecord }>(
        "updateTemplate",
        "PATCH",
        `/templates/${encodeURIComponent(idOrSlug)}`,
        {
          body: stripUndefined({ ...patch }),
          signal,
        },
      );
      return "template" in data && data.template ? data.template : (data as Ring0TemplateRecord);
    },
    buildTemplate: async (idOrSlug, opts, signal) => {
      const body = opts ? stripUndefined({ build_async: opts.build_async }) : {};
      const data = await jsonRequest<Ring0TemplateRecord | { readonly template?: Ring0TemplateRecord }>(
        "buildTemplate",
        "POST",
        `/templates/${encodeURIComponent(idOrSlug)}/build`,
        {
          body: Object.keys(body).length > 0 ? body : undefined,
          signal,
          timeoutMs: opts?.build_async ? 60_000 : 600_000,
          retry: true,
          retryTemplateCapacity: true,
        },
      );
      return "template" in data && data.template ? data.template : (data as Ring0TemplateRecord);
    },
    deleteTemplate: async (idOrSlug, signal) => {
      await rawRequest("deleteTemplate", "DELETE", `/templates/${encodeURIComponent(idOrSlug)}`, {
        signal,
        retry: true,
      });
    },
    listSecrets: async (signal) => {
      const data = await jsonRequest<Ring0SecretView[] | { readonly secrets?: Ring0SecretView[] }>(
        "listSecrets",
        "GET",
        "/secrets",
        { signal, retry: true },
      );
      return Array.isArray(data) ? data : (data?.secrets ?? []);
    },
    createSecret: (input, signal) =>
      jsonRequest<Ring0SecretView>("createSecret", "POST", "/secrets", {
        body: stripUndefined({ ...input }),
        signal,
      }),
    rotateSecret: (name, input, signal) =>
      jsonRequest<Ring0SecretView>("rotateSecret", "PUT", `/secrets/${encodeURIComponent(name)}`, {
        body: stripUndefined({ ...input }),
        signal,
      }),
    deleteSecret: async (name, signal) => {
      await rawRequest("deleteSecret", "DELETE", `/secrets/${encodeURIComponent(name)}`, { signal });
    },
    getEnvironment: async (name, signal) => {
      try {
        return await jsonRequest<Ring0EnvironmentView>(
          "getEnvironment",
          "GET",
          `/environments/${encodeURIComponent(name)}`,
          { signal, retry: true },
        );
      } catch (error) {
        if (error instanceof Ring0Error && error.status === 404) return undefined;
        throw error;
      }
    },
    putEnvironment: (name, request, signal) =>
      jsonRequest<Ring0EnvironmentView>(
        "putEnvironment",
        "PUT",
        `/environments/${encodeURIComponent(name)}`,
        {
          body: {
            env_vars: request.env_vars,
            repos: [],
            setup_script: "",
            secret_files: [],
            safe_for_third_parties: false,
          },
          signal,
        },
      ),
    listVlans: async (signal) => {
      const data = await jsonRequest<Ring0VlanRecord[] | { readonly vlans?: Ring0VlanRecord[] }>(
        "listVlans",
        "GET",
        "/vlans",
        { signal, retry: true },
      );
      return Array.isArray(data) ? data : (data?.vlans ?? []);
    },
    createVlan: async (request, signal) => {
      const data = await jsonRequest<Ring0VlanRecord | { readonly vlan?: Ring0VlanRecord }>(
        "createVlan",
        "POST",
        "/vlans",
        { body: stripUndefined({ ...request }), signal },
      );
      return "vlan" in data && data.vlan ? data.vlan : (data as Ring0VlanRecord);
    },
    getVlanTailscale: (idOrSlug, signal) =>
      jsonRequest<Ring0VlanTailscaleView>(
        "getVlanTailscale",
        "GET",
        `/vlans/${encodeURIComponent(idOrSlug)}/tailscale`,
        { signal, retry: true },
      ),
    configureVlanTailscale: (idOrSlug, request, signal) =>
      jsonRequest<Ring0VlanTailscaleView>(
        "configureVlanTailscale",
        "PUT",
        `/vlans/${encodeURIComponent(idOrSlug)}/tailscale`,
        { body: stripUndefined({ ...request }), signal },
      ),
    getBalance: (signal) =>
      jsonRequest<Ring0BalanceSummary>("getBalance", "GET", "/billing/balance", { signal, retry: true }),
  };
}
