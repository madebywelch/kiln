/**
 * The agent's handle on swarm cards (lib/swarm-card.ts): posts, refreshes, and sweeps interactive
 * Slack Block Kit swarm cards through the bot token.
 */

import {
  postSwarmCard,
  type SwarmCardDeps,
  type SwarmCardOutcome,
  showSwarmCard,
} from "../../lib/swarm-card.ts";
import type { SwarmView } from "../../lib/swarms.ts";
import { team } from "./board.ts";
import { log } from "./machines.ts";
import { slackApi } from "./slack.ts";

export const swarmCardDeps: SwarmCardDeps = { team, slack: slackApi, log };

/** Posts a new interactive swarm card in Slack and saves its message timestamp on the swarm task. */
export async function sendSwarmCard(
  swarm: SwarmView,
  channelId: string,
  threadTs?: string,
): Promise<{ readonly channelId: string; readonly threadTs: string; readonly ts: string }> {
  return postSwarmCard(swarmCardDeps, swarm, channelId, threadTs);
}

/** Brings a swarm's card up to date immediately from Board state. Never throws. */
export async function refreshSwarmCard(id: string): Promise<SwarmCardOutcome | undefined> {
  try {
    const { message } = await team.thread(id, { limit: 1 });
    return await showSwarmCard(swarmCardDeps, message);
  } catch (error) {
    log("swarm_card.refresh_failed", { swarm: id, error: String(error) });
    return undefined;
  }
}
