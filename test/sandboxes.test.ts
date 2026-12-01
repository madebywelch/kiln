import { describe, expect, it } from "vitest";
import {
  prunePlan,
  RETAIN_WINDOW_MS,
  retainNewSandboxes,
  type SandboxApi,
  type SandboxInfo,
  SNAPSHOT_RETENTION,
  type SnapshotInfo,
  storage,
} from "../lib/sandboxes.ts";
import { parseCommand, report } from "../scripts/sandboxes.ts";
import { projectEnv } from "../scripts/vercel-env.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY = 86_400_000;
const session = (id: string, fields: Partial<SandboxInfo> = {}): SandboxInfo => ({
  name: `eve-sbx-vercel-${id}`,
  status: "stopped",
  createdAt: NOW - 60_000,
  updatedAt: NOW - 60_000,
  statusUpdatedAt: NOW - 60_000,
  ...fields,
});

/** A sandbox API over a newest-first list, recording what it limited and failing where told. */
function fakeApi(sandboxes: readonly SandboxInfo[], failing: readonly string[] = []) {
  const retained: string[] = [];
  let read = 0;
  const api: SandboxApi = {
    async *newestFirst() {
      for (const sandbox of sandboxes) {
        read++;
        yield sandbox;
      }
    },
    async retain(name) {
      if (failing.includes(name)) throw new Error("503 from Vercel");
      retained.push(name);
    },
  };
  return { api, retained, read: () => read };
}

describe("retainNewSandboxes", () => {
  it("keeps going past a sandbox Vercel refused, and reports it", async () => {
    const fake = fakeApi([session("a"), session("b")], ["eve-sbx-vercel-a"]);
    const result = await retainNewSandboxes(fake.api, NOW);
    expect(result.failed).toEqual([{ name: "eve-sbx-vercel-a", error: "Error: 503 from Vercel" }]);
    expect(result.retained).toEqual(["eve-sbx-vercel-b"]);
  });

  it("limits only eve's session sandboxes that have no limit, and stops reading at the hour's edge", async () => {
    const fake = fakeApi([
      session("new"),
      session("limited", { keepLastSnapshots: { count: 1 } }),
      { ...session("x"), name: "eve-sbx-tpl-vercel-abc" },
      { ...session("y"), name: "made-by-hand" },
      session("old", { createdAt: NOW - RETAIN_WINDOW_MS - 1 }),
      session("older", { createdAt: NOW - 2 * RETAIN_WINDOW_MS }),
    ]);
    const result = await retainNewSandboxes(fake.api, NOW);
    expect(result).toEqual({ retained: ["eve-sbx-vercel-new"], failed: [] });
    expect(fake.read()).toBe(5);
  });

  it("keeps a session's newest snapshot only, for sandboxSnapshotDays after its last use", () => {
    expect(SNAPSHOT_RETENTION).toEqual({
      snapshotExpiration: 3 * DAY,
      keepLastSnapshots: { count: 1, deleteEvicted: true },
    });
  });
});

describe("prunePlan", () => {
  it("removes session sandboxes idle over the limit, by when they last stopped, and never a running one", () => {
    const idle = session("idle", { statusUpdatedAt: NOW - 4 * DAY, updatedAt: NOW - 4 * DAY });
    const relimited = session("relimited", { statusUpdatedAt: NOW - 4 * DAY, updatedAt: NOW });
    const recent = session("recent", { statusUpdatedAt: NOW - 2 * DAY });
    const running = session("running", { status: "running", statusUpdatedAt: NOW - 9 * DAY });
    const template = { ...idle, name: "eve-sbx-tpl-vercel-abc" };
    const plan = prunePlan([idle, relimited, recent, running, template], NOW);
    expect(plan.remove.map((sandbox) => sandbox.name)).toEqual([
      "eve-sbx-vercel-idle",
      "eve-sbx-vercel-relimited",
    ]);
    expect(plan.keep.map((sandbox) => sandbox.name)).toEqual([
      "eve-sbx-vercel-recent",
      "eve-sbx-vercel-running",
    ]);
  });
});

describe("storage", () => {
  const snapshot = (id: string, sizeBytes: number, fields: Partial<SnapshotInfo> = {}): SnapshotInfo => ({
    id,
    status: "created",
    sizeBytes,
    creationMethod: "automatic",
    ...fields,
  });

  it("splits snapshots into each sandbox's newest, older ones, and eve's earlier templates", () => {
    const held = storage(
      [
        session("a", { currentSnapshotId: "s2" }),
        session("b", { currentSnapshotId: "s3", keepLastSnapshots: { count: 1 } }),
        { ...session("t"), name: "eve-sbx-tpl-vercel-abc", currentSnapshotId: "t2" },
      ],
      [
        snapshot("s1", 300),
        snapshot("s2", 310),
        snapshot("s3", 320),
        snapshot("t1", 200, { creationMethod: "manual" }),
        snapshot("t2", 210, { creationMethod: "manual" }),
        snapshot("gone", 999, { status: "deleted" }),
      ],
    );
    expect(held).toEqual({
      sandboxes: { session: 2, limited: 1, other: 1 },
      current: { count: 3, bytes: 840 },
      older: { count: 1, bytes: 300 },
      templates: { count: 1, bytes: 200 },
    });
  });
});

describe("pnpm sandboxes", () => {
  it("takes prune or nothing", () => {
    expect(parseCommand([])).toEqual({ prune: false });
    expect(parseCommand(["prune"])).toEqual({ prune: true });
    expect(() => parseCommand(["delete"])).toThrow(/usage: pnpm sandboxes \[prune\]/);
    expect(() => parseCommand(["prune", "--all"])).toThrow();
  });

  it("says what prune would delete before it deletes anything", () => {
    const plan = prunePlan(
      [
        session("idle", { statusUpdatedAt: NOW - 4 * DAY }),
        session("recent"),
        session("kept", { keepLastSnapshots: { count: 1 } }),
      ],
      NOW,
    );
    const text = report(
      {
        sandboxes: { session: 3, limited: 1, other: 0 },
        current: { count: 3, bytes: 9e8 },
        older: { count: 2, bytes: 6e8 },
        templates: { count: 0, bytes: 0 },
      },
      plan,
    );
    expect(text).toContain("snapshots: 5, 1.5 GB");
    expect(text).toContain(
      "prune: deletes 1 session sandboxes idle over 3 days, with their snapshots; keeps 2 and limits 1 of them, deleting their older snapshots",
    );
  });
});

describe("projectEnv", () => {
  it("names what a pull lacked instead of running without it", () => {
    expect(() => projectEnv(["VERCEL_OIDC_TOKEN"], {}, () => ({ OTHER: "x" }))).toThrow(
      "vercel env pull gave no VERCEL_OIDC_TOKEN: is this the agent's project?",
    );
  });

  it("reads the environment when every setting is there, and pulls only when one isn't", () => {
    let pulls = 0;
    const pull = () => {
      pulls++;
      return { A: "pulled-a", B: "pulled-b" };
    };
    expect(projectEnv(["A", "B"], { A: "a", B: "b" }, pull)).toEqual({ A: "a", B: "b" });
    expect(pulls).toBe(0);
    expect(projectEnv(["A", "B"], { A: "a" }, pull)).toEqual({ A: "pulled-a", B: "pulled-b" });
    expect(pulls).toBe(1);
  });
});
