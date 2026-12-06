import { beforeEach, describe, expect, it } from "vitest";
import {
  agentCredentials,
  hideValues,
  MAX_LOG_LINES,
  machineViews,
  viewMachine,
  workerLog,
} from "../lib/machine-logs.ts";
import { createRing0Client, type Ring0Client, type Ring0SandboxState } from "../lib/ring0.ts";
import { type FakeMachine, FakeRing0 } from "./fixtures/fake-ring0.ts";

let fake: FakeRing0;
let ring0: Ring0Client;

function machine(id: string, fields: Partial<FakeMachine> = {}): FakeMachine {
  const made: FakeMachine = {
    id,
    name: `kiln-job-claude-msg_${id}`,
    state: "running",
    created_at: "2026-11-28T10:00:00.000Z",
    size: "default",
    environment: undefined,
    env: {},
    idle_hibernate_secs: 0,
    hard_ttl_secs: 3600,
    network_policy: undefined,
    files: [],
    commands: [],
    folders: new Set(),
    starts: 1,
    wakes: 0,
    ...fields,
  };
  fake.machines.push(made);
  return made;
}

beforeEach(() => {
  fake = new FakeRing0();
  ring0 = createRing0Client({ apiKey: "ring0_test", fetch: fake.fetch, retryAttempts: 1 });
});

describe("machineViews", () => {
  it("shows each job machine with its job, harness, state, and age, oldest first", async () => {
    machine("sbx-2", {
      state: "hibernated",
      name: "kiln-job-pi-msg_b",
      size: "small",
      created_at: "2026-11-28T10:10:00.000Z",
    });
    machine("sbx-1");
    const now = Date.parse("2026-11-28T10:30:00.000Z");
    expect(await machineViews(ring0, now)).toEqual([
      {
        machine: "sbx-1",
        job: "msg_sbx-1",
        harness: "claude",
        size: "medium",
        state: "running",
        minutes: 30,
      },
      { machine: "sbx-2", job: "msg_b", harness: "pi", size: "small", state: "hibernated", minutes: 20 },
    ]);
  });

  it("leaves out every microVM on the account that isn't a job's", async () => {
    machine("sbx-1");
    fake.others = [
      {
        id: "sbx-agent",
        name: "eve-sbx-ring0-abc",
        state: "running",
        created_at: "2026-11-28T09:00:00.000Z",
      },
      { id: "sbx-runner", name: "ring0-runner-7", state: "running", created_at: "2026-11-28T09:00:00.000Z" },
      { id: "sbx-bare", state: "running", created_at: "2026-11-28T09:00:00.000Z" },
    ];
    expect((await machineViews(ring0)).map((view) => view.machine)).toEqual(["sbx-1"]);
  });

  it("reports ring0's own word for a machine's state", () => {
    const states: Ring0SandboxState[] = ["creating", "running", "hibernated", "stopped", "error"];
    for (const state of states)
      expect(
        viewMachine(
          {
            id: "sbx-9",
            job: "msg_9",
            harness: "claude",
            size: "small",
            state,
            createdAt: "2026-11-28T10:00:00.000Z",
            generation: 1,
            deadline: Date.parse("2026-11-28T14:00:00.000Z"),
          },
          Date.parse("2026-11-28T10:00:00.000Z"),
        ),
      ).toEqual({ machine: "sbx-9", job: "msg_9", harness: "claude", size: "small", state, minutes: 0 });
  });
});

describe("workerLog", () => {
  it("says when there is no machine for the job", async () => {
    expect(await workerLog(ring0, "msg_gone")).toEqual({
      missing: "no job machine for msg_gone: it may have finished and been deleted",
    });
  });

  it("says a hibernated machine's log waits in its saved state, without waking it or running anything on it", async () => {
    const made = machine("sbx-1", { state: "hibernated" });
    expect(await workerLog(ring0, "sbx-1")).toEqual({
      machine: "sbx-1",
      job: "msg_sbx-1",
      asleep: "hibernated",
    });
    expect(made.commands).toEqual([]);
    expect(made.state).toBe("hibernated");
  });

  it("fails when the machine can't run the read, rather than return an empty log", async () => {
    machine("sbx-1");
    const refusing = createRing0Client({
      apiKey: "ring0_test",
      retryAttempts: 1,
      fetch: async (input, init) =>
        String(input).endsWith("/commands")
          ? Response.json({ error: "bad_gateway", message: "guest unreachable" }, { status: 502 })
          : fake.fetch(input, init),
    });
    await expect(workerLog(refusing, "sbx-1")).rejects.toThrow(/ring0 exec: 502/);
  });

  it("reads the end of a running machine's worker log, by job or machine ID", async () => {
    const made = machine("sbx-1", { log: '{"event":"worker.ready"}' });
    expect(await workerLog(ring0, "msg_sbx-1")).toEqual({
      machine: "sbx-1",
      job: "msg_sbx-1",
      log: '{"event":"worker.ready"}',
    });
    expect(await workerLog(ring0, "sbx-1", 10_000)).toMatchObject({ machine: "sbx-1" });
    expect(made.commands).toEqual([
      "tail -n 100 /home/user/.kiln/worker.log 2> /dev/null || true",
      `tail -n ${MAX_LOG_LINES} /home/user/.kiln/worker.log 2> /dev/null || true`,
    ]);
  });

  it("never reads the coding CLI's own log, which isn't masked until its run ends", async () => {
    const made = machine("sbx-1");
    await workerLog(ring0, "sbx-1");
    expect(made.commands.every((command) => !command.includes("logs/"))).toBe(true);
  });
});

describe("hideValues", () => {
  it("hides the agent's own credentials, longest first, and leaves short values alone", () => {
    const env = {
      WORKER_BOARD_TOKEN: "vcp_abcdefghijklmnop",
      WORKER_GH_TOKEN: "ghp_1234567890",
      KILN_GH_TOKEN: "ghp_1234567890_longer",
      WORKER_HARNESS: "claude",
      RING0_API_KEY: "ring0_secretkey",
      KILN_MODEL: "anthropic/claude-fable-5.2",
      INFERENCE_BASE_URL: "https://llm.example.com",
    };
    const credentials = agentCredentials(env);
    expect(Object.keys(credentials).sort()).toEqual([
      "KILN_GH_TOKEN",
      "RING0_API_KEY",
      "WORKER_BOARD_TOKEN",
      "WORKER_GH_TOKEN",
      "WORKER_HARNESS",
    ]);
    const log =
      "auth vcp_abcdefghijklmnop failed; push with ghp_1234567890_longer; harness claude; ring0_secretkey";
    expect(hideValues(log, credentials)).toBe(
      "auth [WORKER_BOARD_TOKEN hidden] failed; push with [KILN_GH_TOKEN hidden]; harness claude; [RING0_API_KEY hidden]",
    );
  });
});
