import { describe, expect, it } from "vitest";
import type { Ring0SandboxRecord, Ring0SnapshotRecord } from "../lib/ring0.ts";
import { RING0_SESSION_PREFIX, RING0_TEMPLATE_PREFIX } from "../lib/ring0-sandbox.ts";
import { prunePlan, pruneStaleSandboxes, summarize } from "../lib/sandboxes.ts";
import { parseCommand, report } from "../scripts/sandboxes.ts";
import { projectEnv } from "../scripts/vercel-env.ts";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const DAY = 86_400_000;

const sandbox = (id: string, name: string, fields: Partial<Ring0SandboxRecord> = {}): Ring0SandboxRecord => ({
  id,
  name,
  size: "micro",
  region: "us-east",
  state: "hibernated",
  nested_kvm: false,
  generation: 1,
  node_id: "node-1",
  ssh_command: `ring0 ssh ${id}`,
  preview_base_url: `https://on.ring0.run/s/${id}`,
  idle_hibernate_secs: 180,
  hard_ttl_secs: 259200,
  last_state_change_unix: Math.floor((NOW - 60_000) / 1000),
  created_at: new Date(NOW - 60_000).toISOString(),
  ...fields,
});

const session = (id: string, fields: Partial<Ring0SandboxRecord> = {}) =>
  sandbox(id, `${RING0_SESSION_PREFIX}${id}`, fields);

const templateBuilder = (id: string, fields: Partial<Ring0SandboxRecord> = {}) =>
  sandbox(id, `${RING0_TEMPLATE_PREFIX}${id}`, { state: "stopped", ...fields });

const templateSnap = (id: string, sandboxId: string, ageMs: number, deltaMib = 300): Ring0SnapshotRecord => ({
  snapshot_id: `ring0/vms/${id}@${RING0_TEMPLATE_PREFIX}${id}`,
  sandbox_id: sandboxId,
  label: `${RING0_TEMPLATE_PREFIX}${id}`,
  delta_mib: deltaMib,
  uploaded_to_r2: true,
  created_at: new Date(NOW - ageMs).toISOString(),
});

describe("prunePlan", () => {
  it("removes stopped, errored, and long-hibernated session sandboxes while keeping running and recent ones and ignoring non-kiln VMs", () => {
    const staleHib = session("stale", { last_state_change_unix: Math.floor((NOW - 4 * DAY) / 1000) });
    const stopped = session("stopped", { state: "stopped" });
    const errored = session("errored", { state: "error" });
    const recentHib = session("recent", { last_state_change_unix: Math.floor((NOW - 2 * DAY) / 1000) });
    const runningOld = session("running", {
      state: "running",
      last_state_change_unix: Math.floor((NOW - 10 * DAY) / 1000),
    });
    const ghaRunner = sandbox("gha-1", "ring0-145405-runner", {
      state: "stopped",
      last_state_change_unix: Math.floor((NOW - 20 * DAY) / 1000),
    });

    const bNew = templateBuilder("b-new");
    const bPrev = templateBuilder("b-prev");
    const bOld = templateBuilder("b-old");
    const sNew = templateSnap("s-new", bNew.id, 1 * DAY, 310);
    const sPrev = templateSnap("s-prev", bPrev.id, 2 * DAY, 305);
    const sOld = templateSnap("s-old", bOld.id, 5 * DAY, 300);
    const otherSnap: Ring0SnapshotRecord = {
      snapshot_id: "hib-123",
      sandbox_id: "other",
      label: "hibernate",
      delta_mib: 100,
      uploaded_to_r2: false,
      created_at: new Date(NOW - 10 * DAY).toISOString(),
    };

    const plan = prunePlan(
      [staleHib, stopped, errored, recentHib, runningOld, ghaRunner, bNew, bPrev, bOld],
      [sOld, sNew, sPrev, otherSnap],
      NOW,
    );

    expect(plan.removeSandboxes.map((s) => s.id)).toEqual(["stale", "stopped", "errored"]);
    expect(plan.keepSandboxes.map((s) => s.id)).toEqual(["recent", "running"]);
    expect(plan.keepSnapshots.map((s) => s.snapshot_id)).toEqual([sNew.snapshot_id, sPrev.snapshot_id]);
    expect(plan.removeSnapshots.map((s) => s.snapshot_id)).toEqual([sOld.snapshot_id]);
    expect(plan.removeTemplates.map((s) => s.id)).toEqual([bOld.id]);
  });
});

describe("pruneStaleSandboxes", () => {
  it("deletes stale session sandboxes and keeps going past failures", async () => {
    const staleA = session("a", { state: "stopped" });
    const staleB = session("b", { last_state_change_unix: Math.floor((NOW - 5 * DAY) / 1000) });
    const fresh = session("c");
    const other = sandbox("gha", "ring0-runner", { state: "stopped" });
    const deleted: string[] = [];

    const result = await pruneStaleSandboxes(
      {
        listSandboxes: async () => [staleA, staleB, fresh, other],
        destroySandbox: async (id) => {
          if (id === "a") throw new Error("503 from ring0");
          deleted.push(id);
        },
      },
      NOW,
    );

    expect(result.deleted).toEqual(["b"]);
    expect(result.failed).toEqual([
      { id: "a", name: `${RING0_SESSION_PREFIX}a`, error: "Error: 503 from ring0" },
    ]);
    expect(deleted).toEqual(["b"]);
  });
});

describe("summarize & pnpm sandboxes", () => {
  it("counts session sandboxes, templates, and non-kiln resources separately", () => {
    const held = summarize(
      [
        session("r", { state: "running" }),
        session("h", { state: "hibernated" }),
        session("s", { state: "stopped" }),
        templateBuilder("t1"),
        sandbox("gha-1", "ring0-runner", { state: "running" }),
      ],
      [
        templateSnap("t1", "t1", DAY, 308),
        {
          snapshot_id: "hib-1",
          sandbox_id: "gha-1",
          label: "hibernate",
          delta_mib: 50,
          uploaded_to_r2: false,
          created_at: new Date(NOW).toISOString(),
        },
      ],
    );

    expect(held).toEqual({
      session: { total: 3, running: 1, hibernated: 1, stopped: 1 },
      templates: { sandboxes: 1, snapshots: 1, deltaMib: 308 },
      otherSandboxes: 1,
      otherSnapshots: 1,
    });
  });

  it("takes prune or nothing", () => {
    expect(parseCommand([])).toEqual({ prune: false });
    expect(parseCommand(["prune"])).toEqual({ prune: true });
    expect(() => parseCommand(["delete"])).toThrow(/usage: pnpm sandboxes \[prune\]/);
    expect(() => parseCommand(["prune", "--all"])).toThrow();
  });

  it("reports session sandboxes, templates, balance, and prune impact", () => {
    const stale = session("stale", { last_state_change_unix: Math.floor((NOW - 4 * DAY) / 1000) });
    const recent = session("recent");
    const plan = prunePlan([stale, recent], [], NOW);
    const text = report(summarize([stale, recent], []), plan, {
      remaining_credits_usd: 496.5,
      current_burn_rate_usd_per_hr: 0.009,
      running_sandboxes: 1,
      hibernated_sandboxes: 1,
      stopped_sandboxes: 0,
    });
    expect(text).toContain("sandboxes: 2 for sessions (0 running, 2 hibernated, 0 stopped)");
    expect(text).toContain("ring0 balance: $496.50 remaining, $0.0090/hr active burn rate");
    expect(text).toContain("prune: deletes 1 session sandboxes");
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
