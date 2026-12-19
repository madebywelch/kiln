/**
 * Rich Slack Block Kit cards and interactive modals for Kiln Swarms.
 *
 * Uses native Slack Block Kit blocks (`header`, `section`, `fields`, `divider`, `context`, `actions`,
 * and modals — never the retired `plan` block) so proposals, live progress, Ring0 capacity holds,
 * spend caps, and blind verification results stay scannable in one message edited in place.
 */

import { createHash } from "node:crypto";
import type { Board, MessageView } from "@vercel/board";
import { describeMachine, MACHINE_SIZES, type MachineSize, machineSizes } from "./config.ts";
import { decodeCard, encodeCard, type SlackCall } from "./job-card.ts";
import { decodeJob, INFERENCE_KIND, jobRef, NEEDS_SECRET_KIND, type SwarmRole } from "./jobs.ts";
import { failedStartsOf, LAUNCHES_LABEL, type Log, MAX_FAILED_STARTS, TOKEN_HELD_LABEL } from "./machines.ts";
import { type CustomModelConfig, modelMenuOptions } from "./models.ts";
import { pullKey, pullRequestsIn } from "./pull-watch.ts";
import {
  listSwarmJobs,
  MAX_SWARM_CONCURRENT,
  MAX_SWARM_UNITS,
  SWARM_ROOT_LABEL,
  SWARM_VERIFY_MODES,
  SWARMS_CHANNEL,
  SwarmError,
  type SwarmLedger,
  type SwarmPhase,
  type SwarmPlan,
  type SwarmVerdictValue,
  type SwarmView,
  viewSwarm,
} from "./swarms.ts";

/** Where a swarm's Slack card lives and its last rendered digest: `<channel>/<thread>/<ts>/<digest>`. */
export const SWARM_CARD_LABEL = "card";
/** Present while a swarm's card can still change, so the per-minute sweep redraws it. */
export const SWARM_CARD_LIVE_LABEL = "card-live";
const LIVE = "1";

/** Button action IDs handled by `agent/lib/swarm-actions.ts`. */
export const SWARM_ACTION_PREFIX = "kiln_swarm_";
export const SWARM_PILOT_ACTION_ID = "kiln_swarm_pilot";
export const SWARM_APPROVE_ACTION_ID = "kiln_swarm_approve";
export const SWARM_EXPAND_ACTION_ID = "kiln_swarm_expand";
export const SWARM_CUSTOMIZE_ACTION_ID = "kiln_swarm_customize";
export const SWARM_DECLINE_ACTION_ID = "kiln_swarm_decline";
export const SWARM_PAUSE_ACTION_ID = "kiln_swarm_pause";
export const SWARM_RESUME_ACTION_ID = "kiln_swarm_resume";
export const SWARM_RAISE_CAP_ACTION_ID = "kiln_swarm_raise_cap";
export const SWARM_DETAILS_ACTION_ID = "kiln_swarm_details";
export const SWARM_CANCEL_ACTION_ID = "kiln_swarm_cancel";

/** Modal callback IDs handled by `agent/lib/swarm-actions.ts`. */
export const SWARM_CUSTOMIZE_CALLBACK_ID = "kiln_swarm_customize_modal";
export const SWARM_RAISE_CAP_CALLBACK_ID = "kiln_swarm_raise_cap_modal";

type Block = Record<string, unknown>;

const escapeMrkdwn = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const clip = (text: string, max: number) => {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** Encodes a swarm button's payload with control revision and plan hash for stale-click rejection. */
export function encodeSwarmActionValue(
  swarm: Pick<SwarmView, "id" | "controlRevision" | "planHash">,
): string {
  return `${swarm.id}:${swarm.controlRevision}:${swarm.planHash}`;
}

/** Decodes a button's payload back into `{ id, revision, planHash }`. */
export function decodeSwarmActionValue(
  value: string | undefined,
): { readonly id: string; readonly revision?: number; readonly planHash?: string } | undefined {
  if (!value) return undefined;
  const parts = value.split(":");
  if (parts.length === 1 && parts[0]) return { id: parts[0] };
  const [id, rev, planHash] = parts;
  if (!id) return undefined;
  const revision = rev && /^\d+$/.test(rev) ? Number(rev) : undefined;
  return { id, ...(revision !== undefined ? { revision } : {}), ...(planHash ? { planHash } : {}) };
}

const PHASE_HEADER: Readonly<Record<SwarmPhase, string>> = {
  proposed: "Swarm Proposal",
  pilot: "Swarm Pilot",
  review: "Swarm Pilot Ready",
  running: "Swarm Running",
  paused: "Swarm Paused",
  parked: "Swarm Parked",
  completed: "Swarm Completed",
  canceled: "Swarm Canceled",
};

const PHASE_BADGE: Readonly<Record<SwarmPhase, string>> = {
  proposed: "Proposal",
  pilot: "Pilot running",
  review: "Awaiting expand",
  running: "Running",
  paused: "Paused",
  parked: "Parked",
  completed: "Completed",
  canceled: "Canceled",
};

/** Draws a clean neutral progress bar (no backticks, so Slack never renders a pink code pill). */
function progressBar(done: number, total: number): string {
  const segments = Math.min(8, Math.max(4, total));
  const safeTotal = Math.max(1, total);
  const filled = Math.min(segments, Math.max(0, Math.round((done / safeTotal) * segments)));
  return `${"▰".repeat(filled)}${"▱".repeat(segments - filled)}`;
}

/** Shortens a model ID for compact card metadata (e.g. `deepseek/deepseek-v4.1-flash-1214` -> `deepseek-v4.1-flash-1214`). */
const shortModel = (model: string | undefined, fallback: string): string => {
  const raw = model ?? fallback;
  const slash = raw.indexOf("/");
  return slash > 0 && slash < raw.length - 1 ? raw.slice(slash + 1) : raw;
};

/** Formats a PR key like `owner/repo#1522` as a compact clickable `#1522` link. */
function formatPrLink(pr: string | undefined, prUrl: string | undefined): string | undefined {
  if (!pr) return undefined;
  const hash = pr.lastIndexOf("#");
  const label = hash >= 0 ? pr.slice(hash) : pr;
  return prUrl ? `<${prUrl}|${escapeMrkdwn(label)}>` : escapeMrkdwn(label);
}

/** Joins newline-separated lines up to `max` chars without collapsing newlines into spaces. */
function clipLines(lines: readonly string[], max: number): string {
  let out = "";
  for (const line of lines) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > max) {
      if (!out) return `${line.slice(0, Math.max(1, max - 1))}…`;
      break;
    }
    out = next;
  }
  return out;
}

const slackTime = (iso: string): string => {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return `<!date^${Math.floor(ms / 1000)}^{time}|${new Date(ms).toISOString().slice(11, 16)} UTC>`;
};

function confirmDialog(title: string, text: string, confirmText: string): Block {
  return {
    title: { type: "plain_text", text: clip(title, 100) },
    text: { type: "mrkdwn", text: clip(text, 300) },
    confirm: { type: "plain_text", text: clip(confirmText, 30) },
    deny: { type: "plain_text", text: "Keep going" },
    style: "danger",
  };
}

function button(
  actionId: string,
  text: string,
  value: string,
  options: { readonly style?: "primary" | "danger"; readonly confirm?: Block } = {},
): Block {
  return {
    type: "button",
    action_id: actionId,
    text: { type: "plain_text", text: clip(text, 75) },
    value,
    ...(options.style ? { style: options.style } : {}),
    ...(options.confirm ? { confirm: options.confirm } : {}),
  };
}

function swarmButtons(swarm: SwarmView): Block[] {
  const val = encodeSwarmActionValue(swarm);
  const elements: Block[] = [];
  if (swarm.phase === "proposed") {
    if (swarm.pilotCount < swarm.totalUnits) {
      elements.push(
        button(SWARM_PILOT_ACTION_ID, `Run pilot (${swarm.pilotCount})`, val, { style: "primary" }),
        button(SWARM_APPROVE_ACTION_ID, `Approve all (${swarm.totalUnits})`, val),
      );
    } else {
      elements.push(
        button(SWARM_APPROVE_ACTION_ID, `Approve (${swarm.totalUnits})`, val, { style: "primary" }),
      );
    }
    elements.push(
      button(SWARM_CUSTOMIZE_ACTION_ID, "Customize", val),
      button(SWARM_DECLINE_ACTION_ID, "Decline", val, {
        style: "danger",
        confirm: confirmDialog(
          "Decline swarm proposal?",
          `This closes proposal *#${swarm.ref}* without launching any worker machines.`,
          "Decline",
        ),
      }),
    );
  } else if (swarm.phase === "review") {
    const remaining = Math.max(0, swarm.totalUnits - swarm.dispatchedUnits);
    elements.push(
      button(
        SWARM_EXPAND_ACTION_ID,
        remaining > 0 ? `Expand (+${remaining} units)` : `Approve all (${swarm.totalUnits})`,
        val,
        { style: "primary" },
      ),
      button(SWARM_CUSTOMIZE_ACTION_ID, "Customize", val),
      button(SWARM_DETAILS_ACTION_ID, "Details", val),
      button(SWARM_CANCEL_ACTION_ID, "Cancel", val, {
        style: "danger",
        confirm: confirmDialog(
          "Cancel swarm?",
          `Stops *#${swarm.ref}* and cancels any open child jobs. Already opened PRs stay intact.`,
          "Cancel swarm",
        ),
      }),
    );
  } else if (swarm.phase === "pilot" || swarm.phase === "running") {
    elements.push(
      button(SWARM_PAUSE_ACTION_ID, "Pause", val),
      button(SWARM_RAISE_CAP_ACTION_ID, "Raise cap", val),
      button(SWARM_DETAILS_ACTION_ID, "Details", val),
      button(SWARM_CANCEL_ACTION_ID, "Cancel", val, {
        style: "danger",
        confirm: confirmDialog(
          "Cancel active swarm?",
          `Cancels *#${swarm.ref}* and all queued or running worker jobs. Already opened PRs stay intact.`,
          "Cancel swarm",
        ),
      }),
    );
  } else if (swarm.phase === "paused") {
    elements.push(
      button(SWARM_RESUME_ACTION_ID, "Resume", val, { style: "primary" }),
      button(SWARM_RAISE_CAP_ACTION_ID, "Raise cap", val),
      button(SWARM_DETAILS_ACTION_ID, "Details", val),
      button(SWARM_CANCEL_ACTION_ID, "Cancel", val, {
        style: "danger",
        confirm: confirmDialog(
          "Cancel paused swarm?",
          `Cancels *#${swarm.ref}* and all remaining child jobs.`,
          "Cancel swarm",
        ),
      }),
    );
  } else if (swarm.phase === "parked") {
    elements.push(
      button(SWARM_RAISE_CAP_ACTION_ID, "Raise cap & Resume", val, { style: "primary" }),
      button(SWARM_DETAILS_ACTION_ID, "Details", val),
      button(SWARM_CANCEL_ACTION_ID, "Cancel", val, {
        style: "danger",
        confirm: confirmDialog(
          "Cancel parked swarm?",
          `Cancels *#${swarm.ref}* and all remaining child jobs.`,
          "Cancel swarm",
        ),
      }),
    );
  } else {
    elements.push(button(SWARM_DETAILS_ACTION_ID, "Details", val));
  }
  return elements.length > 0 ? [{ type: "actions", elements }] : [];
}

export interface SwarmCard {
  readonly text: string;
  readonly blocks: Block[];
  readonly final: boolean;
  readonly digest: string;
}

export interface LiveSwarmUnitRow {
  readonly jobId: string;
  readonly ref: string;
  readonly unit: string;
  readonly role: SwarmRole;
  readonly state: string;
  readonly statusLabel: string;
  readonly sortRank: number;
  readonly machine: MachineSize;
  readonly activeVm: boolean;
  readonly pr?: string | undefined;
  readonly prUrl?: string | undefined;
  readonly verdict?: SwarmVerdictValue | undefined;
  readonly verdictSummary?: string | undefined;
  readonly usd?: number | undefined;
  readonly tokens?: string | undefined;
  readonly detail?: string | undefined;
}

export interface MergedSwarmUnit {
  readonly key: string;
  readonly worker?: LiveSwarmUnitRow | undefined;
  readonly verifier?: LiveSwarmUnitRow | undefined;
  readonly icon: string;
  readonly statusText: string;
  readonly sortRank: number;
  readonly pr?: string | undefined;
  readonly prUrl?: string | undefined;
  readonly verdict?: SwarmVerdictValue | undefined;
  readonly verdictSummary?: string | undefined;
  readonly usd?: number | undefined;
  readonly tokens?: string | undefined;
  readonly detail?: string | undefined;
}

interface LiveSwarmSummary {
  readonly totalUnits: number;
  readonly doneUnits: number;
  readonly working: number;
  readonly starting: number;
  readonly verifying: number;
  readonly verifyQueued: number;
  readonly queued: number;
  readonly blocked: number;
  readonly completed: number;
  readonly failed: number;
  readonly canceled: number;
  readonly activeVms: number;
  readonly activeGiB: number;
  readonly rows: readonly LiveSwarmUnitRow[];
  readonly merged: readonly MergedSwarmUnit[];
}

const shortTokens = (count: number): string =>
  count >= 1_000_000
    ? `${(count / 1_000_000).toFixed(1)}M`
    : count >= 1_000
      ? `${Math.round(count / 1_000)}k`
      : String(count);

const parentUnitKey = (unit: string, role: SwarmRole): string =>
  role === "verifier" && unit.endsWith(":verify") ? unit.slice(0, -":verify".length) : unit;

/** Derives live per-job statuses directly from Board child tasks and optional Drive ledger. */
export function liveSwarmUnitRows(
  swarm: SwarmView,
  children: readonly MessageView[],
  ledger?: SwarmLedger,
): LiveSwarmUnitRow[] {
  const recentByRef = new Map((swarm.recentUnits ?? []).map((item) => [item.jobRef, item]));
  const ledgerByJobId = new Map<string, SwarmLedger["entries"][string]>();
  if (ledger) {
    for (const entry of Object.values(ledger.entries)) {
      ledgerByJobId.set(entry.jobId, entry);
    }
  }
  return children.map((child) => {
    const ref = jobRef(child.id);
    let unit = ref;
    let role: SwarmRole = "worker";
    let machine: MachineSize = swarm.machine;
    try {
      const spec = decodeJob(child);
      unit = spec.unit ?? unit;
      role = spec.role ?? role;
      if (spec.machine) machine = spec.machine;
    } catch {}
    const state = child.task?.state ?? "unknown";
    const entry = ledgerByJobId.get(child.id);
    const recent = recentByRef.get(ref);
    const pulls = pullRequestsIn(child.task?.result ?? entry?.result ?? null);
    const firstPull = pulls[0];
    const pr = firstPull ? pullKey(firstPull) : (entry?.prs[0] ?? recent?.pr);
    const prUrl = firstPull
      ? `https://github.com/${firstPull.github}/pull/${firstPull.number}`
      : pr && /^([^#\s]+)#(\d+)$/.test(pr)
        ? `https://github.com/${pr.replace("#", "/pull/")}`
        : undefined;
    const parent = parentUnitKey(unit, role);
    const verdict =
      entry?.verdict?.verdict ??
      recent?.verdict ??
      (role === "verifier" ? swarm.unitVerdicts?.[parent] : undefined);
    const verdictSummary = entry?.verdict?.summary;
    const usd = entry?.estimatedUsd ?? recent?.usd;
    const tokens =
      entry && (entry.inputTokens > 0 || entry.outputTokens > 0)
        ? `${shortTokens(entry.inputTokens + entry.cacheReadTokens + entry.cacheWriteTokens)} in / ${shortTokens(entry.outputTokens)} out`
        : undefined;

    let statusLabel = state;
    let sortRank = 4;
    let activeVm = false;
    let detail: string | undefined;

    if (state === "claimed") {
      statusLabel = role === "verifier" ? "*Verifying…*" : "*Working*";
      sortRank = 1;
      activeVm = true;
    } else if (state === "ready") {
      if (child.labels[TOKEN_HELD_LABEL] !== undefined) {
        statusLabel = "Token held";
        sortRank = 2;
      } else if (Number(child.labels[LAUNCHES_LABEL] ?? 0) > 0) {
        const failed = failedStartsOf(child.labels);
        statusLabel =
          failed.count > 0 ? `*Starting VM…* (retry ${failed.count}/${MAX_FAILED_STARTS})` : "*Starting VM…*";
        detail = failed.error;
        sortRank = 2;
        activeVm = true;
      } else {
        statusLabel = "Queued";
        sortRank = 4;
      }
    } else if (state === "blocked") {
      const kind = child.task?.blocked?.kind;
      statusLabel =
        kind === INFERENCE_KIND
          ? "*Waiting for inference*"
          : kind === NEEDS_SECRET_KIND
            ? "*Needs secrets*"
            : "*Needs answer*";
      detail = child.task?.blocked?.reason || undefined;
      sortRank = 0;
    } else if (state === "waiting") {
      statusLabel = "Waiting on deps";
      sortRank = 5;
    } else if (state === "completed") {
      statusLabel = "Done";
      sortRank = 3;
    } else if (state === "failed") {
      statusLabel = "*Failed*";
      detail = child.task?.reason ?? entry?.reason ?? undefined;
      sortRank = 3;
    } else if (state === "canceled") {
      statusLabel = "Canceled";
      sortRank = 6;
    }

    return {
      jobId: child.id,
      ref,
      unit,
      role,
      state,
      statusLabel,
      sortRank,
      machine,
      activeVm,
      ...(pr ? { pr } : {}),
      ...(prUrl ? { prUrl } : {}),
      ...(verdict ? { verdict } : {}),
      ...(verdictSummary ? { verdictSummary } : {}),
      ...(usd !== undefined && usd > 0 ? { usd } : {}),
      ...(tokens ? { tokens } : {}),
      ...(detail ? { detail } : {}),
    };
  });
}

/** Merges each `:verify` blind verifier job onto its parent worker unit for a clean 1-line-per-unit view. */
export function mergeSwarmUnits(swarm: SwarmView, rows: readonly LiveSwarmUnitRow[]): MergedSwarmUnit[] {
  const groups = new Map<string, { worker?: LiveSwarmUnitRow; verifier?: LiveSwarmUnitRow }>();
  for (const row of rows) {
    const key = parentUnitKey(row.unit, row.role);
    const existing = groups.get(key) ?? {};
    if (row.role === "verifier") existing.verifier = row;
    else existing.worker = row;
    groups.set(key, existing);
  }
  const merged: MergedSwarmUnit[] = [];
  for (const [key, { worker, verifier }] of groups) {
    const pr = worker?.pr ?? verifier?.pr;
    const prUrl = worker?.prUrl ?? verifier?.prUrl;
    const verdict = verifier?.verdict ?? swarm.unitVerdicts?.[key] ?? worker?.verdict;
    const verdictSummary = verifier?.verdictSummary;
    const totalUsd = (worker?.usd ?? 0) + (verifier?.usd ?? 0);
    const tokens = worker?.tokens ?? verifier?.tokens;

    let icon = "⚪";
    let statusText = worker?.statusLabel ?? verifier?.statusLabel ?? "Queued";
    let sortRank = 5;
    let detail = worker?.detail ?? verifier?.detail;

    if (worker?.state === "blocked") {
      icon = "🟠";
      statusText = worker.statusLabel;
      sortRank = 0;
      detail = worker.detail;
    } else if (verifier?.state === "blocked") {
      icon = "🟠";
      statusText = "*Verifier needs input*";
      sortRank = 0;
      detail = verifier.detail;
    } else if (worker?.state === "claimed") {
      icon = "🔵";
      statusText = "*Working*";
      sortRank = 1;
    } else if (worker?.state === "ready" && worker.activeVm) {
      icon = "🔵";
      statusText = worker.statusLabel;
      sortRank = 2;
    } else if (worker?.state === "completed") {
      if (verifier?.state === "claimed") {
        icon = "🟣";
        statusText = "*Verifying…*";
        sortRank = 1;
      } else if (verifier?.state === "ready" && verifier.activeVm) {
        icon = "🟣";
        statusText = "*Starting verifier…*";
        sortRank = 2;
      } else if (verifier?.state === "ready" || verifier?.state === "waiting") {
        icon = "⏳";
        statusText = "Verify queued";
        sortRank = 3;
      } else if (verifier?.state === "failed") {
        icon = "⚠️";
        statusText = "Verifier failed";
        sortRank = 3;
        detail = verifier.detail;
      } else if (verdict === "pass") {
        icon = "✅";
        statusText = "Verified pass";
        sortRank = 4;
      } else if (verdict === "reject") {
        icon = "❌";
        statusText = "*Rejected*";
        sortRank = 3;
      } else if (verdict === "inconclusive") {
        icon = "⚠️";
        statusText = "Inconclusive";
        sortRank = 4;
      } else {
        icon = "✅";
        statusText = "Done";
        sortRank = 4;
      }
    } else if (worker?.state === "failed") {
      icon = "❌";
      statusText = "*Failed*";
      sortRank = 3;
    } else if (worker?.state === "canceled") {
      icon = "⚫";
      statusText = "Canceled";
      sortRank = 7;
    } else if (worker?.state === "waiting") {
      icon = "⚪";
      statusText = "Waiting on deps";
      sortRank = 6;
    } else if (!worker && verifier) {
      icon = verifier.activeVm ? "🟣" : verifier.state === "completed" ? "✅" : "⏳";
      statusText = verifier.statusLabel;
      sortRank = verifier.sortRank;
    } else {
      icon = "⚪";
      statusText = worker?.statusLabel ?? "Queued";
      sortRank = 5;
    }

    merged.push({
      key,
      ...(worker ? { worker } : {}),
      ...(verifier ? { verifier } : {}),
      icon,
      statusText,
      sortRank,
      ...(pr ? { pr } : {}),
      ...(prUrl ? { prUrl } : {}),
      ...(verdict ? { verdict } : {}),
      ...(verdictSummary ? { verdictSummary } : {}),
      ...(totalUsd > 0 ? { usd: totalUsd } : {}),
      ...(tokens ? { tokens } : {}),
      ...(detail ? { detail } : {}),
    });
  }
  return merged;
}

function summarizeLiveSwarm(
  swarm: SwarmView,
  children?: readonly MessageView[],
  ledger?: SwarmLedger,
): LiveSwarmSummary {
  if (!children) {
    const settled = swarm.counts.completed + swarm.counts.failed + swarm.counts.canceled;
    const total = Math.max(swarm.dispatchedUnits, swarm.totalUnits, settled, 1);
    return {
      totalUnits: total,
      doneUnits: Math.min(settled, total),
      working: swarm.counts.running,
      starting: 0,
      verifying: 0,
      verifyQueued: 0,
      queued: swarm.counts.queued,
      blocked: swarm.counts.blocked,
      completed: swarm.counts.completed,
      failed: swarm.counts.failed,
      canceled: swarm.counts.canceled,
      activeVms: swarm.counts.running,
      activeGiB: swarm.counts.running * machineSizes[swarm.machine].memoryGiB,
      rows: [],
      merged: [],
    };
  }
  const rows = liveSwarmUnitRows(swarm, children, ledger);
  const merged = mergeSwarmUnits(swarm, rows);
  let working = 0;
  let starting = 0;
  let verifying = 0;
  let verifyQueued = 0;
  let queued = 0;
  let blocked = 0;
  let completed = 0;
  let failed = 0;
  let canceled = 0;
  let activeVms = 0;
  let activeGiB = 0;
  for (const row of rows) {
    if (row.activeVm) {
      activeVms++;
      activeGiB += machineSizes[row.machine].memoryGiB;
    }
    if (row.role === "verifier") {
      if (row.activeVm) verifying++;
      else if (row.state === "ready" || row.state === "waiting") verifyQueued++;
      else if (row.state === "blocked") blocked++;
      continue;
    }
    if (row.state === "claimed") working++;
    else if (row.state === "ready" && row.activeVm) starting++;
    else if (row.state === "ready" || row.state === "waiting") queued++;
    else if (row.state === "blocked") blocked++;
    else if (row.state === "completed") completed++;
    else if (row.state === "failed") failed++;
    else if (row.state === "canceled") canceled++;
  }
  const workerRows = rows.filter((r) => r.role === "worker");
  const doneUnits = completed + failed + canceled;
  const totalUnits = Math.max(workerRows.length, swarm.dispatchedUnits, doneUnits, 1);
  return {
    totalUnits,
    doneUnits,
    working,
    starting,
    verifying,
    verifyQueued,
    queued,
    blocked,
    completed,
    failed,
    canceled,
    activeVms,
    activeGiB,
    rows,
    merged,
  };
}

function formatProgressParts(summary: LiveSwarmSummary): string {
  const bar = progressBar(summary.doneUnits, summary.totalUnits);
  const parts = [`${bar}  *${summary.doneUnits}/${summary.totalUnits} units*`];
  if (summary.working > 0) parts.push(`${summary.working} working`);
  if (summary.starting > 0) parts.push(`${summary.starting} starting`);
  if (summary.verifying > 0) parts.push(`${summary.verifying} verifying`);
  if (summary.blocked > 0) parts.push(`${summary.blocked} needs input`);
  if (summary.queued > 0) parts.push(`${summary.queued} queued`);
  if (summary.verifyQueued > 0) parts.push(`${summary.verifyQueued} verify queued`);
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  return parts.join(" · ");
}

function formatMergedUnitLine(unit: MergedSwarmUnit, verbose = false): string {
  const prPiece = formatPrLink(unit.pr, unit.prUrl);
  const refs = verbose
    ? [unit.worker?.ref ? `#${unit.worker.ref}` : "", unit.verifier?.ref ? `v:#${unit.verifier.ref}` : ""]
        .filter(Boolean)
        .join(" ")
    : "";
  const statusPieces = [
    ...(prPiece ? [prPiece] : []),
    unit.statusText,
    ...(verbose && unit.usd !== undefined ? [`$${unit.usd.toFixed(2)}`] : []),
    ...(verbose && unit.tokens ? [unit.tokens] : []),
  ];
  const head = `${unit.icon} *${escapeMrkdwn(unit.key)}*${refs ? ` (${refs})` : ""} — ${statusPieces.join(" · ")}`;
  if (unit.detail) {
    return `${head} · _${escapeMrkdwn(clip(unit.detail, verbose ? 160 : 75))}_`;
  }
  if (verbose && unit.verdictSummary) {
    return `${head}\n      _${escapeMrkdwn(clip(unit.verdictSummary, 200))}_`;
  }
  return head;
}

/** Splits lines into compact Slack `section` blocks (at most `perBlock` lines) so Slack doesn't fold them under "Show more". */
function lineSectionBlocks(lines: readonly string[], perBlock = 6): Block[] {
  const blocks: Block[] = [];
  for (let i = 0; i < lines.length; i += perBlock) {
    const chunk = clipLines(lines.slice(i, i + perBlock), 2_800);
    if (chunk) blocks.push({ type: "section", text: { type: "mrkdwn", text: chunk } });
  }
  return blocks;
}

/** Pure Block Kit renderer for a swarm card in any lifecycle phase. */
export function renderSwarmCard(swarm: SwarmView, children?: readonly MessageView[]): SwarmCard {
  const headerText =
    swarm.phase === "proposed" ? clip(`Swarm Proposal · ${swarm.title}`, 148) : clip(swarm.title, 148);
  const workerShort = shortModel(swarm.worker.model, swarm.worker.harness);
  const verifierShort =
    swarm.verify === "blind" && swarm.verifier
      ? shortModel(swarm.verifier.model, swarm.verifier.harness)
      : undefined;

  const blocks: Block[] = [{ type: "header", text: { type: "plain_text", text: headerText } }];

  const live = swarm.phase === "proposed" ? undefined : summarizeLiveSwarm(swarm, children);

  if (swarm.phase === "proposed") {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: escapeMrkdwn(clip(swarm.goal, 400)) },
    });
    const scaleText =
      swarm.caps.maxConcurrent >= swarm.totalUnits
        ? "All parallel"
        : `Max ${swarm.caps.maxConcurrent} parallel`;
    const metaLine1 = [
      `*${escapeMrkdwn(swarm.repo)}*`,
      swarm.kind,
      describeMachine(swarm.machine),
      `${swarm.totalUnits} units${swarm.pilotCount < swarm.totalUnits ? ` (pilot ${swarm.pilotCount})` : ""}`,
      scaleText,
    ].join("  ·  ");
    const metaLine2 = [
      `Worker: ${escapeMrkdwn(workerShort)} (${swarm.worker.effort})`,
      verifierShort ? `Verifier: ${escapeMrkdwn(verifierShort)} (blind)` : `Verify: ${swarm.verify}`,
      `$${swarm.caps.usd} cap ($${swarm.caps.unitUsd}/unit)`,
    ].join("  ·  ");
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `${metaLine1}\n${metaLine2}` }],
    });
    if (swarm.unitPreview?.length) {
      const shown = swarm.unitPreview
        .slice(0, 8)
        .map((unit) => `• *${escapeMrkdwn(unit.key)}* — ${escapeMrkdwn(clip(unit.title, 85))}`);
      if (swarm.totalUnits > shown.length) {
        shown.push(`_…and ${swarm.totalUnits - shown.length} more units_`);
      }
      blocks.push({ type: "divider" }, ...lineSectionBlocks(shown, 6));
    }
  } else if (live) {
    blocks.push(
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: escapeMrkdwn(clip(swarm.goal, 200)) }],
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: formatProgressParts(live) },
      },
    );
    const vmCapText =
      swarm.caps.maxConcurrent >= MAX_SWARM_CONCURRENT
        ? `${live.activeVms} active ${live.activeVms === 1 ? "VM" : "VMs"} (${live.activeGiB} GiB)`
        : `${live.activeVms}/${swarm.caps.maxConcurrent} VMs (${live.activeGiB}/${swarm.caps.maxMemoryGiB} GiB)`;
    const modelSummary = verifierShort
      ? `${escapeMrkdwn(workerShort)} → ${escapeMrkdwn(verifierShort)}`
      : escapeMrkdwn(workerShort);
    const verdictParts: string[] = [];
    if (swarm.counts.verifiedPass > 0) verdictParts.push(`${swarm.counts.verifiedPass} pass`);
    if (swarm.counts.verifiedReject > 0) verdictParts.push(`${swarm.counts.verifiedReject} reject`);
    if (swarm.counts.verifiedInconclusive > 0)
      verdictParts.push(`${swarm.counts.verifiedInconclusive} inconclusive`);
    const statsParts = [
      `$${swarm.spentUsd.toFixed(2)} / $${swarm.caps.usd.toFixed(2)}`,
      vmCapText,
      modelSummary,
      ...(verdictParts.length > 0 ? [verdictParts.join(", ")] : []),
    ];
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: statsParts.join("  ·  ") }],
    });
  }

  if (swarm.phase === "completed" && swarm.completedSummary) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `✅ *Summary:* ${escapeMrkdwn(clip(swarm.completedSummary, 600))}`,
      },
    });
  }

  if (swarm.phase === "parked" && swarm.parkedReason) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `⚠️ *Parked:* ${escapeMrkdwn(swarm.parkedReason)}. Click *Raise cap & Resume* to continue or *Cancel* to stop.`,
      },
    });
  }

  if (swarm.hold && (swarm.phase === "pilot" || swarm.phase === "running")) {
    const label = swarm.hold.kind === "plan_limit" ? "Ring0 quota hold" : "Ring0 capacity hold";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `⏳ *${label}:* ${escapeMrkdwn(swarm.hold.message)} Next check around ${slackTime(swarm.hold.until)}.`,
      },
    });
  }

  if (swarm.phase !== "proposed" && live && live.merged.length > 0) {
    const ordered = [...live.merged].sort((a, b) => a.sortRank - b.sortRank);
    const shown = ordered.slice(0, 10).map((unit) => formatMergedUnitLine(unit));
    if (ordered.length > shown.length) {
      shown.push(`_…and ${ordered.length - shown.length} more (click Details)_`);
    }
    blocks.push({ type: "divider" }, ...lineSectionBlocks(shown, 6));
  } else if (swarm.phase !== "proposed" && swarm.recentUnits?.length) {
    const lines = swarm.recentUnits.slice(0, 6).map((item) => {
      const prPiece = formatPrLink(
        item.pr,
        item.pr && /^([^#\s]+)#(\d+)$/.test(item.pr)
          ? `https://github.com/${item.pr.replace("#", "/pull/")}`
          : undefined,
      );
      const pieces = [
        `*${escapeMrkdwn(item.unit)}*`,
        item.state,
        ...(prPiece ? [prPiece] : []),
        ...(item.verdict ? [`verdict: *${item.verdict}*`] : []),
        ...(item.usd !== undefined && item.usd > 0 ? [`$${item.usd.toFixed(2)}`] : []),
      ];
      return `• ${pieces.join(" · ")}`;
    });
    blocks.push({ type: "divider" }, ...lineSectionBlocks(lines, 6));
  }

  const askerId = swarm.origin?.asker?.userId;
  const contextParts = [
    `*#${swarm.ref}*`,
    PHASE_BADGE[swarm.phase],
    escapeMrkdwn(swarm.repo),
    ...(swarm.secrets !== "none" ? [`${swarm.secrets} secrets`] : []),
    ...(askerId && askerId !== swarm.approvedBy ? [`Proposed for <@${askerId}>`] : []),
    ...(swarm.approvedBy ? [`Approved by <@${swarm.approvedBy}>`] : []),
  ];
  blocks.push(
    { type: "divider" },
    { type: "context", elements: [{ type: "mrkdwn", text: contextParts.join("  ·  ") }] },
    ...swarmButtons(swarm),
  );

  const text = `${PHASE_HEADER[swarm.phase]} #${swarm.ref}: ${swarm.title}`;
  const digest = createHash("sha256").update(JSON.stringify({ text, blocks })).digest("hex").slice(0, 12);
  return {
    text,
    blocks,
    final: swarm.phase === "completed" || swarm.phase === "canceled",
    digest,
  };
}

/** Modal for customizing worker model, verification mode/model, machine size, concurrency, and caps. */
export function customizeSwarmModal(
  swarm: SwarmView,
  customModels?: Readonly<Record<string, CustomModelConfig>>,
): Block {
  const workerChoices = modelMenuOptions("worker", swarm.worker.model, customModels);
  const verifierChoices = modelMenuOptions("verifier", swarm.verifier?.model, customModels);
  const toOption = (value: string, label: string) => ({
    text: { type: "plain_text", text: clip(label, 75) },
    value,
  });
  const workerOptions = workerChoices.map((item) => toOption(`${item.harness}:${item.id}`, item.label));
  const currentWorkerVal = `${swarm.worker.harness}:${swarm.worker.model ?? ""}`;
  const initialWorker = workerOptions.find((opt) => opt.value === currentWorkerVal) ?? workerOptions[0];

  const verifierOptions = verifierChoices.map((item) => toOption(`${item.harness}:${item.id}`, item.label));
  const currentVerifierVal = swarm.verifier ? `${swarm.verifier.harness}:${swarm.verifier.model ?? ""}` : "";
  const initialVerifier =
    verifierOptions.find((opt) => opt.value === currentVerifierVal) ?? verifierOptions[0];

  const verifyOptions = SWARM_VERIFY_MODES.map((mode) =>
    toOption(
      mode,
      mode === "blind"
        ? "Blind cross-model (independent verifier)"
        : mode === "self"
          ? "Self-check only"
          : "Off (no verification pass)",
    ),
  );
  const initialVerify = verifyOptions.find((opt) => opt.value === swarm.verify) ?? verifyOptions[0];

  const machineOptions = MACHINE_SIZES.map((size) => toOption(size, describeMachine(size)));
  const initialMachine = machineOptions.find((opt) => opt.value === swarm.machine) ?? machineOptions[0];

  return {
    type: "modal",
    callback_id: SWARM_CUSTOMIZE_CALLBACK_ID,
    private_metadata: swarm.id,
    title: { type: "plain_text", text: clip(`Customize #${swarm.ref}`, 24) },
    submit: { type: "plain_text", text: "Save settings" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "worker_model",
        label: { type: "plain_text", text: "Worker model" },
        element: {
          type: "static_select",
          action_id: "value",
          options: workerOptions,
          ...(initialWorker ? { initial_option: initialWorker } : {}),
        },
      },
      {
        type: "input",
        block_id: "verify_mode",
        label: { type: "plain_text", text: "Verification mode" },
        element: {
          type: "static_select",
          action_id: "value",
          options: verifyOptions,
          ...(initialVerify ? { initial_option: initialVerify } : {}),
        },
      },
      {
        type: "input",
        block_id: "verifier_model",
        optional: true,
        label: { type: "plain_text", text: "Blind verifier model" },
        element: {
          type: "static_select",
          action_id: "value",
          options: verifierOptions,
          ...(initialVerifier ? { initial_option: initialVerifier } : {}),
        },
      },
      {
        type: "input",
        block_id: "machine_size",
        label: { type: "plain_text", text: "Worker machine size" },
        element: {
          type: "static_select",
          action_id: "value",
          options: machineOptions,
          ...(initialMachine ? { initial_option: initialMachine } : {}),
        },
      },
      {
        type: "input",
        block_id: "max_concurrent",
        label: { type: "plain_text", text: `Max parallel VMs (1-${MAX_SWARM_CONCURRENT})` },
        element: {
          type: "plain_text_input",
          action_id: "value",
          initial_value: String(swarm.caps.maxConcurrent),
        },
      },
      {
        type: "input",
        block_id: "budget_usd",
        label: { type: "plain_text", text: "Total budget cap (USD)" },
        element: {
          type: "plain_text_input",
          action_id: "value",
          initial_value: String(swarm.caps.usd),
        },
      },
      {
        type: "input",
        block_id: "unit_usd",
        label: { type: "plain_text", text: "Per-unit cap (USD)" },
        element: {
          type: "plain_text_input",
          action_id: "value",
          initial_value: String(swarm.caps.unitUsd),
        },
      },
      {
        type: "input",
        block_id: "pilot_count",
        label: { type: "plain_text", text: `Pilot size (1-${Math.max(1, swarm.totalUnits)})` },
        element: {
          type: "plain_text_input",
          action_id: "value",
          initial_value: String(swarm.pilotCount),
        },
      },
    ],
  };
}

/** Modal for raising budget, unit, concurrency, or memory caps (and unparking a parked swarm). */
export function raiseCapModal(swarm: SwarmView): Block {
  const suggestedUsd = Math.max(swarm.caps.usd + 10, Math.ceil(swarm.spentUsd + 10));
  return {
    type: "modal",
    callback_id: SWARM_RAISE_CAP_CALLBACK_ID,
    private_metadata: swarm.id,
    title: { type: "plain_text", text: clip(`Raise cap #${swarm.ref}`, 24) },
    submit: { type: "plain_text", text: swarm.phase === "parked" ? "Save & Resume" : "Update caps" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `Current spend: *$${swarm.spentUsd.toFixed(2)}* / $${swarm.caps.usd.toFixed(2)} · Dispatched: ${swarm.dispatchedUnits}/${swarm.caps.maxUnits} units.${swarm.parkedReason ? `\n*Parked reason:* ${escapeMrkdwn(swarm.parkedReason)}` : ""}`,
        },
      },
      {
        type: "input",
        block_id: "budget_usd",
        label: { type: "plain_text", text: "Total budget cap (USD)" },
        element: {
          type: "plain_text_input",
          action_id: "value",
          initial_value: String(suggestedUsd),
        },
      },
      {
        type: "input",
        block_id: "unit_usd",
        label: { type: "plain_text", text: "Per-unit cap (USD)" },
        element: {
          type: "plain_text_input",
          action_id: "value",
          initial_value: String(swarm.caps.unitUsd),
        },
      },
      {
        type: "input",
        block_id: "max_units",
        label: { type: "plain_text", text: `Max units (up to ${MAX_SWARM_UNITS})` },
        element: {
          type: "plain_text_input",
          action_id: "value",
          initial_value: String(swarm.caps.maxUnits),
        },
      },
      {
        type: "input",
        block_id: "max_concurrent",
        label: { type: "plain_text", text: `Max parallel VMs (1-${MAX_SWARM_CONCURRENT})` },
        element: {
          type: "plain_text_input",
          action_id: "value",
          initial_value: String(swarm.caps.maxConcurrent),
        },
      },
      {
        type: "input",
        block_id: "max_memory_gib",
        label: { type: "plain_text", text: "Max concurrent memory (GiB)" },
        element: {
          type: "plain_text_input",
          action_id: "value",
          initial_value: String(swarm.caps.maxMemoryGiB),
        },
      },
    ],
  };
}

/** Lightweight placeholder modal opened immediately within Slack's 3-second deadline, then replaced via `views.update`. */
export function loadingModal(title: string, message = "Loading live swarm status…"): Block {
  return {
    type: "modal",
    title: { type: "plain_text", text: clip(title, 24) },
    close: { type: "plain_text", text: "Close" },
    blocks: [{ type: "section", text: { type: "mrkdwn", text: message } }],
  };
}

/** Read-only Slack modal listing every unit, its current state, PR, verdict, and USD ledger totals. */
export function swarmDetailsModal(
  swarm: SwarmView,
  plan: SwarmPlan | null,
  ledger: SwarmLedger,
  children: readonly MessageView[],
): Block {
  const live = summarizeLiveSwarm(swarm, children, ledger);
  const detailedUnits = [...live.merged].sort((a, b) => a.sortRank - b.sortRank);
  const workerShort = shortModel(swarm.worker.model, swarm.worker.harness);
  const verifierShort =
    swarm.verify === "blind" && swarm.verifier
      ? shortModel(swarm.verifier.model, swarm.verifier.harness)
      : undefined;
  const vmSummary =
    swarm.caps.maxConcurrent >= MAX_SWARM_CONCURRENT
      ? `${live.activeVms} active ${live.activeVms === 1 ? "VM" : "VMs"} (${live.activeGiB} GiB)`
      : `${live.activeVms}/${swarm.caps.maxConcurrent} VMs (${live.activeGiB}/${swarm.caps.maxMemoryGiB} GiB)`;

  const blocks: Block[] = [
    {
      type: "section",
      text: { type: "mrkdwn", text: formatProgressParts(live) },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: [
            PHASE_BADGE[swarm.phase],
            `$${swarm.spentUsd.toFixed(2)} / $${swarm.caps.usd.toFixed(2)}`,
            vmSummary,
            verifierShort
              ? `${escapeMrkdwn(workerShort)} → ${escapeMrkdwn(verifierShort)}`
              : escapeMrkdwn(workerShort),
          ].join("  ·  "),
        },
      ],
    },
    { type: "divider" },
  ];

  if (swarm.phase === "completed" && swarm.completedSummary) {
    blocks.push(
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `✅ *Summary*\n${escapeMrkdwn(clip(swarm.completedSummary, 1_500))}`,
        },
      },
      { type: "divider" },
    );
  }

  const rows: string[] = [];
  if (detailedUnits.length > 0) {
    for (const unit of detailedUnits.slice(0, 30)) {
      rows.push(formatMergedUnitLine(unit, true));
    }
  } else if (plan?.units.length) {
    for (const unit of plan.units.slice(0, 30)) {
      rows.push(`⚪ *${escapeMrkdwn(unit.key)}* — ${escapeMrkdwn(clip(unit.title, 80))} · Not dispatched`);
    }
  }

  /* Slack limits each section text to 3,000 characters; split cleanly into chunks. */
  const chunks: string[] = [];
  let current = "";
  for (const row of rows) {
    const next = current ? `${current}\n${row}` : row;
    if (next.length > 2_700) {
      chunks.push(current);
      current = row;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  if (chunks.length === 0) chunks.push("_No units dispatched yet._");
  for (const chunk of chunks.slice(0, 10)) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: chunk } });
  }

  return {
    type: "modal",
    title: { type: "plain_text", text: clip(`Swarm #${swarm.ref}`, 24) },
    close: { type: "plain_text", text: "Close" },
    blocks,
  };
}

export interface SwarmCardDeps {
  readonly team: Board;
  readonly slack: SlackCall;
  readonly log: Log;
}

const slackCode = (error: unknown) =>
  typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : undefined;

const GONE = new Set([
  "message_not_found",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "cant_update_message",
]);

const teamOf = (swarm: SwarmView) => swarm.origin?.asker?.issuer?.replace(/^slack:/, "") || undefined;

/** Posts a swarm's initial interactive Slack Block Kit card and records its location on the swarm task. */
export async function postSwarmCard(
  deps: SwarmCardDeps,
  swarm: SwarmView,
  channelId: string,
  threadTs?: string,
): Promise<{ readonly channelId: string; readonly threadTs: string; readonly ts: string }> {
  const card = renderSwarmCard(swarm);
  const posted = await deps.slack(
    "chat.postMessage",
    {
      channel: channelId,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      text: card.text,
      blocks: JSON.stringify(card.blocks),
    },
    teamOf(swarm),
  );
  const ts = String(posted.ts ?? "");
  const effectiveThread = threadTs || ts;
  if (ts) {
    await deps.team.label(swarm.id, {
      set: {
        [SWARM_CARD_LABEL]: encodeCard({ channelId, threadTs: effectiveThread, ts, digest: card.digest }),
        [SWARM_CARD_LIVE_LABEL]: LIVE,
      },
    });
  }
  return { channelId, threadTs: effectiveThread, ts };
}

export type SwarmCardOutcome = "updated" | "unchanged" | "settled" | "gone" | "none";

/** Redraws a swarm's Slack card when its rendered digest changed, stopping redraws once final. */
export async function showSwarmCard(deps: SwarmCardDeps, root: MessageView): Promise<SwarmCardOutcome> {
  let swarm: SwarmView;
  try {
    swarm = viewSwarm(root);
  } catch (error) {
    if (!(error instanceof SwarmError)) throw error;
    if (root.labels[SWARM_CARD_LIVE_LABEL] !== undefined) {
      await deps.team.label(root.id, { unset: [SWARM_CARD_LIVE_LABEL] });
    }
    deps.log("swarm_card.unreadable", { swarm: root.id, error: error.message });
    return "none";
  }
  const place = decodeCard(root.labels[SWARM_CARD_LABEL]);
  if (!place) return "none";
  const children =
    swarm.phase === "proposed"
      ? undefined
      : await listSwarmJobs(deps.team, root.id).catch((error) => {
          deps.log("swarm_card.jobs_failed", { swarm: root.id, error: String(error) });
          return undefined;
        });
  const card = renderSwarmCard(swarm, children);
  const live = root.labels[SWARM_CARD_LIVE_LABEL] !== undefined;
  if (card.digest === place.digest) {
    if (card.final && live) {
      await deps.team.label(root.id, { unset: [SWARM_CARD_LIVE_LABEL] });
      return "settled";
    }
    if (!card.final && !live) await deps.team.label(root.id, { set: { [SWARM_CARD_LIVE_LABEL]: LIVE } });
    return "unchanged";
  }
  try {
    await deps.slack(
      "chat.update",
      { channel: place.channelId, ts: place.ts, text: card.text, blocks: JSON.stringify(card.blocks) },
      teamOf(swarm),
    );
  } catch (error) {
    const code = slackCode(error);
    if (!code || !GONE.has(code)) throw error;
    await deps.team.label(root.id, { unset: [SWARM_CARD_LABEL, SWARM_CARD_LIVE_LABEL] });
    deps.log("swarm_card.gone", { swarm: root.id, channel: place.channelId, ts: place.ts, error: code });
    return "gone";
  }
  await deps.team.label(root.id, {
    set: {
      [SWARM_CARD_LABEL]: encodeCard({ ...place, digest: card.digest }),
      ...(card.final ? {} : { [SWARM_CARD_LIVE_LABEL]: LIVE }),
    },
    ...(card.final ? { unset: [SWARM_CARD_LIVE_LABEL] } : {}),
  });
  return "updated";
}

export interface SwarmCardSweep {
  readonly updated: string[];
  readonly settled: string[];
  readonly gone: string[];
  readonly failed: { readonly id: string; readonly error: string }[];
}

const CARD_PAGE = 100;

/** Redraws every live swarm card whose state changed since it was last drawn. */
export async function sweepSwarmCards(deps: SwarmCardDeps): Promise<SwarmCardSweep> {
  const result: SwarmCardSweep = { updated: [], settled: [], gone: [], failed: [] };
  for (let after: string | undefined; ; ) {
    const page = await deps.team.tasks.list({
      channel: SWARMS_CHANNEL,
      state: "all",
      label: { ...SWARM_ROOT_LABEL, [SWARM_CARD_LIVE_LABEL]: LIVE },
      limit: CARD_PAGE,
      ...(after ? { after } : {}),
    });
    for (const { message } of page.tasks) {
      try {
        const outcome = await showSwarmCard(deps, message);
        if (outcome === "updated") result.updated.push(message.id);
        else if (outcome === "settled") result.settled.push(message.id);
        else if (outcome === "gone") result.gone.push(message.id);
      } catch (error) {
        result.failed.push({ id: message.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (page.tasks.length < CARD_PAGE || !page.cursor || page.cursor === after) break;
    after = page.cursor;
  }
  return result;
}
