import type { Board, MessageView } from "@vercel/board";
import { beforeEach, describe, expect, it } from "vitest";
import { postJob, sweepReports } from "../lib/board-jobs.ts";
import {
  decodeJob,
  FULL_BRIEF_FILE,
  type JobSpec,
  MAX_JOB_NEEDS,
  MAX_JOB_TEXT_CHARS,
  REPORT_LABEL,
  REPORT_PENDING,
  RESUME_LABEL,
  RESUMED_AT_LABEL,
  SWARM_NOTES_FILE,
} from "../lib/jobs.ts";
import {
  type LaunchConfig,
  launchConfig,
  launchMachine,
  type MachineDeps,
  reconcileMachines,
} from "../lib/machines.ts";
import { classifyRing0Error, createRing0Client, Ring0Error } from "../lib/ring0.ts";
import {
  approveSwarm,
  buildSwarmDigest,
  cancelSwarm,
  createSwarmProposal,
  customizeSwarm,
  dispatchSwarmWave,
  finishSwarm,
  listSwarmJobs,
  pauseSwarm,
  raiseSwarmCaps,
  readSwarm,
  readSwarmLedger,
  readSwarmPlan,
  recordSwarmJobSettled,
  resumeSwarm,
  type SwarmDrive,
  type SwarmHold,
  type SwarmUnitSpec,
} from "../lib/swarms.ts";
import { encodeUsageLabel, USAGE_REPLY_LABEL } from "../lib/usage.ts";
import { buildPrompt } from "../worker/job.ts";
import { DUPLICATE_BATCH_ATTACHMENT, REUSED_ATTACHMENT, testBoard } from "./fixtures/board.ts";
import { FakeRing0 } from "./fixtures/fake-ring0.ts";

class MemoryDrive implements SwarmDrive {
  readonly files = new Map<string, Uint8Array>();
  async read(path: string): Promise<{ readonly bytes: Uint8Array } | null> {
    const bytes = this.files.get(path);
    return bytes ? { bytes } : null;
  }
  async write(path: string, body: Uint8Array): Promise<void> {
    this.files.set(path, new Uint8Array(body));
  }
  text(path: string): string | undefined {
    const bytes = this.files.get(path);
    return bytes ? new TextDecoder().decode(bytes) : undefined;
  }
}

const env = {
  KILN_WORKER_CODE: "https://codeload.github.com/acme/kiln/tar.gz/abc123",
  WORKER_BOARD_URL: "http://10.200.1.10:4100/api/board",
  WORKER_BOARD_TOKEN: "board",
  WORKER_GH_TOKEN: "ghp_push",
  INFERENCE_BASE_URL: "https://llm.example.com",
  INFERENCE_API_KEY: "sk-endpoint",
  KILN_CONFIG: JSON.stringify({
    repos: { web: { github: "acme/web", description: "the website" } },
  }),
};
const config = launchConfig(env) as LaunchConfig;

const origin = {
  channelId: "C0123",
  threadTs: "1731712345.000100",
  asker: {
    authenticator: "slack-webhook",
    principalType: "user",
    principalId: "slack:T1:U1",
    issuer: "slack:T1",
    userId: "U1",
  },
} as const;

const units = (n: number): SwarmUnitSpec[] =>
  Array.from({ length: n }, (_, i) => ({
    key: `unit-${i + 1}`,
    title: `Migrate route ${i + 1}`,
    kind: "change" as const,
    brief: `Update handler ${i + 1} to the new API and add unit tests.`,
  }));

let team: Board;
let memDrive: MemoryDrive;
let fake: FakeRing0;
let now: number;
const logs: { event: string; fields?: Record<string, unknown> }[] = [];

beforeEach(() => {
  team = testBoard();
  memDrive = new MemoryDrive();
  fake = new FakeRing0();
  now = Date.parse("2026-12-18T12:00:00Z");
  fake.now = () => new Date(now).toISOString();
  logs.length = 0;
});

function machineDeps(customFetch?: typeof fetch, extra?: Partial<MachineDeps>): MachineDeps {
  const ring0 = createRing0Client({
    apiKey: "ring0_test",
    fetch: customFetch ?? fake.fetch,
    retryAttempts: 1,
    retryCapacity: false,
  });
  return {
    team,
    ring0,
    config,
    log: (event, fields) => logs.push({ event, ...(fields ? { fields } : {}) }),
    now: () => now,
    ...extra,
  };
}

describe("swarm lifecycle, caps, and blind verification", () => {
  it("creates proposals without dispatching jobs, then runs pilot -> review -> expand -> wave2", async () => {
    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Migrate 4 routes to v2 client",
      goal: "Update all 4 independent route handlers cleanly.",
      units: units(4),
      sharedNotes: "Run pnpm test before committing.",
      origin,
    });
    expect(proposed.swarm.phase).toBe("proposed");
    expect(proposed.swarm.pilotCount).toBe(2);
    expect(proposed.swarm.worker.model).toBe("deepseek/deepseek-v4.1-flash-1214");
    expect(proposed.swarm.verifier?.harness).toBe("claude");
    expect(await listSwarmJobs(team, proposed.swarm.id)).toHaveLength(0);
    expect((await readSwarmPlan(memDrive, proposed.swarm.id))?.units).toHaveLength(4);

    /* Reject stale revision on approve */
    await expect(
      approveSwarm(team, memDrive, proposed.swarm.id, "pilot", "U1", { revision: 99 }),
    ).rejects.toThrow(/out of date/);

    /* Human approves pilot: dispatches exactly 2 units */
    const pilot = await approveSwarm(team, memDrive, proposed.swarm.id, "pilot", "U1", {
      revision: proposed.swarm.controlRevision,
      planHash: proposed.swarm.planHash,
    });
    expect(pilot.swarm.phase).toBe("pilot");
    expect(pilot.dispatched).toHaveLength(2);
    expect(pilot.swarm.dispatchedUnits).toBe(2);

    /* Agent cannot dispatch_wave while in pilot (only in human-approved running phase) */
    await expect(
      dispatchSwarmWave(team, memDrive, proposed.swarm.id, [
        { key: "unit-5", title: "Extra", kind: "change", brief: "Extra unit" },
      ]),
    ).rejects.toThrow(/only dispatch on a human-approved running swarm/);

    /* Complete pilot unit 1 -> enqueues blind cross-model verifier */
    const worker = team.as("pi-1");
    const u1 = pilot.dispatched[0] as MessageView;
    const claim1 = await worker.tasks.claim(u1.id, { lease: 60 });
    await claim1.complete("Draft PR: https://github.com/acme/web/pull/101");
    const settled1 = await recordSwarmJobSettled(team, memDrive, {
      job: (await team.thread(u1.id, { limit: 1 })).message,
      spec: decodeJob(u1),
      state: "completed",
      result: "Draft PR: https://github.com/acme/web/pull/101",
      reason: null,
      epoch: 1,
      usage: {
        inputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 2_000,
        estimatedUsd: 0.05,
      },
      artifacts: [{ name: "handoff.md", bytes: new TextEncoder().encode("Changed route 1.") }],
      now,
    });
    expect(settled1?.verifierJob).toBeDefined();
    const verifierSpec = decodeJob(settled1?.verifierJob as MessageView);
    expect(verifierSpec.blind).toBe(true);
    expect(verifierSpec.role).toBe("verifier");
    expect(verifierSpec.harness).toBe("claude");
    expect(memDrive.text(`swarms/${proposed.swarm.ref}/units/unit-1/handoff.md`)).toBe("Changed route 1.");

    /* Complete verifier 1 with verdict.json */
    const v1 = settled1?.verifierJob as MessageView;
    const vClaim1 = await team.as("claude-1").tasks.claim(v1.id, { lease: 60 });
    await vClaim1.complete("Verified route 1.");
    await recordSwarmJobSettled(team, memDrive, {
      job: (await team.thread(v1.id, { limit: 1 })).message,
      spec: decodeJob(v1),
      state: "completed",
      result: "Verified route 1.",
      reason: null,
      epoch: 1,
      usage: {
        inputTokens: 5_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 1_000,
        estimatedUsd: 0.12,
      },
      artifacts: [
        {
          name: "verdict.json",
          bytes: new TextEncoder().encode(
            JSON.stringify({ verdict: "pass", summary: "Tests pass cleanly.", evidence: ["pnpm test"] }),
          ),
        },
      ],
      now: now + 60_000,
    });

    /* Complete pilot unit 2 + verifier 2 -> swarm transitions pilot -> review with pilot_ready digest */
    const u2 = pilot.dispatched[1] as MessageView;
    const claim2 = await worker.tasks.claim(u2.id, { lease: 60 });
    await claim2.complete("Draft PR: https://github.com/acme/web/pull/102");
    const settled2 = await recordSwarmJobSettled(team, memDrive, {
      job: (await team.thread(u2.id, { limit: 1 })).message,
      spec: decodeJob(u2),
      state: "completed",
      result: "Draft PR: https://github.com/acme/web/pull/102",
      reason: null,
      epoch: 1,
      usage: {
        inputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 2_000,
        estimatedUsd: 0.05,
      },
      now: now + 120_000,
    });
    const v2 = settled2?.verifierJob as MessageView;
    const vClaim2 = await team.as("claude-1").tasks.claim(v2.id, { lease: 60 });
    await vClaim2.complete("Verified route 2.");
    const settledV2 = await recordSwarmJobSettled(team, memDrive, {
      job: (await team.thread(v2.id, { limit: 1 })).message,
      spec: decodeJob(v2),
      state: "completed",
      result: "Verified route 2.",
      reason: null,
      epoch: 1,
      usage: {
        inputTokens: 5_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 1_000,
        estimatedUsd: 0.12,
      },
      artifacts: [
        {
          name: "verdict.json",
          bytes: new TextEncoder().encode(
            JSON.stringify({ verdict: "pass", summary: "Route 2 verified.", evidence: ["pnpm test"] }),
          ),
        },
      ],
      now: now + 180_000,
    });
    expect(settledV2?.swarm.phase).toBe("review");
    expect(settledV2?.digestReason).toBe("pilot_ready");
    expect(settledV2?.swarm.counts.verifiedPass).toBe(2);
    expect(settledV2?.swarm.spentUsd).toBeCloseTo(0.34, 4);

    /* Human expands pilot -> remaining 2 units dispatched, phase = running */
    const expanded = await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");
    expect(expanded.swarm.phase).toBe("running");
    expect(expanded.dispatched).toHaveLength(2);
    expect(expanded.swarm.dispatchedUnits).toBe(4);

    /* Agent dispatches wave 3 within approved caps, refuses unapproved models */
    await expect(
      dispatchSwarmWave(team, memDrive, proposed.swarm.id, [
        { key: "bad-model", title: "Try opus", kind: "change", brief: "Expensive", model: "opus" },
      ]),
    ).rejects.toThrow(/approved allowlist/);

    const wave3 = await dispatchSwarmWave(team, memDrive, proposed.swarm.id, [
      { key: "unit-5", title: "Migrate route 5", kind: "change", brief: "Update handler 5." },
    ]);
    expect(wave3.dispatched).toHaveLength(1);
    expect(wave3.swarm.dispatchedUnits).toBe(5);

    /* Pause -> resume -> finish */
    const paused = await pauseSwarm(team, proposed.swarm.id, "U1", "checking CI");
    expect(paused.phase).toBe("paused");
    const resumed = await resumeSwarm(team, proposed.swarm.id, "U1");
    expect(resumed.phase).toBe("running");
    const finished = await finishSwarm(team, proposed.swarm.id, "All 5 routes migrated.", "agent");
    expect(finished.phase).toBe("completed");
  });

  it("enforces per-swarm concurrency, spend reservations, ordinary job slot reservation, and auto-parks on cap", async () => {
    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Large refactor",
      goal: "Update 4 modules",
      units: units(4),
      verify: "off",
      caps: { maxConcurrent: 2, usd: 4, unitUsd: 2.5 },
      origin,
    });
    await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");

    /* Ordinary non-swarm job queued alongside swarm launches first */
    const ordinary = await postJob(team, {
      repo: "web",
      kind: "change",
      title: "Urgent hotfix",
      brief: "Fix checkout bug",
      harness: "claude",
      model: "opus",
      effort: "high",
      origin,
    });

    const firstPass = await reconcileMachines(machineDeps());
    expect(firstPass.launched[0]).toBe(ordinary.id);
    /* Spend reservation: unitUsd=2.5, cap=4 => only 1 swarm VM fits inside $4 reservation (2.5 <= 4, 5.0 > 4)! */
    expect(firstPass.launched).toHaveLength(2);

    /* Now raise cap to $20 with maxConcurrent=2 => second swarm unit launches cleanly */
    await raiseSwarmCaps(team, proposed.swarm.id, { usd: 20, maxConcurrent: 2 }, "U1");
    const secondPass = await reconcileMachines(machineDeps());
    expect(secondPass.launched).toHaveLength(1);
    /* Third swarm unit waits because swarm maxConcurrent=2 is reached */
    expect(secondPass.waiting.length).toBeGreaterThanOrEqual(2);

    /* Cancel swarm cancels all open child jobs */
    const canceled = await cancelSwarm(team, proposed.swarm.id, "U1", "done testing");
    expect(canceled.swarm.phase).toBe("canceled");
    expect(canceled.canceledJobs).toBe(4);
  });

  it("trips failure circuit breaker when >=4 units settle in a wave with >=50% failed", async () => {
    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "investigate",
      title: "Audit 5 services",
      goal: "Inspect 5 services",
      units: units(5).map((u) => ({ ...u, kind: "investigate" })),
      verify: "off",
      origin,
    });
    const approved = await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");
    const worker = team.as("pi-1");

    for (let i = 0; i < 4; i++) {
      const msg = approved.dispatched[i] as MessageView;
      const claim = await worker.tasks.claim(msg.id, { lease: 60 });
      const failed = i < 2;
      if (failed) await claim.fail("build failed");
      else await claim.complete("ok");
      const out = await recordSwarmJobSettled(team, memDrive, {
        job: (await team.thread(msg.id, { limit: 1 })).message,
        spec: decodeJob(msg),
        state: failed ? "failed" : "completed",
        result: failed ? null : "ok",
        reason: failed ? "build failed" : null,
        epoch: 1,
        now: now + i * 1000,
      });
      if (i === 3) {
        expect(out?.swarm.phase).toBe("parked");
        expect(out?.digestReason).toBe("parked");
        expect(out?.swarm.parkedReason).toMatch(/circuit breaker/i);
      }
    }
  });

  it("coalesces routine swarm settlements in sweepReports while delivering blocked questions immediately", async () => {
    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "investigate",
      title: "Two-unit audit",
      goal: "Audit two modules",
      units: units(2).map((u) => ({ ...u, kind: "investigate" })),
      verify: "off",
      origin,
    });
    const approved = await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");
    const worker = team.as("pi-1");
    const [u1, u2] = approved.dispatched as [MessageView, MessageView];

    /* Unit 1 completes (unit 2 still ready): no individual Slack turn yet */
    const c1 = await worker.tasks.claim(u1.id, { lease: 60 });
    await team.reply(u1.id, {
      text: "Done unit 1",
      labels: {
        [USAGE_REPLY_LABEL]: encodeUsageLabel({
          inputTokens: 4000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 500,
          estimatedUsd: 0.03,
        }),
      },
    });
    await team.label(u1.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await c1.complete("Unit 1 done");

    const delivered: { message: string; key: string }[] = [];
    const onSwarm = async ({
      message,
      job,
      spec,
      usage,
      artifacts,
      now: ts,
    }: Parameters<NonNullable<Parameters<typeof sweepReports>[4]>>[0]) => {
      const outcome = await recordSwarmJobSettled(team, memDrive, {
        job: message,
        spec,
        state: job.state,
        result: job.result,
        reason: job.reason,
        epoch: message.task?.epoch ?? 0,
        ...(usage ? { usage } : {}),
        artifacts,
        now: ts,
      });
      if (!outcome?.digestReason) return {};
      const ledger = await readSwarmLedger(memDrive, outcome.swarm.id);
      return {
        digest: {
          message: buildSwarmDigest(outcome.swarm, outcome.digestReason, ledger),
          key: `swarm:${outcome.swarm.id}:${outcome.digestReason}`,
        },
      };
    };

    /* Set lastDigestAt=now so periodic digest doesn't fire on first unit */
    await customizeSwarm(team, memDrive, proposed.swarm.id, {}, "U1");
    await sweepReports(
      team,
      async (_origin, message, key) => delivered.push({ message, key }),
      undefined,
      now,
      onSwarm,
    );
    expect((await readSwarm(team, proposed.swarm.id)).spentUsd).toBeCloseTo(0.03, 4);

    /* Unit 2 blocks with a question -> delivers immediately even inside a swarm */
    const c2 = await worker.tasks.claim(u2.id, { lease: 60 });
    await team.reply(u2.id, "**Question:** Which schema version should I target?");
    await team.label(u2.id, { set: { [REPORT_LABEL]: REPORT_PENDING } });
    await c2.block("Which schema version should I target?", { kind: "needs_input" });

    delivered.length = 0;
    await sweepReports(
      team,
      async (_origin, message, key) => delivered.push({ message, key }),
      undefined,
      now + 10_000,
      onSwarm,
    );
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.message).toContain("Which schema version should I target?");
  });

  it("blind verifier prompt excludes prerequisites and work-item history and requires verdict.json", () => {
    const blindSpec: JobSpec = {
      repo: "web",
      kind: "investigate",
      title: "Verify unit-1",
      brief: "Check PR #101 independently.",
      harness: "claude",
      model: "sonnet",
      effort: "high",
      origin,
      swarm: "msg_11223344_1",
      unit: "unit-1:verify",
      role: "verifier",
      blind: true,
    };
    const prompt = buildPrompt(
      blindSpec,
      { id: "msg_v1", github: "acme/web", branch: "kiln/verify", resumed: false },
      [],
    );
    expect(prompt).toContain("# Blind verification");
    expect(prompt).toContain(".kiln/artifacts/verdict.json");
    expect(prompt).not.toContain("# Prerequisites");
    expect(prompt).not.toContain("# Work item");
  });
});

describe("Ring0 resilience: capacity vs plan_limit, size fallback, and no failed-swarm hibernation", () => {
  it("classifies Ring0 429 capacity, plan_limit, and 400 template_build_failed ResourceExhausted distinctly", () => {
    expect(classifyRing0Error(429, "resource_exhausted", "no compute node currently has capacity")).toBe(
      "capacity",
    );
    expect(classifyRing0Error(429, "concurrency_limit_exceeded", "max concurrent sandboxes reached")).toBe(
      "plan_limit",
    );
    expect(
      classifyRing0Error(
        400,
        "template_build_failed",
        "status: ResourceExhausted, message: no compute node currently has capacity for 2 vCPU",
      ),
    ).toBe("capacity");
    expect(classifyRing0Error(404, "not_found", "template not found")).toBe("fatal");
    expect(classifyRing0Error(503, "unavailable", "try again")).toBe("transient");
  });

  it("falls back to launching small jobs when medium is refused for cluster capacity, and records swarm hold", async () => {
    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Mixed size swarm",
      goal: "One medium unit and one small unit",
      units: [
        { key: "u-med", title: "Heavy build unit", kind: "change", brief: "Needs medium", machine: "medium" },
        { key: "u-sm", title: "Light unit", kind: "change", brief: "Fits small", machine: "small" },
      ],
      verify: "off",
      caps: { maxConcurrent: 2, maxMemoryGiB: 16, usd: 20 },
      origin,
    });
    const approved = await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");
    const [medJob, smallJob] = approved.dispatched as [MessageView, MessageView];

    const holds: { swarmIds: readonly string[]; hold: SwarmHold }[] = [];
    const sizeAwareFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST" && url.endsWith("/sandboxes") && init?.body) {
        const parsed = JSON.parse(String(init.body)) as { size?: string };
        if (parsed.size === "default") {
          return Response.json(
            { error: "resource_exhausted", message: "no compute node currently has capacity for 4 vCPU" },
            { status: 429, headers: { "retry-after": "45" } },
          );
        }
      }
      return fake.fetch(input, init);
    };

    const res = await reconcileMachines(
      machineDeps(sizeAwareFetch, {
        onSwarmHold: async (swarmIds, hold) => {
          holds.push({ swarmIds, hold });
        },
      }),
    );
    /* Medium refused for capacity, yet the small unit behind it still launched! */
    expect(res.launched).toEqual([smallJob.id]);
    expect(res.waiting).toEqual([medJob.id]);
    expect(res.capacityRefused).toBe(true);
    expect(res.capacityRetryAfterSecs).toBe(45);
    expect(holds).toHaveLength(1);
    expect(holds[0]?.hold.kind).toBe("capacity");
  });

  it("does not misclassify 400 template_build_failed ResourceExhausted as a missing template", async () => {
    const job = await postJob(team, {
      repo: "web",
      kind: "change",
      title: "Test job",
      brief: "Test",
      harness: "claude",
      model: "opus",
      effort: "high",
      origin,
    });
    const capacity400Fetch: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "POST" && String(input).endsWith("/sandboxes")) {
        return Response.json(
          {
            error: "template_build_failed",
            message: "ResourceExhausted: no compute node currently has capacity",
          },
          { status: 400 },
        );
      }
      return fake.fetch(input, init);
    };
    await expect(launchMachine(machineDeps(capacity400Fetch), job.message)).rejects.toThrow(Ring0Error);
    /* Must NOT silently fall back to stock ubuntu image on capacity error */
    expect(fake.machines).toHaveLength(0);
  });

  it("deletes failed swarm machines instead of hibernating them, and writes resumed-at only after wake succeeds", async () => {
    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Delete on fail",
      goal: "Avoid hibernated storage exhaustion",
      units: units(1),
      verify: "off",
      origin,
    });
    const approved = await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");
    const swarmJob = approved.dispatched[0] as MessageView;
    const deps = machineDeps();
    await reconcileMachines(deps);
    expect(fake.machines).toHaveLength(1);

    /* Fail the swarm job with RESUME_LABEL present: reconcile deletes instead of hibernating */
    const claim = await team.as("pi-1").tasks.claim(swarmJob.id, { lease: 60 });
    await team.label(swarmJob.id, { set: { [RESUME_LABEL]: "sess-1" } });
    await claim.fail("unit failed");
    const afterFail = await reconcileMachines(deps);
    expect(afterFail.deleted).toHaveLength(1);
    expect(afterFail.hibernated).toHaveLength(0);

    /* Ordinary hibernated job whose wake fails with 429 must NOT write RESUMED_AT_LABEL */
    const ordinary = await postJob(team, {
      repo: "web",
      kind: "change",
      title: "Hibernated job",
      brief: "Test wake",
      harness: "claude",
      model: "opus",
      effort: "high",
      origin,
    });
    await reconcileMachines(deps);
    const oClaim = await team.as("claude-1").tasks.claim(ordinary.id, { lease: 60 });
    await team.label(ordinary.id, { set: { [RESUME_LABEL]: "sess-2" } });
    await oClaim.block("Waiting", { kind: "needs_input" });
    await reconcileMachines(deps);
    expect(fake.machines[0]?.state).toBe("hibernated");

    await team.tasks.unblock(ordinary.id);
    fake.refuseWake = { status: 429, error: "resource_exhausted" };
    await reconcileMachines(deps);
    const reloaded = (await team.thread(ordinary.id, { limit: 1 })).message;
    expect(reloaded.labels[RESUMED_AT_LABEL]).toBeUndefined();
  });

  it("never serializes SwarmView-only fields inside the kiln-swarm JSON fence after edits", async () => {
    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Compact metadata fence",
      goal: "A goal text that should never be duplicated inside the JSON metadata block.",
      units: units(2),
      origin,
    });
    await customizeSwarm(team, memDrive, proposed.swarm.id, { caps: { usd: 30 } }, "U1");
    await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");
    const root = (await team.thread(proposed.swarm.id, { limit: 1 })).message;
    const match = /```kiln-swarm\n([^\n]+)\n```$/.exec(root.text);
    expect(match?.[1]).toBeDefined();
    const rawMeta = JSON.parse(match?.[1] ?? "{}") as Record<string, unknown>;
    for (const forbidden of ["id", "ref", "state", "title", "goal", "createdAt", "revision"]) {
      expect(rawMeta[forbidden]).toBeUndefined();
    }
    expect(rawMeta.phase).toBe("running");
  });

  it("launches all units of a multi-unit swarm in parallel by default via probe-first bursts", async () => {
    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Full parallel 6-unit fan-out",
      goal: "Launch all 6 units in one pass with no artificial 2-VM throttle",
      units: units(6),
      verify: "off",
      origin,
    });
    expect(proposed.swarm.caps.maxConcurrent).toBeGreaterThanOrEqual(6);
    expect(proposed.swarm.caps.usd).toBeGreaterThanOrEqual(6 * proposed.swarm.caps.unitUsd);
    await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");

    let activeCreates = 0;
    let maxConcurrentCreates = 0;
    const trackingFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST" && url.endsWith("/sandboxes")) {
        activeCreates++;
        maxConcurrentCreates = Math.max(maxConcurrentCreates, activeCreates);
        await new Promise((resolve) => setTimeout(resolve, 15));
        try {
          return await fake.fetch(input, init);
        } finally {
          activeCreates--;
        }
      }
      return fake.fetch(input, init);
    };

    const res = await reconcileMachines(machineDeps(trackingFetch));
    expect(res.launched).toHaveLength(6);
    expect(res.waiting).toEqual([]);
    expect(fake.machines).toHaveLength(6);
    /* Unit 1 probed alone, then units 2-6 launched concurrently in parallel */
    expect(maxConcurrentCreates).toBe(5);
  });

  it("offloads shared notes per overflowing unit and full briefs when swarm unit text exceeds Board's 9k/10k limit", async () => {
    const sharedNotes = `Shared runtime conventions:\n${"Rule line for every unit.\n".repeat(220)}END_SHARED_NOTES`;
    expect(sharedNotes.length).toBeGreaterThan(5_000);
    const mediumBrief = `Unit spec:\n${"Detailed requirement for this unit.\n".repeat(150)}END_MEDIUM_UNIT`;
    expect(mediumBrief.length).toBeGreaterThan(5_000);
    expect(mediumBrief.length).toBeLessThan(8_000);
    const edgeBrief = `${"Boundary detail line.\n".repeat(406)}END_EDGE_UNIT`;
    expect(edgeBrief.length).toBeGreaterThan(8_900);
    expect(edgeBrief.length).toBeLessThan(9_000);
    const hugeBrief = `Huge flagship spec:\n${"Deep architectural requirement.\n".repeat(360)}END_HUGE_UNIT`;
    expect(hugeBrief.length).toBeGreaterThan(10_000);

    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Build flagship browser apps",
      goal: "Fan out detailed specs with rich shared guidance.",
      sharedNotes,
      units: [
        { key: "u-short", title: "Short unit", kind: "change", brief: "Short brief that fits inline." },
        { key: "u-med-1", title: "Medium unit 1", kind: "change", brief: mediumBrief },
        { key: "u-med-2", title: "Medium unit 2", kind: "change", brief: mediumBrief },
        { key: "u-edge", title: "Edge unit", kind: "change", brief: edgeBrief },
        { key: "u-huge", title: "Huge unit", kind: "change", brief: hugeBrief },
      ],
      verify: "off",
      origin,
    });

    const approved = await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");
    expect(approved.swarm.phase).toBe("running");
    expect(approved.dispatched).toHaveLength(5);

    const [shortJob, med1Job, med2Job, edgeJob, hugeJob] = approved.dispatched as [
      MessageView,
      MessageView,
      MessageView,
      MessageView,
      MessageView,
    ];
    for (const msg of approved.dispatched) {
      expect(msg.text.length).toBeLessThanOrEqual(MAX_JOB_TEXT_CHARS);
    }

    /* Short unit fits inline with sharedNotes and needs zero attachments */
    expect(shortJob.attachments).toHaveLength(0);
    expect(decodeJob(shortJob).brief).toContain("END_SHARED_NOTES");

    /* Medium units keep full unit brief inline and each carries its own SWARM_NOTES_FILE attachment */
    expect(med1Job.attachments.map((file) => file.name)).toEqual([SWARM_NOTES_FILE]);
    expect(med2Job.attachments.map((file) => file.name)).toEqual([SWARM_NOTES_FILE]);
    expect(med1Job.attachments[0]?.id).toBeTruthy();
    expect(med2Job.attachments[0]?.id).toBeTruthy();
    expect(med1Job.attachments[0]?.id).not.toBe(med2Job.attachments[0]?.id);
    expect(decodeJob(med1Job).brief).toContain("END_MEDIUM_UNIT");
    expect(decodeJob(med1Job).brief).toContain(SWARM_NOTES_FILE);
    for (const job of [med1Job, med2Job]) {
      const downloadedNotes = await (await team.download(job.attachments[0]?.id ?? "")).text();
      expect(downloadedNotes).toBe(sharedNotes.trim());
    }

    /* Edge unit (unitBody <= maxBrief, but unitBody + pointer + footer > maxBrief) clips and keeps both notices */
    expect(edgeJob.attachments.map((file) => file.name)).toEqual([FULL_BRIEF_FILE, SWARM_NOTES_FILE]);
    expect(decodeJob(edgeJob).brief).toContain(FULL_BRIEF_FILE);
    expect(decodeJob(edgeJob).brief).toContain(SWARM_NOTES_FILE);
    expect(decodeJob(edgeJob).brief).toContain(`Swarm #${proposed.swarm.ref}`);
    const downloadedEdgeBrief = await (await team.download(edgeJob.attachments[0]?.id ?? "")).text();
    expect(downloadedEdgeBrief).toContain("END_EDGE_UNIT");

    /* Huge unit attaches distinct FULL_BRIEF_FILE and SWARM_NOTES_FILE attachments */
    expect(hugeJob.attachments.map((file) => file.name)).toEqual([FULL_BRIEF_FILE, SWARM_NOTES_FILE]);
    const allAttachmentIds = approved.dispatched.flatMap((msg) => msg.attachments.map((file) => file.id));
    expect(new Set(allAttachmentIds).size).toBe(allAttachmentIds.length);
    expect(decodeJob(hugeJob).brief).toContain(FULL_BRIEF_FILE);
    const downloadedBrief = await (await team.download(hugeJob.attachments[0]?.id ?? "")).text();
    expect(downloadedBrief).toContain("END_HUGE_UNIT");
    expect(downloadedBrief).toContain(`Swarm #${proposed.swarm.ref}`);
    const downloadedHugeNotes = await (await team.download(hugeJob.attachments[1]?.id ?? "")).text();
    expect(downloadedHugeNotes).toBe(sharedNotes.trim());
  });

  it("enforces production Board's single-use attachment rule in testBoard()", async () => {
    const shared = await team.upload({
      data: new Uint8Array(new TextEncoder().encode("shared guidance")),
      name: SWARM_NOTES_FILE,
      type: "text/markdown",
    });
    await expect(
      team.tasks.createMany("jobs", [
        { text: "task one", attachments: [shared] },
        { text: "task two", attachments: [shared] },
      ]),
    ).rejects.toThrow(DUPLICATE_BATCH_ATTACHMENT);

    await team.tasks.create("jobs", { text: "single task", attachments: [shared] });
    await expect(team.tasks.create("jobs", { text: "second task", attachments: [shared] })).rejects.toThrow(
      REUSED_ATTACHMENT,
    );
  });

  it("rejects dependency cycles and excessive dependencies at proposal time", async () => {
    await expect(
      createSwarmProposal(team, memDrive, {
        repo: "web",
        kind: "change",
        title: "Cyclic swarm",
        goal: "Should fail before posting to Slack",
        units: [
          { key: "a", title: "Unit A", kind: "change", brief: "A", dependsOn: ["b"] },
          { key: "b", title: "Unit B", kind: "change", brief: "B", dependsOn: ["a"] },
        ],
        origin,
      }),
    ).rejects.toThrow(/cycle/);

    const manyUnits: SwarmUnitSpec[] = [
      ...Array.from({ length: MAX_JOB_NEEDS + 1 }, (_, i) => ({
        key: `dep-${i}`,
        title: `Dep ${i}`,
        kind: "change" as const,
        brief: `Dep ${i}`,
      })),
      {
        key: "fan-in",
        title: "Fan in",
        kind: "change",
        brief: "Waits on too many units",
        dependsOn: Array.from({ length: MAX_JOB_NEEDS + 1 }, (_, i) => `dep-${i}`),
      },
    ];
    await expect(
      createSwarmProposal(team, memDrive, {
        repo: "web",
        kind: "change",
        title: "Too many deps",
        goal: "Should fail before posting",
        units: manyUnits,
        origin,
      }),
    ).rejects.toThrow(/at most/);
  });

  it("recovers already-enqueued overflow wave tasks if a retry hits duplicate_id before swarm metadata commits", async () => {
    const sharedNotes = "Shared guidance line.\n".repeat(300);
    const mediumBrief = "Unit instruction line.\n".repeat(220);
    const proposed = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Crash-safe overflow wave",
      goal: "Verify idempotent recovery when edit fails after batch creation.",
      sharedNotes,
      units: [
        { key: "u1", title: "Unit 1", kind: "change", brief: mediumBrief },
        { key: "u2", title: "Unit 2", kind: "change", brief: mediumBrief },
      ],
      verify: "off",
      origin,
    });

    const failingEditBoard = new Proxy(team, {
      get(target, prop, receiver) {
        if (prop === "edit") {
          return async () => {
            throw new Error("transient edit failure");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await expect(approveSwarm(failingEditBoard, memDrive, proposed.swarm.id, "full", "U1")).rejects.toThrow(
      /transient edit failure/,
    );
    const afterCrashJobs = await listSwarmJobs(team, proposed.swarm.id);
    expect(afterCrashJobs).toHaveLength(2);

    /* Retrying uploads a new attachment ID, gets duplicate_id from Board, and recovers the existing jobs cleanly */
    const recovered = await approveSwarm(team, memDrive, proposed.swarm.id, "full", "U1");
    expect(recovered.swarm.phase).toBe("running");
    expect(recovered.dispatched).toHaveLength(2);
    expect(await listSwarmJobs(team, proposed.swarm.id)).toHaveLength(2);
    expect(Object.keys(recovered.swarm.unitJobs ?? {}).sort()).toEqual(["u1", "u2"]);
  });
});
