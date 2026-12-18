import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  SandboxJson,
  SandboxPrepareContext,
  SandboxProviderImplementation,
  SandboxSessionContext,
} from "eve/sandbox/provider";
import { SandboxSessionGoneError, SandboxTemplateNotProvisionedError } from "eve/sandbox/provider";
import { describe, expect, it } from "vitest";
import sandboxPreview from "../agent/tools/sandbox_preview.ts";
import {
  createRing0Client,
  Ring0Error,
  type Ring0SandboxRecord,
  type Ring0SnapshotRecord,
  type Ring0TemplateRecord,
  type Ring0WarmPoolTier,
  withPreviewPath,
} from "../lib/ring0.ts";
import {
  DIRECT_WRITE_LIMIT_BYTES,
  envExportsPrefix,
  parseSseStream,
  RING0_SESSION_PREFIX,
  RING0_TEMPLATE_PREFIX,
  Ring0Sandbox,
  type Ring0SandboxEnvironmentOptions,
  type Ring0SandboxExtensions,
  type Ring0SandboxOpenOptions,
  ring0SessionName,
  translateEveNetworkPolicy,
} from "../lib/ring0-sandbox.ts";

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: unknown;
}

interface FakeSandbox extends Ring0SandboxRecord {
  readonly files: Map<string, Uint8Array>;
  readonly env_vars?: Record<string, string>;
  readonly network_policy?: unknown;
  readonly from_snapshot?: string;
  readonly template?: string;
}

interface FakeRing0State {
  readonly sandboxes: Map<string, FakeSandbox>;
  readonly snapshots: Map<string, Ring0SnapshotRecord>;
  readonly templates: Map<string, Ring0TemplateRecord>;
  readonly requests: RecordedRequest[];
  readonly commands: {
    readonly id: string;
    readonly cmd: string;
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly stdin?: string;
  }[];
  failNextCreate?: { readonly status: number; readonly error: string; readonly message: string }[];
  failNextGet?: { readonly status: number; readonly error: string; readonly message: string };
  failNextDelete?: { readonly status: number; readonly error: string; readonly message: string };
  duplicateNameAllowed?: boolean;
  simulate502OnFileErrors?: boolean;
}

function createFakeRing0() {
  const state: FakeRing0State = {
    sandboxes: new Map(),
    snapshots: new Map(),
    templates: new Map(),
    requests: [],
    commands: [],
  };
  let seq = 1;

  const json = (status: number, data: unknown) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;
    state.requests.push({ method, path, query: url.search, body });

    if (method === "GET" && path === "/templates") {
      return json(200, { templates: [...state.templates.values()], official_templates: [] });
    }
    if (method === "POST" && path === "/templates") {
      const slug = String(body?.slug ?? body?.name ?? `tpl-${seq++}`);
      const record: Ring0TemplateRecord = {
        id: `tpl-id-${seq++}`,
        org_id: "org-test",
        slug,
        name: String(body?.name ?? slug),
        description: body?.description as string | undefined,
        base_image: String(body?.base_image ?? "ubuntu-24.04"),
        setup_script: body?.setup_script as string | undefined,
        env_vars: body?.env_vars as Record<string, string> | undefined,
        latest_version: body?.build === false ? 0 : 1,
        build_status: body?.build === false ? "pending" : "ready",
        warm_pool_size: Number(body?.warm_pool_size ?? 0),
        warm_pool_tier: (body?.warm_pool_tier as Ring0WarmPoolTier | undefined) ?? "micro",
        versions: [],
        created_at: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
        updated_at: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
      };
      state.templates.set(slug, record);
      return json(201, record);
    }
    const tplMatch = /^\/templates\/([^/]+)(?:\/(build))?$/.exec(path);
    if (tplMatch) {
      const slug = decodeURIComponent(tplMatch[1] ?? "");
      const sub = tplMatch[2];
      const existing = state.templates.get(slug);
      if (!existing) return json(404, { error: "not_found", message: `template '${slug}' not found` });
      if (method === "GET" && !sub) return json(200, { template: existing, official: false });
      if (method === "PATCH" && !sub) {
        const updated: Ring0TemplateRecord = {
          ...existing,
          ...(body?.description !== undefined ? { description: String(body.description) } : {}),
          ...(body?.setup_script !== undefined ? { setup_script: String(body.setup_script) } : {}),
          ...(body?.env_vars !== undefined ? { env_vars: body.env_vars as Record<string, string> } : {}),
          ...(body?.warm_pool_size !== undefined ? { warm_pool_size: Number(body.warm_pool_size) } : {}),
          ...(body?.warm_pool_tier !== undefined
            ? { warm_pool_tier: body.warm_pool_tier as Ring0WarmPoolTier }
            : {}),
        };
        state.templates.set(slug, updated);
        return json(200, updated);
      }
      if (method === "POST" && sub === "build") {
        const built: Ring0TemplateRecord = {
          ...existing,
          latest_version: existing.latest_version + 1,
          build_status: "ready",
        };
        state.templates.set(slug, built);
        return json(200, built);
      }
      if (method === "DELETE" && !sub) {
        state.templates.delete(slug);
        return json(200, { deleted: true });
      }
    }

    if (method === "GET" && path === "/sandboxes") {
      return json(200, [...state.sandboxes.values()]);
    }

    if (method === "POST" && path === "/sandboxes") {
      const failure = state.failNextCreate?.shift();
      if (failure) return json(failure.status, { error: failure.error, message: failure.message });

      const fromSnap = body?.from_snapshot as string | undefined;
      const tplRef = body?.template as string | undefined;
      if (tplRef) {
        const slug = tplRef.split("@")[0] ?? tplRef;
        if (!state.templates.has(slug)) {
          return json(404, { error: "not_found", message: `template '${tplRef}' not found` });
        }
      }
      if (fromSnap) {
        const snap = state.snapshots.get(fromSnap);
        if (!snap) {
          return json(404, { error: "not_found", message: `snapshot ${fromSnap} not found` });
        }
        if (!state.sandboxes.has(snap.sandbox_id)) {
          return json(409, {
            error: "failed_precondition",
            message: `zfs clone ${fromSnap}: cannot open '${fromSnap}': dataset does not exist`,
          });
        }
      }
      const name = body?.name as string | undefined;
      if (!state.duplicateNameAllowed && name) {
        const dup = [...state.sandboxes.values()].find((s) => s.name === name && s.state !== "stopped");
        if (dup) return json(409, { error: "conflict", message: `sandbox ${name} already exists` });
      }
      const id = `sbx-fake-${seq++}`;
      const record: FakeSandbox = {
        id,
        name: name ?? id,
        size: (body?.size as Ring0SandboxRecord["size"]) ?? "micro",
        region: "us-east",
        state: "running",
        nested_kvm: false,
        generation: 1,
        node_id: "node-1",
        ssh_command: `ring0 ssh ${id}`,
        preview_base_url: `https://on.ring0.run/s/${id}`,
        idle_hibernate_secs: (body?.idle_hibernate_secs as number) ?? 180,
        hard_ttl_secs: (body?.hard_ttl_secs as number) ?? 259200,
        last_state_change_unix: 1_700_000_000,
        created_at: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
        files: new Map<string, Uint8Array>(),
        env_vars: body?.env_vars as Record<string, string> | undefined,
        network_policy: body?.network_policy,
        from_snapshot: fromSnap,
        template: tplRef,
      };
      state.sandboxes.set(id, record);
      return json(201, record);
    }

    if (method === "GET" && path === "/snapshots") {
      return json(200, [...state.snapshots.values()]);
    }

    const snapDelete = /^\/snapshots\/([^/]+)$/.exec(path);
    if (method === "DELETE" && snapDelete) {
      const snapId = decodeURIComponent(snapDelete[1] as string);
      if (!state.snapshots.delete(snapId)) {
        return json(404, { error: "not_found", message: `snapshot ${snapId} not found` });
      }
      return new Response(null, { status: 204 });
    }

    const match = /^\/sandboxes\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1] as string);
      const rest = match[2] ?? "";
      if (method === "GET" && rest === "" && state.failNextGet) {
        const failure = state.failNextGet;
        state.failNextGet = undefined;
        return json(failure.status, { error: failure.error, message: failure.message });
      }
      if (method === "DELETE" && rest === "" && state.failNextDelete) {
        const failure = state.failNextDelete;
        state.failNextDelete = undefined;
        return json(failure.status, { error: failure.error, message: failure.message });
      }
      const sbx = state.sandboxes.get(id);
      if (!sbx) return json(404, { error: "not_found", message: `sandbox ${id} not found` });

      if (method === "GET" && rest === "") return json(200, sbx);
      if (method === "DELETE" && rest === "") {
        state.sandboxes.delete(id);
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && rest === "stop") {
        const next: FakeSandbox = { ...sbx, state: "stopped" };
        state.sandboxes.set(id, next);
        return json(200, { sandbox: next, snapshot_id: "" });
      }
      if (method === "POST" && rest === "hibernate") {
        if (sbx.state === "hibernated") {
          return json(409, {
            error: "failed_precondition",
            message: `cannot hibernate sandbox '${id}' in state SANDBOX_STATE_HIBERNATED`,
          });
        }
        const next: FakeSandbox = { ...sbx, state: "hibernated" };
        state.sandboxes.set(id, next);
        return json(200, {
          sandbox: next,
          snapshot_id: `hib-${id}`,
          snapshot_ms: 400,
          local_nvme_mib: 100,
          r2_zstd_mib: 0,
        });
      }
      if (method === "POST" && rest === "wake") {
        const next: FakeSandbox = { ...sbx, state: "running", generation: sbx.generation + 1 };
        state.sandboxes.set(id, next);
        return json(200, { sandbox: next, wake_ms: 350, generation: next.generation });
      }
      if (method === "POST" && rest === "snapshots") {
        const snap: Ring0SnapshotRecord = {
          snapshot_id: `ring0/vms/${id}@${String(body?.label ?? seq)}`,
          sandbox_id: id,
          label: (body?.label as string) ?? "",
          delta_mib: 120,
          uploaded_to_r2: Boolean(body?.upload_to_r2),
          created_at: new Date().toISOString(),
        };
        state.snapshots.set(snap.snapshot_id, snap);
        return json(201, snap);
      }
      if (method === "PUT" && rest === "network-policy") {
        state.sandboxes.set(id, { ...sbx, network_policy: body });
        return json(200, { applied: true });
      }

      if (
        sbx.state === "hibernated" &&
        (rest === "files" || rest === "commands" || rest === "commands/stream")
      ) {
        return json(409, {
          error: "failed_precondition",
          message: `sandbox '${id}' is not running (state: SANDBOX_STATE_HIBERNATED)`,
        });
      }

      if (method === "PUT" && rest === "files") {
        if (rawBody && rawBody.length > 2 * 1024 * 1024) {
          return new Response("Failed to buffer the request body: length limit exceeded", { status: 413 });
        }
        const filePath = body?.path as string;
        const bytes =
          typeof body?.content_base64 === "string"
            ? new Uint8Array(Buffer.from(body.content_base64, "base64"))
            : new TextEncoder().encode(String(body?.content ?? ""));
        sbx.files.set(filePath, bytes);
        return json(200, { path: filePath, bytes_written: bytes.byteLength });
      }
      if (method === "GET" && rest === "files") {
        const filePath = url.searchParams.get("path") ?? "";
        if (filePath === "/workspace") {
          return state.simulate502OnFileErrors
            ? new Response("<html>502 Bad gateway</html>", { status: 502 })
            : json(400, { error: "invalid_path", message: "path is a directory" });
        }
        const bytes = sbx.files.get(filePath);
        if (!bytes) {
          return state.simulate502OnFileErrors
            ? new Response("<html>502 Bad gateway</html>", { status: 502 })
            : json(404, { error: "not_found", message: "No such file" });
        }
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      if (method === "POST" && rest === "commands/stream") {
        const cmd = String(body?.cmd ?? "");
        state.commands.push({
          id,
          cmd,
          cwd: body?.cwd as string | undefined,
          env: body?.env as Record<string, string> | undefined,
        });
        const sse = [
          `event: stdout\ndata: ${JSON.stringify({ data: `stream:${cmd}\n`, done: false, duration_ms: 4, exit_code: 0 })}\n\n`,
          `event: stderr\ndata: ${JSON.stringify({ data: "warn\n", done: false, duration_ms: 5, exit_code: 0 })}\n\n`,
          `event: exit\ndata: ${JSON.stringify({ data: "", done: true, duration_ms: 8, exit_code: 0 })}\n\n`,
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (method === "POST" && rest === "preview-token") {
        const port = Number(body?.port);
        const requestedTtl = body?.ttl_secs !== undefined ? Number(body.ttl_secs) : 3600;
        const clampedTtl = Math.min(86_400, Math.max(1, requestedTtl));
        const expiresAt = 1_800_000_000 + clampedTtl;
        const token = `r0g1.${id}.${port}.${clampedTtl}`;
        return json(200, {
          port,
          token,
          expires_at_unix: expiresAt,
          url: `https://${id}-${port}.on.ring0.run/?_token=${token}`,
        });
      }
      if (method === "POST" && rest === "commands") {
        const cmd = String(body?.cmd ?? "");
        const stdin = typeof body?.stdin === "string" ? body.stdin : undefined;
        state.commands.push({
          id,
          cmd,
          cwd: body?.cwd as string | undefined,
          env: body?.env as Record<string, string> | undefined,
          stdin,
        });
        if (cmd.includes("if [ ! -e")) {
          const pathMatch = /^p='([^']+)'/.exec(cmd);
          const target = pathMatch?.[1] ?? "";
          if (target === "/workspace") {
            return json(200, { exit_code: 44, stdout: "", stderr: "", duration_ms: 4, truncated: false });
          }
          if (!sbx.files.has(target)) {
            return json(200, { exit_code: 43, stdout: "", stderr: "", duration_ms: 4, truncated: false });
          }
          return json(200, { exit_code: 0, stdout: "", stderr: "", duration_ms: 4, truncated: false });
        }
        if (cmd.startsWith("mkdir -p") && cmd.includes(": >")) {
          const tmpMatch = /: > '([^']+)'/.exec(cmd);
          if (tmpMatch?.[1]) sbx.files.set(tmpMatch[1], new Uint8Array());
          return json(200, { exit_code: 0, stdout: "", stderr: "", duration_ms: 3, truncated: false });
        }
        if (cmd.startsWith("base64 -d >>")) {
          const tmpMatch = />> '([^']+)'/.exec(cmd);
          const tmpPath = tmpMatch?.[1] ?? "";
          const prev = sbx.files.get(tmpPath) ?? new Uint8Array();
          const chunk = Buffer.from(stdin ?? "", "base64");
          sbx.files.set(tmpPath, new Uint8Array(Buffer.concat([prev, chunk])));
          return json(200, { exit_code: 0, stdout: "", stderr: "", duration_ms: 5, truncated: false });
        }
        if (cmd.startsWith("mv -f --")) {
          const parts = [...cmd.matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
          const [src, dst] = parts;
          if (src && dst) {
            const data = sbx.files.get(src);
            if (data) sbx.files.set(dst, data);
            sbx.files.delete(src);
          }
          return json(200, { exit_code: 0, stdout: "", stderr: "", duration_ms: 3, truncated: false });
        }
        if (cmd.startsWith("rm ")) {
          const target = cmd.split("-- ").at(-1)?.replace(/^'|'$/g, "") ?? "";
          if (!sbx.files.has(target) && !cmd.includes("-f") && !cmd.includes("-rf")) {
            return json(200, {
              exit_code: 1,
              stdout: "",
              stderr: `rm: cannot remove '${target}': No such file or directory`,
              duration_ms: 4,
              truncated: false,
            });
          }
          sbx.files.delete(target);
        }
        return json(200, {
          exit_code: 0,
          stdout: `ran:${cmd}`,
          stderr: "",
          duration_ms: 12,
          truncated: false,
        });
      }
    }

    return json(404, { error: "not_found", message: `unhandled ${method} ${path}` });
  };

  return { state, fetch: fakeFetch };
}

function getImplementation(
  options: Ring0SandboxEnvironmentOptions,
): SandboxProviderImplementation<
  Ring0SandboxOpenOptions | undefined,
  Record<string, SandboxJson>,
  Record<string, SandboxJson>,
  Ring0SandboxExtensions
> {
  const env = Ring0Sandbox.environment(options) as unknown as {
    readonly [key: symbol]: {
      readonly implementation: SandboxProviderImplementation<
        Ring0SandboxOpenOptions | undefined,
        Record<string, SandboxJson>,
        Record<string, SandboxJson>,
        Ring0SandboxExtensions
      >;
    };
  };
  const sym = Object.getOwnPropertySymbols(env).find((s) => {
    const val = env[s];
    return typeof val === "object" && val !== null && "implementation" in val;
  });
  const runtime = sym ? env[sym] : undefined;
  if (!runtime) throw new Error("could not inspect sandbox environment runtime");
  return runtime.implementation;
}

function sessionCtx(sessionId: string): SandboxSessionContext {
  return {
    kind: "session",
    storagePath: "/tmp/eve-test",
    resolveProjectPath: (p) => `/project/${p}`,
    session: {
      id: sessionId,
      auth: { current: null, initiator: null },
      turn: { id: "turn-1", sequence: 1 },
    },
  };
}

function prepareCtx(overrides: Partial<SandboxPrepareContext> = {}): SandboxPrepareContext {
  return {
    files: {
      list: async () => [],
      read: async () => new Uint8Array(),
      readText: async () => "",
    },
    isEmpty: false,
    storagePath: "/tmp/eve-test",
    log: () => {},
    populate: async () => {},
    resolveProjectPath: (p) => `/project/${p}`,
    resourcesDirectory: async () => undefined,
    templateKey: () => "a".repeat(64),
    ...overrides,
  };
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

describe("createRing0Client", () => {
  it("retries 429 resource_exhausted on createSandbox and succeeds when capacity opens", async () => {
    const fake = createFakeRing0();
    fake.state.failNextCreate = [
      { status: 429, error: "resource_exhausted", message: "no compute node capacity" },
      { status: 503, error: "unavailable", message: "retrying" },
    ];
    const client = createRing0Client({
      apiKey: "ring0_test",
      retryAttempts: 3,
      retryBaseMs: 1,
      fetch: fake.fetch,
    });
    const created = await client.createSandbox({ name: "retry-ok", size: "micro" });
    expect(created.name).toBe("retry-ok");
    expect(fake.state.requests.filter((r) => r.method === "POST" && r.path === "/sandboxes")).toHaveLength(3);
  });

  it("throws structured Ring0Error on non-retryable failures and validates previewUrl ports", async () => {
    const fake = createFakeRing0();
    const client = createRing0Client({ apiKey: "ring0_test", fetch: fake.fetch, retryAttempts: 1 });
    await expect(client.getSandbox("missing")).rejects.toMatchObject({
      name: "Ring0Error",
      status: 404,
      code: "not_found",
    });
    expect(client.previewUrl("sbx-1", 3000, "health")).toBe("https://on.ring0.run/s/sbx-1/3000/health");
    expect(() => client.previewUrl("sbx-1", 0)).toThrow(/invalid port/);
  });

  it("mints signed preview tokens, validates port/ttl, and applies relative subpaths safely", async () => {
    const fake = createFakeRing0();
    const client = createRing0Client({ apiKey: "ring0_test", fetch: fake.fetch, retryAttempts: 1 });
    const sbx = await client.createSandbox({ name: "preview-sbx", size: "micro" });
    const minted = await client.createPreviewToken(sbx.id, { port: 3000, ttl_secs: 7200 });
    expect(minted).toEqual({
      port: 3000,
      token: `r0g1.${sbx.id}.3000.7200`,
      expires_at_unix: 1_800_007_200,
      url: `https://${sbx.id}-3000.on.ring0.run/?_token=r0g1.${sbx.id}.3000.7200`,
    });
    expect(() => client.createPreviewToken(sbx.id, { port: 70000 })).toThrow(/invalid port/);
    expect(() => client.createPreviewToken(sbx.id, { port: 3000, ttl_secs: 0 })).toThrow(/invalid ttl_secs/);

    expect(withPreviewPath(minted.url)).toBe(minted.url);
    expect(withPreviewPath(minted.url, "/")).toBe(minted.url);
    expect(withPreviewPath(minted.url, "dashboard?tab=2")).toBe(
      `https://${sbx.id}-3000.on.ring0.run/dashboard?tab=2&_token=r0g1.${sbx.id}.3000.7200`,
    );
    expect(() => withPreviewPath(minted.url, "//evil.example/steal")).toThrow(/must be relative/);
  });
});

describe("translateEveNetworkPolicy & helpers", () => {
  it("translates allow-all, deny-all, domain arrays, and Eve allow-maps with unconditional header injection by default", () => {
    expect(translateEveNetworkPolicy("allow-all")).toMatchObject({ outbound: "open", allow_domains: [] });
    expect(translateEveNetworkPolicy("deny-all")).toMatchObject({ outbound: "deny", allow_domains: [] });
    expect(translateEveNetworkPolicy({ allow: ["api.github.com"] })).toMatchObject({
      outbound: "allow",
      allow_domains: ["api.github.com"],
    });
    expect(translateEveNetworkPolicy({ allow: ["*"] })).toMatchObject({
      outbound: "open",
      allow_domains: [],
    });

    const translated = translateEveNetworkPolicy({
      allow: {
        "api.github.com": [
          {
            match: { method: ["GET", "POST"], path: { startsWith: "/repos/" } },
            transform: [{ headers: { authorization: "Bearer ghp_example" } }],
          },
        ],
        "*": [],
      },
    });
    expect(translated).toEqual({
      outbound: "open",
      inbound: "ring0-only",
      allow_domains: [],
      credentials: [
        {
          domain: "api.github.com",
          methods: ["GET", "POST"],
          path_prefix: "/repos/",
          header_name: "authorization",
          placeholder: "",
          secret_ref: "Bearer ghp_example",
          forward_url: "",
          attach_oidc_token: false,
        },
      ],
      budgets: [],
      approvals: [],
    });
  });

  it("rejects unsupported subnet rules and header/regex/exact matchers instead of weakening them", () => {
    expect(() => translateEveNetworkPolicy({ subnets: { deny: ["10.0.0.0/8"] } })).toThrow(/subnet/i);
    expect(() =>
      translateEveNetworkPolicy({
        allow: {
          "api.github.com": [
            { match: { headers: [{ key: { exact: "x-foo" } }] }, forwardURL: "https://proxy.example" },
          ],
        },
      }),
    ).toThrow(/headers/i);
    expect(() =>
      translateEveNetworkPolicy({
        allow: {
          "api.github.com": [{ match: { path: { regex: "^/v1" } }, forwardURL: "https://proxy.example" }],
        },
      }),
    ).toThrow(/startsWith/i);
  });

  it("exports valid per-call env identifiers inside bash -lc and skips invalid shell names", () => {
    expect(envExportsPrefix({ FOO: "a'b", "BAD-KEY": "nope", BAR: "1" })).toBe(
      "export FOO='a'\\''b'; export BAR='1'; ",
    );
  });

  it("parses chunked SSE frames cleanly across arbitrary chunk boundaries", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("event: std"));
        controller.enqueue(
          encoder.encode('out\ndata: {"data":"hi"}\n\nevent: exit\ndata: {"exit_code":3}\n\n'),
        );
        controller.close();
      },
    });
    const events = [];
    for await (const e of parseSseStream(stream)) events.push(e);
    expect(events).toEqual([
      { event: "stdout", data: '{"data":"hi"}' },
      { event: "exit", data: '{"exit_code":3}' },
    ]);
  });
});

describe("Ring0Sandbox provider lifecycle", () => {
  it("keeps the template builder stopped ($0/sec) so from_snapshot ZFS clones work, and ignores orphaned snapshots", async () => {
    const fake = createFakeRing0();
    const impl = getImplementation({ apiKey: "ring0_test", size: "micro", fetch: fake.fetch });

    expect(await impl.prepare(prepareCtx({ isEmpty: true }))).toEqual({
      snapshotId: null,
      templateRef: null,
    });

    const artifact = await impl.prepare(
      prepareCtx({
        populate: async (conn) => {
          await conn.writeFiles({
            files: [{ path: "/workspace/seed.txt", content: new TextEncoder().encode("hi") }],
          });
        },
      }),
    );
    expect(artifact.snapshotId).toBeTruthy();
    const snap = fake.state.snapshots.get(artifact.snapshotId as string);
    expect(snap?.label).toBe(`${RING0_TEMPLATE_PREFIX}${"a".repeat(32)}`);
    expect(snap?.uploaded_to_r2).toBe(true);
    const builder = fake.state.sandboxes.get(snap?.sandbox_id ?? "");
    expect(builder?.state).toBe("stopped");

    const reused = await impl.prepare(prepareCtx());
    expect(reused).toEqual(artifact);
    expect(fake.state.requests.filter((r) => r.method === "POST" && r.path === "/sandboxes")).toHaveLength(1);

    if (!builder) throw new Error("expected builder sandbox");
    fake.state.sandboxes.delete(builder.id);
    const rebuilt = await impl.prepare(prepareCtx());
    expect(rebuilt.snapshotId).not.toBe(artifact.snapshotId);
    expect(fake.state.requests.filter((r) => r.method === "POST" && r.path === "/sandboxes")).toHaveLength(2);
  });

  it("streams spawn via SSE, exports per-call env inside bash -lc, handles 502 readFile errors, chunks >1MB writes, and auto-wakes hibernated VMs", async () => {
    const fake = createFakeRing0();
    fake.state.simulate502OnFileErrors = true;
    const impl = getImplementation({
      apiKey: "ring0_test",
      size: "micro",
      env: { GH_TOKEN: "placeholder" },
      fetch: fake.fetch,
    });
    const artifact = await impl.prepare(prepareCtx());
    const ctx = sessionCtx("thread-123");

    const started = await impl.start(ctx, undefined, artifact);
    expect(started.state.sandboxName).toBe(ring0SessionName("thread-123", RING0_SESSION_PREFIX));
    const record = fake.state.sandboxes.get(started.state.sandboxId as string);
    expect(record?.from_snapshot).toBe(artifact.snapshotId);
    expect(record?.env_vars).toEqual({ HOME: "/root", AI_AGENT: "eve", GH_TOKEN: "placeholder" });

    await impl.onSessionIdle?.(ctx, started.state, {});
    expect(fake.state.sandboxes.get(started.state.sandboxId as string)?.state).toBe("hibernated");
    await impl.onSessionIdle?.(ctx, started.state, {});
    await started.connection.stop();

    const proc = await started.connection.spawn({
      command: "echo ok",
      workingDirectory: "/workspace",
      env: { GH_TOKEN: "override" },
    });
    expect(await proc.wait()).toEqual({ exitCode: 0 });
    expect(fake.state.sandboxes.get(started.state.sandboxId as string)?.state).toBe("running");
    expect(await readStreamText(proc.stdout)).toContain("export GH_TOKEN='\\''override'\\''; echo ok");
    expect(await readStreamText(proc.stderr)).toBe("warn\n");

    const large = new Uint8Array(DIRECT_WRITE_LIMIT_BYTES + 256);
    large.fill(0x5a);
    await started.connection.writeFiles({
      files: [
        { path: "/workspace/small.bin", content: new Uint8Array([1, 2, 3]) },
        { path: "/workspace/big.bin", content: large },
      ],
    });
    expect(await started.connection.readFile({ path: "/workspace/small.bin" })).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    const bigRead = await started.connection.readFile({ path: "/workspace/big.bin" });
    expect(bigRead instanceof Uint8Array ? bigRead.byteLength : -1).toBe(large.byteLength);
    expect(await started.connection.readFile({ path: "/workspace/missing.txt" })).toBeNull();
    await expect(started.connection.readFile({ path: "/workspace" })).rejects.toThrow(/EISDIR/);

    await expect(
      started.connection.spawn({ command: "cat", workingDirectory: "/workspace", env: {}, stdin: true }),
    ).rejects.toThrow(/stdin/i);

    await started.connection.removePath({ path: "/workspace/small.bin", force: false, recursive: false });
    expect(await started.connection.readFile({ path: "/workspace/small.bin" })).toBeNull();

    await impl.onSessionEnd(ctx, started.state, { reason: "completed" });
    expect(fake.state.sandboxes.has(started.state.sandboxId as string)).toBe(false);
    await impl.onSessionEnd(ctx, started.state, { reason: "completed" });
  });

  it("re-applies the configured network policy when resuming or auto-waking a hibernated sandbox", async () => {
    const fake = createFakeRing0();
    const policy = {
      outbound: "open" as const,
      inbound: "ring0-only" as const,
      allow_domains: [],
      credentials: [
        {
          domain: "api.github.com",
          methods: [],
          path_prefix: "",
          header_name: "Authorization",
          placeholder: "placeholder",
          secret_ref: "ghp_fresh",
          forward_url: "",
          attach_oidc_token: false,
        },
      ],
      budgets: [],
      approvals: [],
    };
    const impl = getImplementation({
      apiKey: "ring0_test",
      networkPolicy: policy,
      fetch: fake.fetch,
    });
    const ctx = sessionCtx("wake-policy-thread");
    const started = await impl.start(ctx, undefined, { snapshotId: null });
    const id = started.state.sandboxId as string;

    await impl.onSessionIdle?.(ctx, started.state, {});
    const hibernated = fake.state.sandboxes.get(id);
    if (!hibernated) throw new Error("expected sandbox");
    fake.state.sandboxes.set(id, { ...hibernated, network_policy: undefined });

    const resumed = await impl.resume(ctx, { snapshotId: null }, started.state);
    expect(fake.state.sandboxes.get(id)?.network_policy).toEqual(policy);

    await impl.onSessionIdle?.(ctx, started.state, {});
    const hibernatedAgain = fake.state.sandboxes.get(id);
    if (!hibernatedAgain) throw new Error("expected sandbox");
    fake.state.sandboxes.set(id, { ...hibernatedAgain, network_policy: undefined });

    const proc = await resumed.spawn({
      command: "echo ok",
      workingDirectory: "/workspace",
      env: {},
    });
    expect(await proc.wait()).toEqual({ exitCode: 0 });
    expect(fake.state.sandboxes.get(id)?.network_policy).toEqual(policy);
  });

  it("keeps a microVM whose delete on idle failed, and hibernates one recorded before whenIdle existed", async () => {
    const fake = createFakeRing0();
    const impl = getImplementation({ apiKey: "ring0_test", fetch: fake.fetch });
    const artifact = await impl.prepare(prepareCtx());

    const firing = sessionCtx("task-firing-outage");
    const once = await impl.start(firing, { whenIdle: "delete" }, artifact);
    fake.state.failNextDelete = { status: 500, error: "internal", message: "boom" };
    await expect(impl.onSessionIdle?.(firing, once.state, {})).rejects.toBeInstanceOf(Ring0Error);
    expect(fake.state.sandboxes.get(once.state.sandboxId as string)?.state).toBe("running");

    const thread = sessionCtx("thread-before-when-idle");
    const started = await impl.start(thread, undefined, artifact);
    const recordedBefore = {
      version: 1,
      sandboxId: started.state.sandboxId as string,
      sandboxName: started.state.sandboxName as string,
    };
    await impl.onSessionIdle?.(thread, recordedBefore, {});
    expect(fake.state.sandboxes.get(started.state.sandboxId as string)?.state).toBe("hibernated");
  });

  it("deletes a microVM opened with whenIdle: delete once its session is idle, and starts the session a fresh one after", async () => {
    const fake = createFakeRing0();
    const impl = getImplementation({ apiKey: "ring0_test", fetch: fake.fetch });
    const artifact = await impl.prepare(prepareCtx());
    const ctx = sessionCtx("task-firing");

    const first = await impl.start(ctx, { whenIdle: "delete" }, artifact);
    expect(first.state.deleteWhenIdle).toBe(true);
    expect(fake.state.sandboxes.get(first.state.sandboxId as string)?.state).toBe("running");

    await impl.onSessionIdle?.(ctx, first.state, {});
    expect(fake.state.sandboxes.has(first.state.sandboxId as string)).toBe(false);
    await impl.onSessionIdle?.(ctx, first.state, {});

    await expect(impl.resume(ctx, artifact, first.state)).rejects.toBeInstanceOf(SandboxSessionGoneError);

    const second = await impl.start(ctx, undefined, artifact);
    expect(second.state.sandboxId).not.toBe(first.state.sandboxId);
    expect(second.state.deleteWhenIdle).toBe(false);
    await impl.onSessionIdle?.(ctx, second.state, {});
    expect(fake.state.sandboxes.get(second.state.sandboxId as string)?.state).toBe("hibernated");
  });

  it("throws SandboxTemplateNotProvisionedError for missing or orphaned template snapshot and SandboxSessionGoneError on gone session", async () => {
    const fake = createFakeRing0();
    const impl = getImplementation({ apiKey: "ring0_test", fetch: fake.fetch });
    const ctx = sessionCtx("thread-missing");

    await expect(impl.start(ctx, undefined, { snapshotId: "snap-expired" })).rejects.toBeInstanceOf(
      SandboxTemplateNotProvisionedError,
    );

    const artifact = await impl.prepare(prepareCtx());
    const snap = fake.state.snapshots.get(artifact.snapshotId as string);
    if (!snap) throw new Error("expected snapshot");
    fake.state.sandboxes.delete(snap.sandbox_id);
    await expect(impl.start(ctx, undefined, artifact)).rejects.toBeInstanceOf(
      SandboxTemplateNotProvisionedError,
    );

    await expect(
      impl.resume(
        ctx,
        { snapshotId: null },
        { version: 1, sandboxId: "sbx-gone", sandboxName: ring0SessionName("thread-missing") },
      ),
    ).rejects.toBeInstanceOf(SandboxSessionGoneError);

    fake.state.failNextGet = { status: 500, error: "internal", message: "boom" };
    await expect(
      impl.resume(
        ctx,
        { snapshotId: null },
        { version: 1, sandboxId: "sbx-outage", sandboxName: ring0SessionName("thread-missing") },
      ),
    ).rejects.toBeInstanceOf(Ring0Error);
  });

  it("resolves duplicate-name creation races by keeping the oldest live sandbox", async () => {
    const fake = createFakeRing0();
    fake.state.duplicateNameAllowed = true;
    const impl = getImplementation({ apiKey: "ring0_test", fetch: fake.fetch });
    const ctx = sessionCtx("race-session");
    const name = ring0SessionName("race-session");

    const client = createRing0Client({ apiKey: "ring0_test", fetch: fake.fetch });
    const first = await client.createSandbox({ name, size: "micro" });
    const second = await client.createSandbox({ name, size: "micro" });
    expect(second.id).not.toBe(first.id);

    const resolved = await impl.start(ctx, undefined, { snapshotId: null });
    expect(resolved.state.sandboxId).toBe(first.id);
  });

  it("mints signed preview URLs through the sandbox connection extension and sandbox_preview tool", async () => {
    const fake = createFakeRing0();
    const impl = getImplementation({ apiKey: "ring0_test", fetch: fake.fetch });
    const started = await impl.start(sessionCtx("preview-thread"), undefined, { snapshotId: null });
    const extensions = started.connection.extensions;
    if (!extensions) throw new Error("expected ring0 extensions");
    expect(extensions.deleteWhenIdle).toBe(false);

    const resumed = await impl.resume(sessionCtx("preview-thread"), { snapshotId: null }, started.state);
    expect(resumed.extensions?.deleteWhenIdle).toBe(false);

    const fromExt = await extensions.createPreviewUrl(8080, { path: "/app?mode=1", ttlSecs: 3600 });
    expect(fromExt).toEqual({
      sandboxId: started.state.sandboxId,
      port: 8080,
      url: `https://${started.state.sandboxId}-8080.on.ring0.run/app?mode=1&_token=r0g1.${started.state.sandboxId}.8080.3600`,
      expiresAt: new Date(1_800_003_600 * 1000).toISOString(),
    });

    const runPreview = (input: unknown, session: Record<string, unknown>, sandbox: unknown) =>
      Promise.resolve(
        (sandboxPreview as unknown as { execute: (arg: unknown, ctx: unknown) => unknown }).execute(input, {
          session,
          getSandbox: async () => sandbox,
        }),
      );

    const interactive = await runPreview({ port: 3000, path: "/hello" }, {}, extensions);
    expect(interactive).toEqual({
      sandbox: started.state.sandboxId,
      port: 3000,
      url: `https://${started.state.sandboxId}-3000.on.ring0.run/hello?_token=r0g1.${started.state.sandboxId}.3000.86400`,
      expiresAt: new Date(1_800_086_400 * 1000).toISOString(),
      wakesOnHttp: true,
    });

    const jobReportInThread = await runPreview(
      { port: 3000, ttl_hours: 2 },
      { schedule: { definition: "job-reports" } },
      extensions,
    );
    expect(jobReportInThread).toEqual({
      sandbox: started.state.sandboxId,
      port: 3000,
      url: `https://${started.state.sandboxId}-3000.on.ring0.run/?_token=r0g1.${started.state.sandboxId}.3000.7200`,
      expiresAt: new Date(1_800_007_200 * 1000).toISOString(),
      wakesOnHttp: true,
    });

    const ephemeralStarted = await impl.start(
      sessionCtx("preview-ephemeral"),
      { whenIdle: "delete" },
      { snapshotId: null },
    );
    expect(ephemeralStarted.connection.extensions?.deleteWhenIdle).toBe(true);
    const ephemeralResumed = await impl.resume(
      sessionCtx("preview-ephemeral"),
      { snapshotId: null },
      ephemeralStarted.state,
    );
    expect(ephemeralResumed.extensions?.deleteWhenIdle).toBe(true);

    const scheduled = await runPreview(
      { port: 3000, ttl_hours: 2 },
      { schedule: { definition: "tasks" } },
      ephemeralStarted.connection.extensions,
    );
    expect(scheduled).toMatchObject({
      sandbox: ephemeralStarted.state.sandboxId,
      port: 3000,
      wakesOnHttp: false,
      warning: expect.stringContaining("deleted 60 seconds"),
    });

    await expect(runPreview({ port: 3000 }, {}, { run: async () => ({ exitCode: 0 }) })).rejects.toThrow(
      /require a ring0\.run sandbox/,
    );
  });

  it("builds, reuses, rebuilds, and boots from native ring0 custom templates without stopped builder VMs", async () => {
    const fake = createFakeRing0();
    const resources = await mkdtemp(join(tmpdir(), "kiln-res-"));
    await mkdir(join(resources, "skills", "kiln"), { recursive: true });
    await writeFile(join(resources, "skills", "kiln", "SKILL.md"), "# kiln skill\n");

    const impl = getImplementation({
      apiKey: "ring0_test",
      fetch: fake.fetch,
      template: {
        slug: "kiln-agent",
        name: "kiln agent",
        setupScript: "apt-get install -y jq",
        warmPoolSize: 1,
        warmPoolTier: "micro",
      },
    });

    const first = await impl.prepare(
      prepareCtx({
        templateKey: () => "1".repeat(64),
        resourcesDirectory: async () => resources,
      }),
    );
    expect(first).toEqual({ snapshotId: null, templateRef: "kiln-agent@v1" });
    expect(fake.state.sandboxes.size).toBe(0);
    const stored = fake.state.templates.get("kiln-agent");
    expect(stored?.warm_pool_size).toBe(1);
    expect(stored?.setup_script).toContain("apt-get install -y jq");
    expect(stored?.setup_script).toContain("__KILN_RESOURCES__");

    const reused = await impl.prepare(
      prepareCtx({
        templateKey: () => "1".repeat(64),
        resourcesDirectory: async () => resources,
      }),
    );
    expect(reused).toEqual({ snapshotId: null, templateRef: "kiln-agent@v1" });
    expect(
      fake.state.requests.filter((r) => r.method === "POST" && r.path === "/templates/kiln-agent/build"),
    ).toHaveLength(0);

    const rebuilt = await impl.prepare(
      prepareCtx({
        templateKey: () => "2".repeat(64),
        resourcesDirectory: async () => resources,
      }),
    );
    expect(rebuilt).toEqual({ snapshotId: null, templateRef: "kiln-agent@v2" });

    const started = await impl.start(sessionCtx("native-tpl-session"), undefined, rebuilt);
    const sbx = fake.state.sandboxes.get(started.state.sandboxId as string);
    expect(sbx?.template).toBe("kiln-agent@v2");
    expect(sbx?.from_snapshot).toBeUndefined();

    fake.state.templates.delete("kiln-agent");
    await expect(impl.start(sessionCtx("missing-tpl-session"), undefined, rebuilt)).rejects.toBeInstanceOf(
      SandboxTemplateNotProvisionedError,
    );
  });

  it("reuses the previous ready template version when a rebuild fails with Ring0 capacity exhaustion", async () => {
    const fake = createFakeRing0();
    const resources = await mkdtemp(join(tmpdir(), "kiln-res-cap-"));
    await mkdir(join(resources, "skills", "kiln"), { recursive: true });
    await writeFile(join(resources, "skills", "kiln", "SKILL.md"), "# kiln skill\n");

    let failBuilds = false;
    const wrappedFetch: typeof fetch = async (input, init) => {
      if (
        failBuilds &&
        (init?.method ?? "GET") === "POST" &&
        String(input).includes("/templates/kiln-agent/build")
      ) {
        return Response.json(
          {
            error: "template_build_failed",
            message:
              'status: ResourceExhausted, message: "no compute node currently has capacity for 2 vCPU"',
          },
          { status: 400 },
        );
      }
      return fake.fetch(input, init);
    };

    const impl = getImplementation({
      apiKey: "ring0_test",
      fetch: wrappedFetch,
      retryBaseMs: 1,
      template: {
        slug: "kiln-agent",
        name: "kiln agent",
        setupScript: "apt-get install -y jq",
      },
    });

    const first = await impl.prepare(
      prepareCtx({
        templateKey: () => "1".repeat(64),
        resourcesDirectory: async () => resources,
      }),
    );
    expect(first).toEqual({ snapshotId: null, templateRef: "kiln-agent@v1" });

    failBuilds = true;
    const fallback = await impl.prepare(
      prepareCtx({
        templateKey: () => "2".repeat(64),
        resourcesDirectory: async () => resources,
      }),
    );
    expect(fallback).toEqual({ snapshotId: null, templateRef: "kiln-agent@v1" });
  });
});
