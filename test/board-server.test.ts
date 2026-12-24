import { board } from "@vercel/board";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_PRINCIPAL_ID,
  type BoardServer,
  createBoardServer,
  tokenAuthenticator,
  WORKER_PRINCIPAL_ID,
} from "../lib/board-server.ts";
import { workerTokenCheck } from "../lib/machines.ts";

let running: BoardServer | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
  delete process.env.BOARD_URL;
  delete process.env.BOARD_TOKEN;
});

describe("tokenAuthenticator", () => {
  it("refuses empty or matching agent/worker tokens", () => {
    expect(() => tokenAuthenticator({ agentToken: "", workerToken: "b" })).toThrow(/requires both/);
    expect(() => tokenAuthenticator({ agentToken: "same", workerToken: "same" })).toThrow(/distinct/);
  });

  it("authenticates agent and worker tokens as distinct principals and rejects invalid tokens", () => {
    const auth = tokenAuthenticator({ agentToken: "agent-secret-1", workerToken: "worker-secret-2" });
    expect(auth({ credential: "agent-secret-1" })).toMatchObject({ id: AGENT_PRINCIPAL_ID, kind: "person" });
    expect(auth({ credential: "worker-secret-2" })).toMatchObject({
      id: WORKER_PRINCIPAL_ID,
      kind: "person",
    });
    const missing = auth({ credential: null });
    expect(missing).toBeInstanceOf(Response);
    expect((missing as Response).status).toBe(401);
    const bad = auth({ credential: "wrong" });
    expect(bad).toBeInstanceOf(Response);
    expect((bad as Response).status).toBe(401);
  });
});

describe("createBoardServer", () => {
  it("serves healthz, enforces bearer auth, and supports full agent + worker task flow over HTTP", async () => {
    running = await createBoardServer({
      memory: true,
      port: 0,
      agentToken: "agent-token-xyz",
      workerToken: "worker-token-abc",
    });

    const health = await fetch(`http://127.0.0.1:${running.port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const unauth = await fetch(`${running.url}/me`);
    expect(unauth.status).toBe(401);

    const wrong = await fetch(`${running.url}/me`, {
      headers: { authorization: "Bearer nope" },
    });
    expect(wrong.status).toBe(401);

    process.env.BOARD_URL = running.url;
    process.env.BOARD_TOKEN = "agent-token-xyz";
    const agentBoard = board();
    const agentMe = await agentBoard.me();
    expect(agentMe.actor).toBe(AGENT_PRINCIPAL_ID);

    const posted = await agentBoard.tasks.create("jobs", {
      text: "## Fix bug\nBrief",
      labels: { kiln: "job", repo: "app" },
    });

    const validCheck = workerTokenCheck({ BOARD_URL: running.url, BOARD_TOKEN: "worker-token-abc" });
    expect(await validCheck()).toBeNull();
    const badCheck = workerTokenCheck({ BOARD_URL: running.url, BOARD_TOKEN: "wrong-token" });
    expect(await badCheck()).toContain("invalid board bearer token");

    process.env.BOARD_TOKEN = "worker-token-abc";
    const workerBoard = board().as("claude");
    const workerMe = await workerBoard.me();
    expect(workerMe.actor).toBe(`${WORKER_PRINCIPAL_ID}+claude`);
    expect(agentMe.actor).not.toBe(workerMe.actor);

    const claim = await workerBoard.tasks.claim(posted.task.id, { lease: 60 });
    await claim.complete("Fixed and tested.");

    const thread = await agentBoard.thread(posted.task.id);
    expect(thread.message.by?.actor).toBe(AGENT_PRINCIPAL_ID);
    expect(thread.message.task?.state).toBe("completed");
    expect(thread.message.task?.result).toBe("Fixed and tested.");
  });
});
