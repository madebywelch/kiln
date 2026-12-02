/**
 * The agent's handle on job cards (lib/job-card.ts): the team's board, and Slack through the bot token.
 */

import { type CardDeps, type CardOutcome, showJobCard } from "../../lib/job-card.ts";
import { team } from "./board.ts";
import { log } from "./machines.ts";
import { slackApi } from "./slack.ts";

export const cardDeps: CardDeps = { team, slack: slackApi, log };

/** What start_job and retry_job say about the card they posted in the job's thread. */
export const JOB_CARD =
  "posted in the job's thread: it shows the job's state and pull requests as they change, with a button to answer its question or retry it when it failed";

/**
 * Brings a job's card up to date now, from the job as the board has it, instead of at the next sweep; with
 * `post`, posts one in the job's thread if it has none there. A failure costs only the wait for the next
 * sweep, so it is logged, not thrown.
 */
export async function refreshCard(
  id: string,
  options: { readonly post?: boolean } = {},
): Promise<CardOutcome | undefined> {
  try {
    const { message } = await team.thread(id, { limit: 1 });
    return await showJobCard(cardDeps, message, options);
  } catch (error) {
    log("job_card.refresh_failed", { job: id, error: String(error) });
    return undefined;
  }
}
