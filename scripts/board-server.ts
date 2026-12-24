/**
 * Standalone self-hosted `@vercel/board` server for running kiln without Vercel Board.
 *
 *   node scripts/board-server.ts
 *
 * Environment:
 * - KILN_BOARD_DIR: SQLite and attachments directory (default `/var/lib/kiln/board`)
 * - KILN_BOARD_HOST: bind host (default `0.0.0.0` so Ring0 VLAN workers can reach it)
 * - KILN_BOARD_PORT: TCP port (default `4100`)
 * - KILN_BOARD_AGENT_TOKEN (or BOARD_TOKEN): agent bearer token
 * - KILN_BOARD_WORKER_TOKEN (or WORKER_BOARD_TOKEN): worker bearer token (must differ from agent)
 * - KILN_BOARD_PUBLIC_URL: optional canonical board URL for discovery metadata
 */

import { mkdirSync } from "node:fs";
import { createBoardServer } from "../lib/board-server.ts";

async function main(): Promise<void> {
  const dir = process.env.KILN_BOARD_DIR?.trim() || "/var/lib/kiln/board";
  const host = process.env.KILN_BOARD_HOST?.trim() || "0.0.0.0";
  const port = Number(process.env.KILN_BOARD_PORT?.trim() || "4100");
  const agentToken = (process.env.KILN_BOARD_AGENT_TOKEN ?? process.env.BOARD_TOKEN ?? "").trim();
  const workerToken = (process.env.KILN_BOARD_WORKER_TOKEN ?? process.env.WORKER_BOARD_TOKEN ?? "").trim();
  const publicUrl = process.env.KILN_BOARD_PUBLIC_URL?.trim() || undefined;

  if (!agentToken || !workerToken) {
    throw new Error(
      "Set KILN_BOARD_AGENT_TOKEN (or BOARD_TOKEN) and KILN_BOARD_WORKER_TOKEN (or WORKER_BOARD_TOKEN)",
    );
  }
  mkdirSync(dir, { recursive: true });
  const running = await createBoardServer({
    dir,
    host,
    port,
    agentToken,
    workerToken,
    ...(publicUrl ? { publicUrl } : {}),
  });
  console.info(
    JSON.stringify({ event: "board_server.listening", host, port: running.port, dir, url: running.url }),
  );

  const shutdown = async (signal: string) => {
    console.info(JSON.stringify({ event: "board_server.stopping", signal }));
    await running.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
