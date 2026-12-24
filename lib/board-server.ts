/**
 * Self-hosted HTTP server for `@vercel/board` backed by its local SQLite store (`local()`).
 *
 * Replaces Vercel's hosted Board API on a Ring0 deployment: the agent talks to it over loopback
 * (`http://127.0.0.1:4100/api/board`) and worker microVMs reach it over the private Ring0 VLAN
 * (`http://<agent>.internal:4100/api/board`). Every request requires a bearer token; agent and
 * worker tokens authenticate as distinct principals so workers cannot spoof agent-posted jobs.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { type Board, board } from "@vercel/board";
import { type LocalBackend, local } from "@vercel/board/backend-local";

export const DEFAULT_BOARD_BASE_PATH = "/api/board";
export const AGENT_PRINCIPAL_ID = "local:user:kiln-agent";
export const WORKER_PRINCIPAL_ID = "local:user:kiln-worker";

export interface BoardAuthConfig {
  /** Bearer token for the agent itself (owns jobs, work items, swarms, wishes). */
  readonly agentToken: string;
  /** Bearer token for worker microVMs (claims/settles jobs; distinct actor from the agent). */
  readonly workerToken: string;
}

export interface BoardServerOptions extends BoardAuthConfig {
  /** Directory holding the SQLite database and attachment blobs (ignored when `memory` is true). */
  readonly dir?: string;
  /** Keep the board strictly in memory (for unit tests). */
  readonly memory?: boolean;
  /** Bind interface (default `127.0.0.1`). */
  readonly host?: string;
  /** TCP port (default `4100`; pass `0` for an ephemeral port in tests). */
  readonly port?: number;
  /** Base URL path the board API is mounted at (default `/api/board`). */
  readonly basePath?: string;
  /** Public URL used by board discovery/audience metadata. */
  readonly publicUrl?: string;
}

export interface BoardServer {
  readonly server: Server;
  readonly port: number;
  readonly url: string;
  readonly team: Board;
  readonly backend: LocalBackend;
  close(): Promise<void>;
}

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

function equalSecret(actual: string, expected: string): boolean {
  return timingSafeEqual(digest(actual), digest(expected));
}

/**
 * Verifies static bearer tokens against the configured agent and worker secrets using
 * constant-time SHA-256 comparisons. Refuses missing or unrecognized tokens with HTTP 401.
 */
export function tokenAuthenticator(config: BoardAuthConfig) {
  const agentToken = config.agentToken.trim();
  const workerToken = config.workerToken.trim();
  if (!agentToken || !workerToken) {
    throw new Error("Board server requires both agentToken and workerToken");
  }
  if (equalSecret(agentToken, workerToken)) {
    throw new Error("Board server agentToken and workerToken must be distinct");
  }
  return (request: { readonly credential: string | null }) => {
    const token = request.credential?.trim();
    if (!token) {
      return Response.json(
        { error: { code: "unauthorized", message: "missing board bearer token" } },
        { status: 401 },
      );
    }
    if (equalSecret(token, agentToken)) {
      return {
        id: AGENT_PRINCIPAL_ID,
        kind: "person" as const,
        handle: "kiln",
        expiresAt: null,
      };
    }
    if (equalSecret(token, workerToken)) {
      return {
        id: WORKER_PRINCIPAL_ID,
        kind: "person" as const,
        handle: "worker",
        expiresAt: null,
      };
    }
    return Response.json(
      { error: { code: "unauthorized", message: "invalid board bearer token" } },
      { status: 401 },
    );
  };
}

function toWebRequest(req: IncomingMessage, origin: string): Request {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", origin);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers,
    ...(hasBody ? { body: Readable.toWeb(req) as unknown as BodyInit, duplex: "half" as const } : {}),
  };
  return new Request(url, init);
}

async function writeWebResponse(web: Response, res: ServerResponse): Promise<void> {
  res.statusCode = web.status;
  web.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });
  if (!web.body) {
    res.end();
    return;
  }
  const reader = web.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && !res.destroyed) {
        await new Promise<void>((resolve, reject) => {
          res.write(value, (err) => (err ? reject(err) : resolve()));
        });
      }
    }
  } finally {
    reader.releaseLock();
    if (!res.writableEnded) res.end();
  }
}

/** Starts a local SQLite `@vercel/board` HTTP server with static agent/worker bearer authentication. */
export async function createBoardServer(options: BoardServerOptions): Promise<BoardServer> {
  const basePath = (options.basePath ?? DEFAULT_BOARD_BASE_PATH).replace(/\/+$/, "");
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4100;
  const backend = local(options.memory ? { memory: true } : { ...(options.dir ? { dir: options.dir } : {}) });
  const authenticate = tokenAuthenticator({
    agentToken: options.agentToken,
    workerToken: options.workerToken,
  });

  let boundPort = port;
  let team: Board | undefined;

  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok: true }));
      return;
    }
    if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
      return;
    }
    const origin = options.publicUrl
      ? new URL(options.publicUrl).origin
      : `http://${req.headers.host ?? `${host}:${boundPort}`}`;
    const webRequest = toWebRequest(req, origin);
    (team as Board)
      .fetch(webRequest)
      .then((webResponse) => writeWebResponse(webResponse, res))
      .catch((error: unknown) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json");
        }
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              error: {
                code: "internal_error",
                message: error instanceof Error ? error.message : String(error),
              },
            }),
          );
        }
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  boundPort = address.port;
  const clientHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const url = options.publicUrl ?? `http://${clientHost}:${boundPort}${basePath}`;
  team = board({ backend, basePath, url, authenticate });

  return {
    server,
    port: boundPort,
    url,
    team,
    backend,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await backend.close();
    },
  };
}
