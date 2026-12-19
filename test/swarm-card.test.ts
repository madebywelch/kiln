import { createHmac } from "node:crypto";
import type { Board } from "@vercel/board";
import { beforeEach, describe, expect, it } from "vitest";
import { handleSwarmAction, type SwarmActionDeps } from "../agent/lib/swarm-actions.ts";
import { decodeJob } from "../lib/jobs.ts";
import { LAUNCHES_LABEL } from "../lib/machines.ts";
import {
  customizeSwarmModal,
  encodeSwarmActionValue,
  postSwarmCard,
  raiseCapModal,
  renderSwarmCard,
  SWARM_APPROVE_ACTION_ID,
  SWARM_CANCEL_ACTION_ID,
  SWARM_CARD_LABEL,
  SWARM_CARD_LIVE_LABEL,
  SWARM_CUSTOMIZE_ACTION_ID,
  SWARM_CUSTOMIZE_CALLBACK_ID,
  SWARM_DETAILS_ACTION_ID,
  SWARM_PAUSE_ACTION_ID,
  SWARM_PILOT_ACTION_ID,
  SWARM_RAISE_CAP_ACTION_ID,
  SWARM_RAISE_CAP_CALLBACK_ID,
  SWARM_RESUME_ACTION_ID,
  showSwarmCard,
  sweepSwarmCards,
} from "../lib/swarm-card.ts";
import {
  approveSwarm,
  buildSwarmDigest,
  createSwarmProposal,
  finishSwarm,
  listSwarmJobs,
  parkSwarm,
  readSwarm,
  recordSwarmJobSettled,
  type SwarmDrive,
  type SwarmUnitSpec,
} from "../lib/swarms.ts";
import { testBoard } from "./fixtures/board.ts";

class MemoryDrive implements SwarmDrive {
  readonly files = new Map<string, Uint8Array>();
  async read(path: string) {
    const bytes = this.files.get(path);
    return bytes ? { bytes } : null;
  }
  async write(path: string, body: Uint8Array) {
    this.files.set(path, new Uint8Array(body));
  }
}

const SECRET = "swarm-signing-secret";
const NOW = 1_800_000_000;
const THREAD = "1731712345.000100";

function signed(payload: unknown, secret = SECRET): { body: string; headers: Headers } {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${NOW}:${body}`).digest("hex")}`;
  return {
    body,
    headers: new Headers({ "x-slack-request-timestamp": String(NOW), "x-slack-signature": signature }),
  };
}

const click = (actionId: string, value: string) => ({
  type: "block_actions",
  trigger_id: "trigger-1",
  user: { id: "U999" },
  channel: { id: "C0123" },
  container: { channel_id: "C0123", thread_ts: THREAD },
  message: { ts: "1731712399.000200", thread_ts: THREAD },
  actions: [{ action_id: actionId, value }],
});

const units: SwarmUnitSpec[] = [
  { key: "u1", title: "Audit auth", kind: "investigate", brief: "Audit auth module." },
  { key: "u2", title: "Audit billing", kind: "investigate", brief: "Audit billing module." },
  { key: "u3", title: "Audit webhooks", kind: "investigate", brief: "Audit webhooks." },
  { key: "u4", title: "Audit storage", kind: "investigate", brief: "Audit storage." },
];

let team: Board;
let memDrive: MemoryDrive;
let calls: {
  views: Record<string, unknown>[];
  updatedViews: { viewId: string; view: Record<string, unknown> }[];
  posts: string[];
  ephemeral: string[];
  refreshed: string[];
  launched: number;
  pending: Promise<unknown>[];
};

beforeEach(() => {
  team = testBoard();
  memDrive = new MemoryDrive();
  calls = { views: [], updatedViews: [], posts: [], ephemeral: [], refreshed: [], launched: 0, pending: [] };
});

function actionDeps(extra?: Partial<SwarmActionDeps>): SwarmActionDeps {
  return {
    signingSecret: SECRET,
    team,
    drive: async () => memDrive,
    openView: async (_trigger, view) => {
      calls.views.push(view);
      return { ok: true, view: { id: `V_${calls.views.length}` } };
    },
    updateView: async (viewId, view) => {
      calls.updatedViews.push({ viewId, view });
      calls.views.push(view);
      return { ok: true };
    },
    postMessage: async (_ch, _th, text) => {
      calls.posts.push(text);
    },
    postEphemeral: async (_ch, _u, _th, text) => {
      calls.ephemeral.push(text);
    },
    refreshCard: async (id) => {
      calls.refreshed.push(id);
    },
    launchNow: async () => {
      calls.launched++;
    },
    waitUntil: (work) => {
      calls.pending.push(work);
    },
    log: () => {},
    nowSeconds: () => NOW,
    ...extra,
  };
}

describe("Swarm Block Kit card rendering and sweeps", () => {
  it("renders rich Block Kit cards without retired plan blocks and updates only when digest changes", async () => {
    const { swarm } = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "investigate",
      title: "Security audit across 4 subsystems",
      goal: "Audit all 4 independent surfaces and report verified issues.",
      units,
      origin: { channelId: "C0123", threadTs: THREAD },
    });

    const card = renderSwarmCard(swarm);
    expect(card.final).toBe(false);
    expect(card.blocks.some((b) => b.type === "plan")).toBe(false);
    expect(card.blocks.some((b) => b.type === "header")).toBe(true);
    expect(card.blocks.some((b) => b.type === "actions")).toBe(true);
    const actionsBlock = card.blocks.find((b) => b.type === "actions") as {
      elements: { action_id: string }[];
    };
    expect(actionsBlock.elements.map((e) => e.action_id)).toContain(SWARM_PILOT_ACTION_ID);
    expect(actionsBlock.elements.map((e) => e.action_id)).toContain(SWARM_APPROVE_ACTION_ID);
    expect(actionsBlock.elements.map((e) => e.action_id)).toContain(SWARM_CUSTOMIZE_ACTION_ID);

    const slackCalls: { op: string; body: Record<string, unknown> }[] = [];
    const cardDeps = {
      team,
      log: () => {},
      slack: async (op: string, body: Record<string, unknown>) => {
        slackCalls.push({ op, body });
        return { ok: true, ts: "1731712399.000500" };
      },
    };

    const posted = await postSwarmCard(cardDeps, swarm, "C0123", THREAD);
    expect(posted.ts).toBe("1731712399.000500");
    const root = (await team.thread(swarm.id, { limit: 1 })).message;
    expect(root.labels[SWARM_CARD_LABEL]).toBeDefined();
    expect(root.labels[SWARM_CARD_LIVE_LABEL]).toBe("1");

    /* Unchanged digest skips chat.update */
    expect(await showSwarmCard(cardDeps, root)).toBe("unchanged");
    expect(slackCalls.filter((c) => c.op === "chat.update")).toHaveLength(0);

    /* Parking updates card on next sweep */
    await parkSwarm(team, swarm.id, "budget cap reached");
    const swept = await sweepSwarmCards(cardDeps);
    expect(swept.updated).toEqual([swarm.id]);
    expect(slackCalls.filter((c) => c.op === "chat.update")).toHaveLength(1);
  });

  it("builds Customize and Raise cap modals with initial values", async () => {
    const { swarm } = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Migrate components",
      goal: "Update 4 components",
      units,
    });
    const customModal = customizeSwarmModal(swarm);
    expect(customModal.callback_id).toBe(SWARM_CUSTOMIZE_CALLBACK_ID);
    const capModal = raiseCapModal(swarm);
    expect(capModal.callback_id).toBe(SWARM_RAISE_CAP_CALLBACK_ID);
  });
});

describe("Swarm Slack interactivity handler", () => {
  it("blocks approval when pre-flight model probe fails and tells user to Customize", async () => {
    const { swarm } = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "investigate",
      title: "Probe test",
      goal: "Verify pre-flight model probe",
      units,
      origin: { channelId: "C0123", threadTs: THREAD },
    });
    const req = signed(click(SWARM_PILOT_ACTION_ID, encodeSwarmActionValue(swarm)));
    const resp = await handleSwarmAction(
      req.body,
      req.headers,
      actionDeps({
        probeModel: async () => ({ ok: false, status: 404, why: "HTTP 404: Not Found" }),
      }),
    );
    expect(resp?.status).toBe(200);
    await Promise.all(calls.pending);
    expect(calls.views).toHaveLength(1);
    const view = calls.views[0] as { title?: { text?: string } };
    expect(view.title?.text).toBe("Model check failed");
    expect((view.title?.text ?? "").length).toBeLessThanOrEqual(24);
    expect(JSON.stringify(calls.views[0])).toContain("Customize");
    /* Zero jobs dispatched and zero launches attempted */
    expect(await listSwarmJobs(team, swarm.id)).toHaveLength(0);
    expect(calls.launched).toBe(0);
  });

  it("supports Customize modal -> Run pilot -> Pause -> Resume -> Raise cap -> Details -> Cancel", async () => {
    const { swarm } = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "investigate",
      title: "Interactive test",
      goal: "Exercise full Slack controls",
      units,
      origin: { channelId: "C0123", threadTs: THREAD },
    });

    /* Bad signature ignored */
    const bad = signed(click(SWARM_CUSTOMIZE_ACTION_ID, encodeSwarmActionValue(swarm)), "wrong");
    expect(await handleSwarmAction(bad.body, bad.headers, actionDeps())).toBeUndefined();

    /* Open Customize modal: opens placeholder immediately, populates real modal in waitUntil */
    const openCust = signed(click(SWARM_CUSTOMIZE_ACTION_ID, encodeSwarmActionValue(swarm)));
    await handleSwarmAction(openCust.body, openCust.headers, actionDeps());
    expect(calls.views.at(-1)?.callback_id).toBeUndefined();
    expect(JSON.stringify(calls.views.at(-1))).toContain("Loading");
    await Promise.all(calls.pending.splice(0));
    expect(calls.updatedViews.at(-1)?.view.callback_id).toBe(SWARM_CUSTOMIZE_CALLBACK_ID);

    /* Submit Customize modal switching worker to gpt-6.2-sol and budget to $25 */
    const submitCust = signed({
      type: "view_submission",
      user: { id: "U999" },
      view: {
        callback_id: SWARM_CUSTOMIZE_CALLBACK_ID,
        private_metadata: swarm.id,
        state: {
          values: {
            worker_model: { value: { selected_option: { value: "pi:gpt-6.2-sol" } } },
            verify_mode: { value: { selected_option: { value: "blind" } } },
            verifier_model: { value: { selected_option: { value: "claude:sonnet" } } },
            machine_size: { value: { selected_option: { value: "small" } } },
            max_concurrent: { value: { value: "3" } },
            budget_usd: { value: { value: "25" } },
            unit_usd: { value: { value: "3" } },
            pilot_count: { value: { value: "2" } },
          },
        },
      },
    });
    const custResp = await handleSwarmAction(submitCust.body, submitCust.headers, actionDeps());
    expect(await custResp?.json()).toEqual({ response_action: "clear" });
    await Promise.all(calls.pending.splice(0));

    const customized = await readSwarm(team, swarm.id);
    expect(customized.worker.model).toBe("gpt-6.2-sol");
    expect(customized.caps.usd).toBe(25);
    expect(customized.caps.maxConcurrent).toBe(3);

    /* Stale click with old revision opens notice modal and does not approve */
    const stale = signed(click(SWARM_PILOT_ACTION_ID, encodeSwarmActionValue(swarm)));
    await handleSwarmAction(
      stale.body,
      stale.headers,
      actionDeps({ probeModel: async () => ({ ok: true }) }),
    );
    await Promise.all(calls.pending.splice(0));
    expect(JSON.stringify(calls.views.at(-1))).toContain("Card updated");
    expect((await readSwarm(team, swarm.id)).phase).toBe("proposed");

    /* Fresh click approves pilot, posts thread confirmation, refreshes card before & after launch */
    const pilotClick = signed(click(SWARM_PILOT_ACTION_ID, encodeSwarmActionValue(customized)));
    await handleSwarmAction(
      pilotClick.body,
      pilotClick.headers,
      actionDeps({ probeModel: async () => ({ ok: true }) }),
    );
    await Promise.all(calls.pending.splice(0));
    expect((await readSwarm(team, swarm.id)).phase).toBe("pilot");
    expect(await listSwarmJobs(team, swarm.id)).toHaveLength(2);
    expect(calls.launched).toBe(1);
    expect(calls.posts.at(-1)).toContain("started pilot for swarm");
    expect(calls.refreshed.filter((id) => id === swarm.id).length).toBeGreaterThanOrEqual(2);

    /* Pause & Resume */
    const afterPilot = await readSwarm(team, swarm.id);
    const pauseClick = signed(click(SWARM_PAUSE_ACTION_ID, encodeSwarmActionValue(afterPilot)));
    await handleSwarmAction(pauseClick.body, pauseClick.headers, actionDeps());
    await Promise.all(calls.pending.splice(0));
    expect((await readSwarm(team, swarm.id)).phase).toBe("paused");

    const afterPause = await readSwarm(team, swarm.id);
    const resumeClick = signed(click(SWARM_RESUME_ACTION_ID, encodeSwarmActionValue(afterPause)));
    await handleSwarmAction(resumeClick.body, resumeClick.headers, actionDeps());
    await Promise.all(calls.pending.splice(0));
    expect((await readSwarm(team, swarm.id)).phase).toBe("pilot");

    /* Park then Raise cap modal unparks and launches */
    await parkSwarm(team, swarm.id, "budget cap reached");
    const openCap = signed(
      click(SWARM_RAISE_CAP_ACTION_ID, encodeSwarmActionValue(await readSwarm(team, swarm.id))),
    );
    await handleSwarmAction(openCap.body, openCap.headers, actionDeps());
    await Promise.all(calls.pending.splice(0));
    expect(calls.updatedViews.at(-1)?.view.callback_id).toBe(SWARM_RAISE_CAP_CALLBACK_ID);

    const submitCap = signed({
      type: "view_submission",
      user: { id: "U999" },
      view: {
        callback_id: SWARM_RAISE_CAP_CALLBACK_ID,
        private_metadata: swarm.id,
        state: {
          values: {
            budget_usd: { value: { value: "40" } },
            unit_usd: { value: { value: "4" } },
            max_units: { value: { value: "12" } },
            max_concurrent: { value: { value: "3" } },
            max_memory_gib: { value: { value: "16" } },
          },
        },
      },
    });
    await handleSwarmAction(submitCap.body, submitCap.headers, actionDeps());
    await Promise.all(calls.pending.splice(0));
    const unparked = await readSwarm(team, swarm.id);
    expect(unparked.phase).toBe("pilot");
    expect(unparked.caps.usd).toBe(40);

    /* Open Details modal: returns 200 after placeholder openView, populates units via updateView */
    const detailsClick = signed(click(SWARM_DETAILS_ACTION_ID, encodeSwarmActionValue(unparked)));
    await handleSwarmAction(detailsClick.body, detailsClick.headers, actionDeps());
    expect(JSON.stringify(calls.views.at(-1))).toContain("Loading live swarm status");
    await Promise.all(calls.pending.splice(0));
    expect(JSON.stringify(calls.updatedViews.at(-1)?.view)).toContain("u1");

    /* Cancel */
    const cancelClick = signed(click(SWARM_CANCEL_ACTION_ID, encodeSwarmActionValue(unparked)));
    await handleSwarmAction(cancelClick.body, cancelClick.headers, actionDeps());
    await Promise.all(calls.pending.splice(0));
    expect((await readSwarm(team, swarm.id)).phase).toBe("canceled");
  });

  it("renders live starting, working, queued, and PR states directly on the swarm card", async () => {
    const { swarm } = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "change",
      title: "Live status card",
      goal: "Show per-unit progress while workers run",
      units,
      origin: { channelId: "C0123", threadTs: THREAD },
    });
    const slackCalls: { op: string; body: Record<string, unknown> }[] = [];
    const cardDeps = {
      team,
      log: () => {},
      slack: async (op: string, body: Record<string, unknown>) => {
        slackCalls.push({ op, body });
        return { ok: true, ts: "1731712399.000700" };
      },
    };
    await postSwarmCard(cardDeps, swarm, "C0123", THREAD);
    const { dispatched } = await approveSwarm(team, memDrive, swarm.id, "full", "U999");

    /* Unit 1 has a VM starting (launches=1), unit 2 is actively claimed (Working), units 3-4 are queued */
    const [job1, job2] = dispatched;
    if (!job1 || !job2) throw new Error("expected at least two dispatched jobs");
    await team.label(job1.id, { set: { [LAUNCHES_LABEL]: "1" } });
    const claim2 = await team.tasks.claim(job2.id, { lease: 300 });

    const root = (await team.thread(swarm.id, { limit: 1 })).message;
    expect(await showSwarmCard(cardDeps, root)).toBe("updated");
    const firstUpdate = String(slackCalls.at(-1)?.body.blocks ?? "");
    expect(firstUpdate).toContain("0/4 units* · 1 working · 1 starting · 2 queued");
    expect(firstUpdate).toContain("2 active VMs (8 GiB)");
    expect(firstUpdate).toContain("*Working*");
    expect(firstUpdate).toContain("*Starting VM…*");
    expect(firstUpdate).toContain("Queued");
    expect(firstUpdate).toContain("*u1*");
    expect(firstUpdate).toContain("*u2*");
    expect(firstUpdate).toContain("*u3*");
    /* Every unit sits on its own line (newlines preserved) with zero ugly backtick pills */
    const firstBlocks = JSON.parse(firstUpdate) as { type?: string; text?: { text?: string } }[];
    const unitsSection = firstBlocks.find((b) => b.type === "section" && b.text?.text?.includes("*u1*"));
    expect(unitsSection?.text?.text?.split("\n")).toHaveLength(4);
    expect(firstUpdate).not.toContain("`");

    /* Completing unit 2 with a PR updates the card with a compact clickable #42 PR link */
    await claim2.complete("Opened https://github.com/acme/web/pull/42");
    const rootAfter = (await team.thread(swarm.id, { limit: 1 })).message;
    expect(await showSwarmCard(cardDeps, rootAfter)).toBe("updated");
    const secondUpdate = String(slackCalls.at(-1)?.body.blocks ?? "");
    expect(secondUpdate).toContain("1/4 units* · 1 starting · 2 queued");
    expect(secondUpdate).toContain("<https://github.com/acme/web/pull/42|#42>");

    /* Settling unit 2 spawns a blind verifier u2:verify, which merges onto u2's row instead of inflating 1/4 to 1/5 */
    const settled = await recordSwarmJobSettled(team, memDrive, {
      job: (await team.thread(job2.id, { limit: 1 })).message,
      spec: decodeJob(job2),
      state: "completed",
      result: "Opened https://github.com/acme/web/pull/42",
      reason: null,
      epoch: 1,
    });
    const verifierJob = settled?.verifierJob;
    if (!verifierJob) throw new Error("expected blind verifier job");
    const vClaim = await team.tasks.claim(verifierJob.id, { lease: 300 });
    const rootVerifying = (await team.thread(swarm.id, { limit: 1 })).message;
    expect(await showSwarmCard(cardDeps, rootVerifying)).toBe("updated");
    const verifyingUpdate = String(slackCalls.at(-1)?.body.blocks ?? "");
    expect(verifyingUpdate).toContain("1/4 units* · 1 starting · 1 verifying · 2 queued");
    expect(verifyingUpdate).toContain("*u2* — <https://github.com/acme/web/pull/42|#42> · *Verifying…*");
    expect(verifyingUpdate).not.toContain("u2:verify");

    /* Once verifier settles with verdict=pass, u2 shows Verified pass right on its row */
    await vClaim.complete("Looks solid");
    await recordSwarmJobSettled(team, memDrive, {
      job: (await team.thread(verifierJob.id, { limit: 1 })).message,
      spec: decodeJob(verifierJob),
      state: "completed",
      result: "Looks solid",
      reason: null,
      epoch: 1,
      artifacts: [
        {
          name: "verdict.json",
          bytes: new TextEncoder().encode(JSON.stringify({ verdict: "pass", summary: "All checks pass" })),
        },
      ],
    });
    const rootVerified = (await team.thread(swarm.id, { limit: 1 })).message;
    expect(await showSwarmCard(cardDeps, rootVerified)).toBe("updated");
    const verifiedUpdate = String(slackCalls.at(-1)?.body.blocks ?? "");
    expect(verifiedUpdate).toContain("*u2* — <https://github.com/acme/web/pull/42|#42> · Verified pass");
    expect(verifiedUpdate).toContain("1 pass");

    /* Finishing the swarm persists completedSummary and renders it right on the completed card */
    const finished = await finishSwarm(
      team,
      swarm.id,
      "Merged #42 (-30% build time); closed competing draft.",
      "agent",
    );
    expect(finished.completedSummary).toBe("Merged #42 (-30% build time); closed competing draft.");
    const doneCard = renderSwarmCard(finished, await listSwarmJobs(team, swarm.id));
    expect(doneCard.final).toBe(true);
    expect(JSON.stringify(doneCard.blocks)).toContain("Merged #42 (-30% build time)");

    /* Completed digest explicitly tells the agent to reply immediately instead of staying silent */
    const digest = buildSwarmDigest(finished, "completed");
    expect(digest).toContain("ALWAYS reply to the user right away");
  });

  it("acks Approve immediately and falls back to ephemeral notice if trigger_id expires during a slow probe", async () => {
    const { swarm } = await createSwarmProposal(team, memDrive, {
      repo: "web",
      kind: "investigate",
      title: "Slow probe fallback",
      goal: "Never block Slack's 3-second webhook timeout on model probes",
      units,
      origin: { channelId: "C0123", threadTs: THREAD },
    });
    let resolveProbe!: (result: { ok: false; status: 502; why: string }) => void;
    const probePromise = new Promise<{ ok: false; status: 502; why: string }>((resolve) => {
      resolveProbe = resolve;
    });
    const req = signed(click(SWARM_APPROVE_ACTION_ID, encodeSwarmActionValue(swarm)));
    const resp = await handleSwarmAction(
      req.body,
      req.headers,
      actionDeps({
        probeModel: () => probePromise,
        openView: async () => {
          throw new Error("Slack views.open failed: expired_trigger_id");
        },
      }),
    );
    /* Returned 200 OK before the slow probe even settled */
    expect(resp?.status).toBe(200);
    resolveProbe({ ok: false, status: 502, why: "upstream timeout" });
    await Promise.all(calls.pending.splice(0));
    expect(calls.ephemeral.at(-1)).toContain("Model check failed");
    expect(calls.ephemeral.at(-1)).toContain("upstream timeout");
    expect(calls.launched).toBe(0);
  });
});
