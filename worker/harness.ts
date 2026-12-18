/**
 * How each coding CLI is invoked headless, how it gets the job's MCP servers,
 * and how its final message is read.
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  defaultModels,
  defaultPromptCacheTtl,
  type Effort,
  type Harness,
  PI_PREFIX,
  type PromptCacheTtl,
  type Selection,
} from "../lib/config.ts";
import type { McpServer } from "../lib/deployment.ts";
import { type Inference, inferenceHost } from "../lib/inference.ts";
import { type CustomModelConfig, isCompletionsModel, piEndpointModelSpec } from "../lib/models.ts";

export interface HarnessInvocation {
  readonly command: string;
  readonly args: readonly string[];
  /** The prompt, on stdin. Undefined: it is in `args`. */
  readonly stdin: string | undefined;
  /** Variables added to the CLI's environment. */
  readonly env: Readonly<Record<string, string>>;
  /** Reads the harness's final message once it has exited 0. */
  readonly readReport: (stdout: string) => Promise<string>;
  /** The session the run worked in, which a later run can continue; undefined for a CLI kiln can't resume. */
  readonly sessionOf: (stdout: string) => string | undefined;
  /** Whether a later run can continue this one's session: what lets a steer stop the CLI mid-run. */
  readonly resumes: boolean;
  /**
   * The CLI's settings files: the job's MCP servers, and Pi's endpoint. The worker writes them owner-only
   * before the CLI starts and deletes them after it exits. The CLI gets their paths, never their contents:
   * a command line is readable by every process on the machine, and `ps` prints it.
   */
  readonly files: readonly { readonly path: string; readonly text: string }[];
}

/** The job's MCP servers, and where the CLI reads them from (`mcpFilePath`). */
export interface McpSettings {
  readonly servers: Readonly<Record<string, ResolvedMcp>>;
  readonly path: string;
}

/** Where a CLI reads the job's MCP servers from: Pi from its own folder; the others take any path. */
export function mcpFilePath(
  harness: Harness,
  dirs: { readonly pi: string; readonly private: string },
): string {
  return harness === "pi" ? join(dirs.pi, "mcp.json") : join(dirs.private, `${harness}-mcp.json`);
}

export type HarnessBins = Readonly<Record<Harness, string>>;

/** Pi is the release kiln installs on Pi machines (PI_VERSION), not whatever the machine's image carries. */
export const defaultBins: HarnessBins = {
  claude: "claude",
  pi: join(homedir(), PI_PREFIX, "bin", "pi"),
  opencode: "opencode",
};

/** OpenCode reaches AI Gateway models through its `vercel` provider. */
export const GATEWAY_PROVIDER = "vercel";

/** Pi's folder under the worker's work directory: its endpoint settings, MCP servers, and sessions. */
export const PI_DIR = "pi";

/** The Pi provider for OpenAI Responses models: OpenAI's own, pointed at the endpoint. */
export const PI_PROVIDER = "openai";
/** The Pi provider for OpenAI Chat Completions models (such as DeepSeek via OpenRouter on the endpoint). */
export const PI_ENDPOINT_PROVIDER = "endpoint";

/**
 * Pi's models.json for the deployment's inference endpoint: its OpenAI Responses API at the host's /v1, and
 * when the selected model uses OpenAI Chat Completions (such as `deepseek/deepseek-v4.1-flash-1214`), an
 * `endpoint` provider registering that model explicitly. The key is read from INFERENCE_API_KEY when Pi
 * starts, so the file names the variable and never holds the key.
 */
export function piModels(
  endpoint: Inference,
  selection?: Pick<Selection, "model">,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): string {
  const baseUrl = `${inferenceHost(endpoint.baseURL)}/v1`;
  const providers: Record<string, unknown> = {
    [PI_PROVIDER]: { baseUrl, apiKey: "$INFERENCE_API_KEY" },
  };
  if (selection?.model && isCompletionsModel(selection.model, custom)) {
    const spec = piEndpointModelSpec(selection.model, custom);
    providers[PI_ENDPOINT_PROVIDER] = {
      baseUrl,
      api: "openai-completions",
      apiKey: "$INFERENCE_API_KEY",
      authHeader: true,
      models: [
        {
          id: spec.id,
          name: spec.label,
          reasoning: spec.reasoning,
          input: ["text"],
          contextWindow: spec.contextWindow,
          maxTokens: spec.maxTokens,
          cost: spec.cost,
        },
      ],
    };
  }
  return JSON.stringify({ providers });
}

/** OpenCode's reasoning efforts stop at xhigh. */
export function topEffort(effort: Effort): string {
  return effort === "max" ? "xhigh" : effort;
}

/** An MCP server with its ${VAR} references filled in from the worker's environment. */
export type ResolvedMcp = McpServer;

/** The repo's secrets a job needs and doesn't have. The job waits for them instead of failing. */
export class MissingSecrets extends Error {
  override readonly name = "MissingSecrets";
  readonly names: readonly string[];
  constructor(names: readonly string[]) {
    super(`this repo's secrets don't have ${names.join(", ")}, which its MCP servers need`);
    this.names = names;
  }
}

/** Fills ${NAME} references from `env`. Throws MissingSecrets naming every variable that is missing. */
export function resolveMcp(
  servers: Readonly<Record<string, McpServer>>,
  names: readonly string[],
  env: NodeJS.ProcessEnv,
): Record<string, ResolvedMcp> {
  const missing = new Set<string>();
  const fill = (value: string) =>
    value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
      const found = env[name];
      if (found === undefined || found === "") missing.add(name);
      return found ?? "";
    });
  const fillAll = (record: Readonly<Record<string, string>> | undefined) =>
    record ? Object.fromEntries(Object.entries(record).map(([key, value]) => [key, fill(value)])) : undefined;

  const resolved: Record<string, ResolvedMcp> = {};
  for (const name of names) {
    const server = servers[name];
    if (!server) throw new Error(`MCP server "${name}" is not defined in lib/config.ts`);
    if ("url" in server) {
      const headers = fillAll(server.headers);
      resolved[name] = { url: fill(server.url), ...(headers ? { headers } : {}) };
    } else {
      const env = fillAll(server.env);
      resolved[name] = {
        command: server.command,
        args: (server.args ?? []).map(fill),
        ...(env ? { env } : {}),
      };
    }
  }
  if (missing.size > 0) throw new MissingSecrets([...missing].sort());
  return resolved;
}

/**
 * Claude Code settings for every job. No co-author trailer or "Generated with" line: `attribution` for current
 * versions, `includeCoAuthoredBy` for older ones. The prompt cache TTL for the session and its subagents
 * (lib/config.ts, defaultPromptCacheTtl). No compaction while idle: on a one-hour cache, Claude Code summarizes a
 * long session by itself as the cache nears expiry, and a job's session keeps its whole history.
 */
export function claudeSettings(promptCacheTtl: PromptCacheTtl) {
  return {
    attribution: { commit: "", pr: "" },
    includeCoAuthoredBy: false,
    promptCacheTtl,
    subagentPromptCacheTtl: promptCacheTtl,
    idleCompaction: false,
  } as const;
}

export function harnessInvocation(
  selection: Selection,
  prompt: string,
  cwd: string,
  /** Pi's own folder on the machine: its endpoint settings, MCP servers, and sessions. */
  piDir: string,
  mcp: McpSettings = { servers: {}, path: "" },
  bins: HarnessBins = defaultBins,
  /** A session to continue, from an earlier run on this machine: Claude Code and Pi. */
  resume?: string,
  /** The deployment's inference endpoint, which Pi runs on. Claude Code gets it through its environment. */
  endpoint?: Inference,
  /** Claude Code's prompt cache TTL. */
  promptCacheTtl: PromptCacheTtl = defaultPromptCacheTtl,
  /** Optional custom model specs from kiln.config.yaml. */
  customModels?: Readonly<Record<string, CustomModelConfig>>,
): HarnessInvocation {
  const servers = Object.entries(mcp.servers);
  /** The file the CLI reads its servers from, when the job has any. */
  const serversFile = (text: () => string) => (servers.length > 0 ? [{ path: mcp.path, text: text() }] : []);
  switch (selection.harness) {
    case "claude": {
      /*
       * The machine is the sandbox: there is no person to answer a permission prompt. stream-json puts
       * each event in the log as it happens, so a failed run's log shows how far it got.
       */
      const args = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "bypassPermissions",
      ];
      args.push("--settings", JSON.stringify(claudeSettings(promptCacheTtl)));
      args.push("--effort", selection.effort);
      if (selection.model) args.push("--model", selection.model);
      if (resume) args.push("--resume", resume);
      if (servers.length > 0) args.push("--mcp-config", mcp.path);
      return {
        command: bins.claude,
        args,
        stdin: prompt,
        env: {},
        readReport: async (out) => claudeReport(out),
        sessionOf: claudeSession,
        resumes: true,
        files: serversFile(() =>
          JSON.stringify({
            mcpServers: Object.fromEntries(
              servers.map(([name, server]) => [
                name,
                "url" in server
                  ? { type: "http", url: server.url, headers: server.headers ?? {} }
                  : {
                      type: "stdio",
                      command: server.command,
                      args: server.args ?? [],
                      env: server.env ?? {},
                    },
              ]),
            ),
          }),
        ),
      };
    }
    case "pi": {
      if (!endpoint)
        throw new Error("pi runs on the deployment's inference endpoint, which this worker lacks");
      /*
       * Print mode writes only the final message to stdout and exits nonzero when the run ends in an error.
       * kiln names the session, so a later run on this machine continues it by the same name. With no
       * servers, MCP stays off, so a file a crashed run left behind can't bring its servers back.
       */
      const session = resume ?? randomUUID();
      const model = selection.model ?? defaultModels.pi ?? "";
      const provider = isCompletionsModel(model, customModels) ? PI_ENDPOINT_PROVIDER : PI_PROVIDER;
      const args = ["--print", "--provider", provider, "--model", model];
      args.push("--thinking", selection.effort, "--session-id", session);
      if (servers.length === 0) args.push("--no-mcp");
      return {
        command: bins.pi,
        args,
        stdin: prompt,
        env: { INFERENCE_API_KEY: endpoint.apiKey, PI_CODING_AGENT_DIR: piDir, PI_OFFLINE: "1" },
        readReport: async (out) => piReport(out),
        sessionOf: () => session,
        resumes: true,
        files: [
          { path: join(piDir, "models.json"), text: piModels(endpoint, { model }, customModels) },
          ...serversFile(() =>
            JSON.stringify({
              mcpServers: Object.fromEntries(
                servers.map(([name, server]) => [
                  name,
                  "url" in server
                    ? { url: server.url, headers: server.headers ?? {} }
                    : { command: server.command, args: server.args ?? [], env: server.env ?? {} },
                ]),
              ),
            }),
          ),
        ],
      };
    }
    case "opencode": {
      const args = ["run", "--format", "json", "--auto", "--dir", cwd];
      if (selection.model) args.push("-m", `${GATEWAY_PROVIDER}/${selection.model}`);
      args.push("--variant", topEffort(selection.effort));
      args.push(prompt);
      return {
        command: bins.opencode,
        args,
        stdin: undefined,
        env: servers.length > 0 ? { OPENCODE_CONFIG: mcp.path } : {},
        readReport: async (out) => opencodeReport(out),
        sessionOf: () => undefined,
        resumes: false,
        files: serversFile(() =>
          JSON.stringify({
            mcp: Object.fromEntries(
              servers.map(([name, server]) => [
                name,
                "url" in server
                  ? { type: "remote", url: server.url, headers: server.headers ?? {}, enabled: true }
                  : {
                      type: "local",
                      command: [server.command, ...(server.args ?? [])],
                      environment: server.env ?? {},
                      enabled: true,
                    },
              ]),
            ),
          }),
        ),
      };
    }
  }
}

/** `claude -p --output-format stream-json` prints one event per line; the last `result` holds the final message. */
export function claudeReport(stdout: string): string {
  const results: { result?: unknown; is_error?: unknown }[] = [];
  for (const line of stdout.split("\n")) {
    const event = parseLine(line);
    if (event?.type === "result" || (event && "is_error" in event)) results.push(event);
  }
  const last = results.at(-1);
  if (!last) throw new Error(`claude printed no JSON result: ${stdout.trim().slice(-200)}`);
  if (last.is_error === true)
    throw new Error(`claude reported an error: ${String(last.result).slice(0, 500)}`);
  /*
   * One result per turn. A background command that finishes after the final message starts another
   * turn, whose short reply ("the report above stands") must not replace the report: keep them all.
   */
  const texts = results
    .filter((event) => event.is_error !== true && typeof event.result === "string")
    .map((event) => (event.result as string).trim())
    .filter(Boolean);
  if (texts.length === 0) throw new Error("claude's JSON result has no text");
  return texts.join("\n\n");
}

/** The session Claude Code worked in: every stream-json event names it, the first one before any model call. */
export function claudeSession(stdout: string): string | undefined {
  let session: string | undefined;
  for (const line of stdout.split("\n")) {
    const id = parseLine(line)?.session_id;
    if (typeof id === "string" && id) session = id;
  }
  return session;
}

/** `pi --print` prints the final message and nothing else. */
export function piReport(stdout: string): string {
  const report = stdout.trim();
  if (!report) throw new Error("pi printed no final message");
  return report;
}

/** Pi's own explanation of a failed run: the last line it wrote to stderr that isn't a warning. */
export function piError(stderr: string): string | undefined {
  return stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("Warning:"))
    .at(-1);
}

/** `opencode run --format json` prints one event per line; the final message is the last message's text parts. */
export function opencodeReport(stdout: string): string {
  const texts = new Map<string, string[]>();
  let last: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let event: { type?: string; error?: unknown; part?: { messageID?: string; text?: string } };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "error")
      throw new Error(`opencode reported an error: ${JSON.stringify(event.error ?? event).slice(0, 500)}`);
    if (event.type === "text" && event.part?.messageID && typeof event.part.text === "string") {
      const parts = texts.get(event.part.messageID) ?? [];
      parts.push(event.part.text);
      texts.set(event.part.messageID, parts);
      last = event.part.messageID;
    }
  }
  const report = last ? (texts.get(last) ?? []).join("").trim() : "";
  if (!report) throw new Error("opencode printed no final message");
  return report;
}

function parseLine(line: string): Record<string, unknown> | undefined {
  if (!line.trim().startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
