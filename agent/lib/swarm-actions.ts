/**
 * Interactive Slack buttons and modals for Kiln Swarms (lib/swarm-card.ts).
 *
 * Enforces human-only approval/expansion/cap-raising: every approval, pilot launch, expansion, and cap
 * increase flows exclusively through verified Slack interactivity payloads signed with SLACK_SIGNING_SECRET,
 * checked against the swarm's current `controlRevision` and `planHash`. Before approving or expanding,
 * runs a fast 1-token model probe so misconfigured upstream providers fail fast with an actionable modal
 * instead of booting microVMs that immediately fail.
 */

import type { Board } from "@vercel/board";
import type { Harness, MachineSize, Selection } from "../../lib/config.ts";
import type { ModelProbeResult } from "../../lib/inference.ts";
import { jobRef } from "../../lib/jobs.ts";
import type { Log } from "../../lib/machines.ts";
import type { CustomModelConfig } from "../../lib/models.ts";
import {
  customizeSwarmModal,
  decodeSwarmActionValue,
  loadingModal,
  raiseCapModal,
  SWARM_ACTION_PREFIX,
  SWARM_APPROVE_ACTION_ID,
  SWARM_CANCEL_ACTION_ID,
  SWARM_CUSTOMIZE_ACTION_ID,
  SWARM_CUSTOMIZE_CALLBACK_ID,
  SWARM_DECLINE_ACTION_ID,
  SWARM_DETAILS_ACTION_ID,
  SWARM_EXPAND_ACTION_ID,
  SWARM_PAUSE_ACTION_ID,
  SWARM_PILOT_ACTION_ID,
  SWARM_RAISE_CAP_ACTION_ID,
  SWARM_RAISE_CAP_CALLBACK_ID,
  SWARM_RESUME_ACTION_ID,
  swarmDetailsModal,
} from "../../lib/swarm-card.ts";
import {
  approveSwarm,
  cancelSwarm,
  customizeSwarm,
  listSwarmJobs,
  MAX_SWARM_CONCURRENT,
  MAX_SWARM_UNITS,
  pauseSwarm,
  raiseSwarmCaps,
  readSwarm,
  readSwarmLedger,
  readSwarmPlan,
  resumeSwarm,
  type SwarmDrive,
  type SwarmVerifyMode,
} from "../../lib/swarms.ts";
import { noticeModal, verifySlackSignature } from "./secret-prompt.ts";

export interface SwarmActionDeps {
  readonly signingSecret: string | undefined;
  readonly team: Board;
  readonly drive: () => Promise<SwarmDrive>;
  readonly openView: (triggerId: string, view: Record<string, unknown>) => Promise<unknown>;
  readonly updateView?: (viewId: string, view: Record<string, unknown>) => Promise<unknown>;
  readonly postMessage: (channel: string, thread: string | undefined, text: string) => Promise<unknown>;
  readonly postEphemeral: (
    channel: string,
    user: string,
    thread: string | undefined,
    text: string,
  ) => Promise<unknown>;
  readonly refreshCard: (id: string) => Promise<unknown>;
  readonly launchNow: () => Promise<unknown>;
  readonly probeModel?: (selection: Pick<Selection, "harness" | "model">) => Promise<ModelProbeResult>;
  readonly customModels?: Readonly<Record<string, CustomModelConfig>>;
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly log: Log;
  readonly nowSeconds?: () => number;
}

interface Payload {
  type?: string;
  trigger_id?: string;
  user?: { id?: string };
  channel?: { id?: string };
  container?: { channel_id?: string; thread_ts?: string };
  message?: { ts?: string; thread_ts?: string };
  actions?: { action_id?: string; value?: string }[];
  view?: {
    callback_id?: string;
    private_metadata?: string;
    state?: {
      values?: Record<
        string,
        Record<string, { value?: string | null; selected_option?: { value?: string } | null }>
      >;
    };
  };
}

const ack = () => new Response(null, { status: 200 });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const escapeMrkdwn = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function parseModelOption(
  value: string | undefined,
  fallbackEffort: Selection["effort"],
): Selection | undefined {
  if (!value) return undefined;
  const colon = value.indexOf(":");
  if (colon <= 0) return undefined;
  const harness = value.slice(0, colon) as Harness;
  const model = value.slice(colon + 1) || undefined;
  if (harness !== "claude" && harness !== "pi" && harness !== "opencode") return undefined;
  return { harness, model, effort: fallbackEffort };
}

function parsePositive(raw: string | null | undefined, min: number, max: number): number | undefined {
  if (!raw?.trim()) return undefined;
  const num = Number(raw.trim());
  if (!Number.isFinite(num) || num < min || num > max) return undefined;
  return num;
}

/** Handles all `kiln_swarm_*` Slack block actions and modal submissions. Undefined for other payloads. */
export async function handleSwarmAction(
  body: string,
  headers: Headers,
  deps: SwarmActionDeps,
): Promise<Response | undefined> {
  if (!deps.signingSecret) return undefined;
  const now = (deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  if (
    !verifySlackSignature(
      body,
      headers.get("x-slack-request-timestamp"),
      headers.get("x-slack-signature"),
      deps.signingSecret,
      now,
    )
  )
    return undefined;

  let payload: Payload;
  try {
    payload = JSON.parse(new URLSearchParams(body).get("payload") ?? "") as Payload;
  } catch {
    return undefined;
  }
  const user = payload.user?.id ?? "";

  if (payload.type === "view_submission") {
    if (payload.view?.callback_id === SWARM_CUSTOMIZE_CALLBACK_ID) {
      return submitCustomize(payload, user, deps);
    }
    if (payload.view?.callback_id === SWARM_RAISE_CAP_CALLBACK_ID) {
      return submitRaiseCap(payload, user, deps);
    }
    return undefined;
  }

  if (payload.type !== "block_actions") return undefined;
  const action = payload.actions?.find((a) => a.action_id?.startsWith(SWARM_ACTION_PREFIX));
  if (!action?.action_id) return undefined;

  const decoded = decodeSwarmActionValue(action.value);
  if (!decoded) return ack();
  const { id, revision, planHash } = decoded;
  const channel = payload.channel?.id ?? payload.container?.channel_id ?? "";
  const thread = payload.message?.thread_ts ?? payload.container?.thread_ts;
  const tell = (text: string) =>
    channel && user ? deps.postEphemeral(channel, user, thread, text) : Promise.resolve(undefined);

  const showNotice = async (title: string, message: string) => {
    if (payload.trigger_id) {
      try {
        await deps.openView(payload.trigger_id, noticeModal(title, message));
        return;
      } catch (error) {
        deps.log("swarm_card.modal_failed", { swarm: id, title, error: messageOf(error) });
      }
    }
    await tell(`*${title}*\n${message}`);
  };

  /**
   * Opens a placeholder modal immediately within Slack's 3-second interactivity deadline, returns
   * `200 OK`, and populates the real modal via `views.update` in `waitUntil`. Falls back to a
   * synchronous open only when `updateView` is not provided.
   */
  const openAsyncModal = async (
    triggerId: string,
    loadingTitle: string,
    loadingText: string,
    buildView: () => Promise<Record<string, unknown>>,
  ): Promise<Response> => {
    if (!deps.updateView) {
      let view: Record<string, unknown>;
      try {
        view = await buildView();
      } catch (error) {
        view = noticeModal(loadingTitle, escapeMrkdwn(messageOf(error)));
      }
      try {
        await deps.openView(triggerId, view);
      } catch (error) {
        deps.log("swarm_card.modal_open_failed", { swarm: id, title: loadingTitle, error: messageOf(error) });
        deps.waitUntil(tell(`*${loadingTitle}*\n${escapeMrkdwn(messageOf(error))}`));
      }
      return ack();
    }
    let viewId: string | undefined;
    try {
      const opened = (await deps.openView(triggerId, loadingModal(loadingTitle, loadingText))) as
        | { view?: { id?: string } }
        | undefined;
      viewId = opened?.view?.id;
    } catch (error) {
      deps.log("swarm_card.modal_open_failed", { swarm: id, title: loadingTitle, error: messageOf(error) });
      deps.waitUntil(tell(`Could not open ${loadingTitle}: ${escapeMrkdwn(messageOf(error))}`));
      return ack();
    }
    if (!viewId) {
      deps.log("swarm_card.modal_no_view_id", { swarm: id, title: loadingTitle });
      return ack();
    }
    const targetViewId = viewId;
    const updateView = deps.updateView;
    deps.waitUntil(
      (async () => {
        let view: Record<string, unknown>;
        try {
          view = await buildView();
        } catch (error) {
          view = noticeModal(loadingTitle, escapeMrkdwn(messageOf(error)));
        }
        try {
          await updateView(targetViewId, view);
        } catch (error) {
          deps.log("swarm_card.modal_update_failed", {
            swarm: id,
            title: loadingTitle,
            viewId: targetViewId,
            error: messageOf(error),
          });
          await tell(`*${loadingTitle}*\nCould not finish loading: ${escapeMrkdwn(messageOf(error))}`);
        }
      })(),
    );
    return ack();
  };

  const ref = jobRef(id);

  if (action.action_id === SWARM_CUSTOMIZE_ACTION_ID && payload.trigger_id) {
    return openAsyncModal(payload.trigger_id, `Customize #${ref}`, "Loading swarm settings…", async () => {
      const swarm = await readSwarm(deps.team, id);
      return swarm.phase === "completed" || swarm.phase === "canceled"
        ? noticeModal("Swarm already done", `#${swarm.ref} is already ${swarm.phase}.`)
        : customizeSwarmModal(swarm, deps.customModels);
    });
  }

  if (action.action_id === SWARM_RAISE_CAP_ACTION_ID && payload.trigger_id) {
    return openAsyncModal(payload.trigger_id, `Raise cap #${ref}`, "Loading swarm caps…", async () => {
      const swarm = await readSwarm(deps.team, id);
      return swarm.phase === "completed" || swarm.phase === "canceled"
        ? noticeModal("Swarm already done", `#${swarm.ref} is already ${swarm.phase}.`)
        : raiseCapModal(swarm);
    });
  }

  if (action.action_id === SWARM_DETAILS_ACTION_ID && payload.trigger_id) {
    return openAsyncModal(
      payload.trigger_id,
      `Swarm #${ref}`,
      "Loading live swarm status and units…",
      async () => {
        const [swarm, children, driveData] = await Promise.all([
          readSwarm(deps.team, id),
          listSwarmJobs(deps.team, id),
          deps
            .drive()
            .then((d) => Promise.all([readSwarmPlan(d, id), readSwarmLedger(d, id)]))
            .catch(() => [null, { version: 1 as const, entries: {} }] as const),
        ]);
        const [plan, ledger] = driveData;
        return swarmDetailsModal(swarm, plan, ledger, children);
      },
    );
  }

  if (
    action.action_id === SWARM_PILOT_ACTION_ID ||
    action.action_id === SWARM_APPROVE_ACTION_ID ||
    action.action_id === SWARM_EXPAND_ACTION_ID
  ) {
    const mode = action.action_id === SWARM_PILOT_ACTION_ID ? "pilot" : "full";
    const isExpand = action.action_id === SWARM_EXPAND_ACTION_ID;
    deps.waitUntil(
      (async () => {
        try {
          const current = await readSwarm(deps.team, id);
          if (revision !== undefined && current.controlRevision !== revision) {
            await showNotice(
              "Card updated",
              "This swarm changed since you opened this card. Review the updated card and click again.",
            );
            await deps.refreshCard(id);
            return;
          }
          if (deps.probeModel) {
            const [workerProbe, verifierProbe] = await Promise.all([
              deps.probeModel(current.worker),
              current.verify === "blind" && current.verifier
                ? deps.probeModel(current.verifier)
                : Promise.resolve({ ok: true } as const),
            ]);
            if (!workerProbe.ok) {
              const msg = `Worker model \`${escapeMrkdwn(current.worker.model ?? current.worker.harness)}\` failed its pre-flight check on your inference endpoint:\n\n\`${escapeMrkdwn(workerProbe.why)}\`\n\nNo machines were launched. Click *Customize* on the swarm card to pick a working model (such as \`gpt-6.2-sol\` or \`sonnet\`), or fix the upstream provider route and try again.`;
              await showNotice("Model check failed", msg);
              deps.log("swarm_card.probe_failed", {
                swarm: id,
                role: "worker",
                model: current.worker.model,
                why: workerProbe.why,
              });
              return;
            }
            if (!verifierProbe.ok && current.verifier) {
              const msg = `Blind verifier model \`${escapeMrkdwn(current.verifier.model ?? current.verifier.harness)}\` failed its pre-flight check:\n\n\`${escapeMrkdwn(verifierProbe.why)}\`\n\nNo machines were launched. Click *Customize* to pick another verifier model or switch verification mode.`;
              await showNotice("Verifier check failed", msg);
              deps.log("swarm_card.probe_failed", {
                swarm: id,
                role: "verifier",
                model: current.verifier.model,
                why: verifierProbe.why,
              });
              return;
            }
          }
          const { swarm, dispatched } = await approveSwarm(deps.team, await deps.drive(), id, mode, user, {
            ...(revision !== undefined ? { revision } : {}),
            ...(planHash ? { planHash } : {}),
          });
          deps.log("swarm_card.approved", { swarm: id, mode, user, dispatched: dispatched.length });
          const targetChannel = channel || swarm.origin?.channelId || "";
          const targetThread = thread ?? swarm.origin?.threadTs;
          const actionText =
            mode === "pilot"
              ? `started pilot for swarm *#${swarm.ref}* (${dispatched.length} of ${swarm.totalUnits} units)`
              : isExpand
                ? `expanded swarm *#${swarm.ref}* (+${dispatched.length} ${dispatched.length === 1 ? "unit" : "units"})`
                : `approved swarm *#${swarm.ref}* (${dispatched.length} ${dispatched.length === 1 ? "unit" : "units"})`;
          const maxLaunch = Math.min(swarm.caps.maxConcurrent, dispatched.length);
          const launchNote =
            maxLaunch > 0
              ? ` — launching up to ${maxLaunch} ${maxLaunch === 1 ? "worker" : "workers"} now…`
              : ".";
          await Promise.all([
            deps.refreshCard(id),
            targetChannel && user
              ? deps
                  .postMessage(targetChannel, targetThread, `<@${user}> ${actionText}${launchNote}`)
                  .catch((error: unknown) => {
                    deps.log("swarm_card.announce_failed", { swarm: id, error: messageOf(error) });
                  })
              : Promise.resolve(),
          ]);
          await deps.launchNow();
          await deps.refreshCard(id);
        } catch (error) {
          deps.log("swarm_card.approve_failed", { swarm: id, mode, error: messageOf(error) });
          await showNotice("Cannot approve swarm", escapeMrkdwn(messageOf(error)));
          await deps.refreshCard(id);
        }
      })(),
    );
    return ack();
  }

  if (action.action_id === SWARM_PAUSE_ACTION_ID) {
    deps.waitUntil(
      (async () => {
        try {
          await pauseSwarm(deps.team, id, user);
          deps.log("swarm_card.paused", { swarm: id, user });
        } catch (error) {
          await tell(`Could not pause swarm: ${messageOf(error)}`);
        }
        await deps.refreshCard(id);
      })(),
    );
    return ack();
  }

  if (action.action_id === SWARM_RESUME_ACTION_ID) {
    deps.waitUntil(
      (async () => {
        try {
          await resumeSwarm(deps.team, id, user);
          deps.log("swarm_card.resumed", { swarm: id, user });
          await deps.launchNow();
        } catch (error) {
          await tell(`Could not resume swarm: ${messageOf(error)}`);
        }
        await deps.refreshCard(id);
      })(),
    );
    return ack();
  }

  if (action.action_id === SWARM_DECLINE_ACTION_ID || action.action_id === SWARM_CANCEL_ACTION_ID) {
    const why = action.action_id === SWARM_DECLINE_ACTION_ID ? "declined in Slack" : "canceled in Slack";
    deps.waitUntil(
      (async () => {
        try {
          const { canceledJobs } = await cancelSwarm(deps.team, id, user, why);
          deps.log("swarm_card.canceled", { swarm: id, user, canceledJobs });
        } catch (error) {
          await tell(`Could not cancel swarm: ${messageOf(error)}`);
        }
        await deps.refreshCard(id);
      })(),
    );
    return ack();
  }

  return ack();
}

async function submitCustomize(payload: Payload, user: string, deps: SwarmActionDeps): Promise<Response> {
  const id = payload.view?.private_metadata ?? "";
  const values = payload.view?.state?.values ?? {};
  const errors: Record<string, string> = {};

  let current: Awaited<ReturnType<typeof readSwarm>>;
  try {
    current = await readSwarm(deps.team, id);
  } catch (error) {
    return Response.json({ response_action: "errors", errors: { budget_usd: messageOf(error) } });
  }

  const workerSel = parseModelOption(
    values.worker_model?.value?.selected_option?.value,
    current.worker.effort,
  );
  const verifyMode = values.verify_mode?.value?.selected_option?.value as SwarmVerifyMode | undefined;
  const verifierSel = parseModelOption(
    values.verifier_model?.value?.selected_option?.value,
    current.verifier?.effort ?? "high",
  );
  const machine = values.machine_size?.value?.selected_option?.value as MachineSize | undefined;
  const maxConcurrent = parsePositive(
    values.max_concurrent?.value?.value ?? values.max_concurrent?.value?.selected_option?.value,
    1,
    MAX_SWARM_CONCURRENT,
  );
  const usd = parsePositive(values.budget_usd?.value?.value, 0.5, 500);
  const unitUsd = parsePositive(values.unit_usd?.value?.value, 0.25, 100);
  const pilotCount = parsePositive(values.pilot_count?.value?.value, 1, Math.max(1, current.totalUnits));

  if (maxConcurrent === undefined)
    errors.max_concurrent = `Enter a whole number between 1 and ${MAX_SWARM_CONCURRENT}.`;
  if (usd === undefined) errors.budget_usd = "Enter a budget between $0.50 and $500.";
  if (unitUsd === undefined) errors.unit_usd = "Enter a per-unit cap between $0.25 and $100.";
  if (pilotCount === undefined)
    errors.pilot_count = `Enter a whole number between 1 and ${Math.max(1, current.totalUnits)}.`;
  if (Object.keys(errors).length > 0) return Response.json({ response_action: "errors", errors });

  try {
    await customizeSwarm(
      deps.team,
      await deps.drive(),
      id,
      {
        ...(workerSel ? { worker: workerSel } : {}),
        ...(verifyMode ? { verify: verifyMode } : {}),
        ...(verifierSel ? { verifier: verifierSel } : {}),
        ...(machine ? { machine } : {}),
        ...(pilotCount !== undefined ? { pilotCount: Math.round(pilotCount) } : {}),
        caps: {
          ...(usd !== undefined ? { usd } : {}),
          ...(unitUsd !== undefined ? { unitUsd } : {}),
          ...(maxConcurrent !== undefined ? { maxConcurrent: Math.round(maxConcurrent) } : {}),
        },
      },
      user,
      deps.customModels,
    );
    deps.log("swarm_card.customized", { swarm: id, user });
  } catch (error) {
    return Response.json({ response_action: "errors", errors: { budget_usd: messageOf(error) } });
  }

  deps.waitUntil(deps.refreshCard(id));
  return Response.json({ response_action: "clear" });
}

async function submitRaiseCap(payload: Payload, user: string, deps: SwarmActionDeps): Promise<Response> {
  const id = payload.view?.private_metadata ?? "";
  const values = payload.view?.state?.values ?? {};
  const errors: Record<string, string> = {};

  const usd = parsePositive(values.budget_usd?.value?.value, 0.5, 500);
  const unitUsd = parsePositive(values.unit_usd?.value?.value, 0.25, 100);
  const maxUnits = parsePositive(values.max_units?.value?.value, 1, MAX_SWARM_UNITS);
  const maxConcurrent = parsePositive(values.max_concurrent?.value?.value, 1, MAX_SWARM_CONCURRENT);
  const maxMemoryGiB = parsePositive(values.max_memory_gib?.value?.value, 4, MAX_SWARM_CONCURRENT * 8);

  if (usd === undefined) errors.budget_usd = "Enter a budget between $0.50 and $500.";
  if (unitUsd === undefined) errors.unit_usd = "Enter a per-unit cap between $0.25 and $100.";
  if (maxUnits === undefined) errors.max_units = `Enter a number between 1 and ${MAX_SWARM_UNITS}.`;
  if (maxConcurrent === undefined)
    errors.max_concurrent = `Enter a number between 1 and ${MAX_SWARM_CONCURRENT}.`;
  if (maxMemoryGiB === undefined)
    errors.max_memory_gib = `Enter memory between 4 and ${MAX_SWARM_CONCURRENT * 8} GiB.`;
  if (Object.keys(errors).length > 0) return Response.json({ response_action: "errors", errors });

  try {
    await raiseSwarmCaps(
      deps.team,
      id,
      {
        ...(usd !== undefined ? { usd } : {}),
        ...(unitUsd !== undefined ? { unitUsd } : {}),
        ...(maxUnits !== undefined ? { maxUnits: Math.round(maxUnits) } : {}),
        ...(maxConcurrent !== undefined ? { maxConcurrent: Math.round(maxConcurrent) } : {}),
        ...(maxMemoryGiB !== undefined ? { maxMemoryGiB: Math.round(maxMemoryGiB) } : {}),
      },
      user,
    );
    deps.log("swarm_card.caps_raised", { swarm: id, user, usd, maxUnits, maxConcurrent, maxMemoryGiB });
  } catch (error) {
    return Response.json({ response_action: "errors", errors: { budget_usd: messageOf(error) } });
  }

  deps.waitUntil(
    deps
      .refreshCard(id)
      .then(() => deps.launchNow())
      .then(() => deps.refreshCard(id)),
  );
  return Response.json({ response_action: "clear" });
}
