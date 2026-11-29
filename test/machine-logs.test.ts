import { beforeEach, describe, expect, it } from "vitest";
import { Boat } from "../lib/boat.ts";
import {
  agentCredentials,
  hideValues,
  jobMachines,
  MAX_LOG_LINES,
  viewMachine,
  workerLog,
} from "../lib/machine-logs.ts";
import { FakeBoat, type FakeMachine } from "./fixtures/fake-boat.ts";

let fake: FakeBoat;
let boat: Boat;

function machine(id: string, fields: Partial<FakeMachine> = {}): FakeMachine {
  const made: FakeMachine = {
    id,
    name: id,
    state: "idle",
    createdAt: "2026-11-28T10:00:00.000Z",
    labels: { kiln: "worker", job: `msg_${id}`, harness: "claude" },
    setupStatus: "done",
    setupError: null,
    environment: "kiln-none",
    files: [],
    setupScript: "",
    ttlSeconds: 3600,
    snapshots: true,
    commands: [],
    folders: new Set(),
    resumes: 0,
    ...fields,
  };
  fake.machines.push(made);
  return made;
}

beforeEach(() => {
  fake = new FakeBoat();
  boat = new Boat("key", fake.fetch);
});

describe("jobMachines", () => {
  it("shows each job machine with its job, harness, state, setup, and age, calling a stopped one stopped", async () => {
    machine("bx_1", { setupStatus: "failed", setupError: "curl: (22) 404" });
    machine("bx_2", { state: "archived" });
    const now = Date.parse("2026-11-28T10:30:00.000Z");
    expect(await jobMachines(boat, now)).toEqual([
      {
        machine: "bx_1",
        job: "msg_bx_1",
        harness: "claude",
        state: "idle",
        setup: "failed",
        setupError: "curl: (22) 404",
        minutes: 30,
      },
      { machine: "bx_2", job: "msg_bx_2", harness: "claude", state: "stopped", setup: "done", minutes: 30 },
    ]);
  });

  it("says what it can't tell rather than inventing it", () => {
    const bare = { id: "bx_9", state: "running", createdAt: "2026-11-28T10:00:00.000Z" };
    expect(viewMachine(bare, Date.parse("2026-11-28T10:00:00.000Z"))).toEqual({
      machine: "bx_9",
      job: "",
      harness: "?",
      state: "running",
      setup: "?",
      minutes: 0,
    });
  });
});

describe("workerLog", () => {
  it("reads the end of a running machine's worker log, by job or machine ID", async () => {
    const made = machine("bx_1", { log: '{"event":"worker.ready"}' });
    expect(await workerLog(boat, "msg_bx_1")).toEqual({
      machine: "bx_1",
      job: "msg_bx_1",
      log: '{"event":"worker.ready"}',
    });
    expect(await workerLog(boat, "bx_1", 10_000)).toMatchObject({ machine: "bx_1" });
    expect(made.commands.map((c) => c.command)).toEqual([
      "tail -n 100 ~/.kiln/worker.log 2>/dev/null || true",
      `tail -n ${MAX_LOG_LINES} ~/.kiln/worker.log 2>/dev/null || true`,
    ]);
  });

  it("never reads the coding CLI's own log, which isn't masked until its run ends", async () => {
    const made = machine("bx_1");
    await workerLog(boat, "bx_1");
    expect(made.commands.every((c) => !c.command.includes("logs/"))).toBe(true);
  });

  it("says a stopped machine's log waits on its saved disk, without running anything on it", async () => {
    const made = machine("bx_1", { state: "archived" });
    expect(await workerLog(boat, "bx_1")).toEqual({ machine: "bx_1", job: "msg_bx_1", stopped: true });
    expect(made.commands).toEqual([]);
  });

  it("says when there is no machine for the job", async () => {
    expect(await workerLog(boat, "msg_gone")).toEqual({
      missing: "no job machine for msg_gone: it may have finished and been deleted",
    });
  });
});

describe("hideValues", () => {
  it("hides the agent's own credentials, longest first, and leaves short values alone", () => {
    const env = {
      WORKER_BOARD_TOKEN: "vcp_abcdefghijklmnop",
      WORKER_GH_TOKEN: "ghp_1234567890",
      KILN_GH_TOKEN: "ghp_1234567890_longer",
      WORKER_HARNESS: "claude",
      BOAT_API_KEY: "boat_secretkey",
      KILN_MODEL: "anthropic/claude-fable-5.2",
      INFERENCE_BASE_URL: "https://llm.example.com",
    };
    const credentials = agentCredentials(env);
    expect(Object.keys(credentials).sort()).toEqual([
      "BOAT_API_KEY",
      "KILN_GH_TOKEN",
      "WORKER_BOARD_TOKEN",
      "WORKER_GH_TOKEN",
      "WORKER_HARNESS",
    ]);
    const log =
      "auth vcp_abcdefghijklmnop failed; push with ghp_1234567890_longer; harness claude; boat_secretkey";
    expect(hideValues(log, credentials)).toBe(
      "auth [WORKER_BOARD_TOKEN hidden] failed; push with [KILN_GH_TOKEN hidden]; harness claude; [BOAT_API_KEY hidden]",
    );
  });
});
