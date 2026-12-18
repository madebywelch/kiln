/**
 * The agent's handle on ring0: launching job machines and writing repo secrets.
 * Reads RING0_API_KEY, KILN_WORKER_CODE, the WORKER_* settings, and the inference
 * endpoint (INFERENCE_*) from the Vercel project's environment.
 */

import { BOARD_TOKEN_FIX, keptMachineDays } from "../../lib/config.ts";
import { readJobRules } from "../../lib/job-rules.ts";
import type { Asker } from "../../lib/jobs.ts";
import {
  type InferenceNotices,
  type Log,
  launchConfig,
  type MachineDeps,
  reconcileMachines,
  type TokenNotices,
  workerTokenCheck,
} from "../../lib/machines.ts";
import { createRing0Client, type Ring0Client, type Ring0ClientOptions } from "../../lib/ring0.ts";
import { readSecretLabels } from "../../lib/secret-labels.ts";
import { clearSwarmHold, recordSwarmHold } from "../../lib/swarms.ts";
import { team } from "./board.ts";
import { drive, secretLabelStore, trajectoryUploads } from "./drive.ts";
import { slackApi } from "./slack.ts";
import { refreshSwarmCard } from "./swarm-cards.ts";

export const log: Log = (event, fields = {}) => console.info(JSON.stringify({ event, ...fields }));

/** ring0, for job machines and repo secrets, or why it isn't configured. */
export function ring0Client(options: Pick<Ring0ClientOptions, "retryCapacity"> = {}): Ring0Client | string {
  const apiKey = process.env.RING0_API_KEY?.trim();
  if (!apiKey) return "set RING0_API_KEY on the agent's Vercel project";
  return createRing0Client({
    apiKey,
    apiUrl: process.env.RING0_API_URL,
    ...(options.retryCapacity !== undefined ? { retryCapacity: options.retryCapacity } : {}),
  });
}

/** A time Slack shows in each reader's own time zone. */
const slackTime = (ms: number) =>
  `<!date^${Math.floor(ms / 1000)}^{time}|${new Date(ms).toISOString().slice(11, 16)} UTC>`;

/** DMs the asker straight through Slack's API, returning `channel:ts:team` for later edits. */
async function dm(asker: Asker, text: string): Promise<string> {
  const teamId = asker.issuer?.replace(/^slack:/, "");
  const open = await slackApi("conversations.open", { users: asker.userId }, teamId);
  const channel = String((open.channel as { id?: string } | undefined)?.id ?? "");
  const posted = await slackApi("chat.postMessage", { channel, text }, teamId);
  return `${channel}:${String(posted.ts)}${teamId ? `:${teamId}` : ""}`;
}

async function editDm(notice: string, text: string): Promise<void> {
  const [channel, ts, teamId] = notice.split(":");
  await slackApi("chat.update", { channel, ts, text }, teamId);
}

/**
 * The outage notice, posted straight to the asker's DM through Slack's API: the agent's own turns run on
 * the same endpoint, so while it is rate limited, a turn could say nothing.
 */
export const slackNotices: InferenceNotices = {
  paused: (asker, until) =>
    dm(
      asker,
      `Inference is rate limited, so jobs are paused until about ${slackTime(until)}. They continue where they stopped once it's back, and queued jobs wait until then. Nothing is lost, and there is nothing to do.`,
    ),
  back: (notice, since) =>
    editDm(
      notice,
      `Inference was rate limited from ${slackTime(since)} to ${slackTime(Date.now())}. It's back: paused jobs are continuing where they stopped, and queued jobs are starting.`,
    ),
  gaveUp: (notice, jobs) =>
    editDm(
      notice,
      `Inference stayed rate limited for a day, so ${jobs.join(", ")} failed. Their work is kept for ${keptMachineDays} days: retrying one continues it where it stopped.`,
    ),
};

/** The held-queue notice, in the asker's DM, edited once the workers' token works again. */
export const slackTokenNotices: TokenNotices = {
  held: (asker) =>
    dm(
      asker,
      `Jobs are on hold: the board refuses the token kiln's workers use, so no job can start. Whoever runs kiln can fix it: ${BOARD_TOKEN_FIX}. Queued jobs start on their own once it works.`,
    ),
  back: (notice) => editDm(notice, "kiln's workers can reach the board again: queued jobs are starting."),
};

export function machineDeps(): MachineDeps | string {
  /*
   * Job scheduling runs every minute: disable in-request retries on 429 capacity refusals so a
   * limited-inventory cluster defers cleanly to the next minute instead of burning function time.
   */
  const ring0 = ring0Client({ retryCapacity: false });
  if (typeof ring0 === "string") return ring0;
  const config = launchConfig(process.env);
  const trajectoryUrl = trajectoryUploads();
  return {
    team,
    ring0,
    config,
    log,
    notices: slackNotices,
    ...(typeof config === "string"
      ? {}
      : { workerToken: workerTokenCheck(config.settings), tokenNotices: slackTokenNotices }),
    probeModel: "claude-fable-5-2",
    secretLabels: () => readSecretLabels(secretLabelStore()),
    jobRules: async (project) => readJobRules(await drive(), project),
    ...(trajectoryUrl ? { trajectoryUrl } : {}),
    onSwarmHold: async (swarmIds, hold) => {
      await recordSwarmHold(team, swarmIds, hold);
      await Promise.all(swarmIds.map((id) => refreshSwarmCard(id)));
    },
    onSwarmClearHold: async (swarmIds) => {
      await clearSwarmHold(team, swarmIds);
      await Promise.all(swarmIds.map((id) => refreshSwarmCard(id)));
    },
    onSwarmParked: async (swarmId) => {
      await refreshSwarmCard(swarmId);
    },
  };
}

/**
 * Reconciles now, so a new job's machine starts right away instead of at the next minute. A failure
 * here only costs that minute, so it is logged, not thrown.
 */
export async function launchNow(): Promise<void> {
  const deps = machineDeps();
  if (typeof deps === "string") {
    log("machines.unconfigured", { problem: deps });
    return;
  }
  try {
    await reconcileMachines(deps);
  } catch (error) {
    log("machines.reconcile_failed", { error: String(error) });
  }
}
