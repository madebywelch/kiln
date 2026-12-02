/**
 * Whether the Slack person a run acts as is still in the workspace. A job's report, its pull request updates,
 * and a scheduled task run as the person who started them, long after; one who has left shouldn't keep acting.
 */

import { type Asker, askerAuth } from "../../lib/jobs.ts";
import { SlackApiError, slackApi } from "./slack.ts";

export interface SlackPerson {
  readonly userId: string;
  readonly teamId?: string;
}

/** The authenticator eve's Slack channel gives a person's turns. */
const SLACK_AUTHENTICATOR = "slack-webhook";
/** eve's Slack principal: `slack:<team>:<user>`, or `slack:<user>` without a team. A bot's has `bot` in it. */
const SLACK_PRINCIPAL = /^slack:(?:([A-Z0-9]+):)?([A-Z0-9]+)$/;

/** The Slack person an identity names, or undefined for a bot, the app, or anyone not from Slack. */
export function slackPersonOf(identity: {
  readonly authenticator: string;
  readonly principalId: string;
}): SlackPerson | undefined {
  if (identity.authenticator !== SLACK_AUTHENTICATOR) return undefined;
  const match = SLACK_PRINCIPAL.exec(identity.principalId);
  if (!match?.[2]) return undefined;
  return { userId: match[2], ...(match[1] ? { teamId: match[1] } : {}) };
}

export type SlackLookup = (
  operation: string,
  body: Record<string, unknown>,
  teamId?: string,
) => Promise<Record<string, unknown>>;

/**
 * Whether a person has left the workspace: deactivated, or no longer found. Throws when Slack can't say, so
 * the run is retried rather than an outage read as a departure.
 */
export async function hasLeft(person: SlackPerson, lookup: SlackLookup = slackApi): Promise<boolean> {
  try {
    const { user } = await lookup("users.info", { user: person.userId }, person.teamId);
    return (user as { readonly deleted?: unknown } | undefined)?.deleted === true;
  } catch (error) {
    if (error instanceof SlackApiError && error.code === "user_not_found") return true;
    throw error;
  }
}

/**
 * What a job's report or pull request update runs as: its asker, or the app when there was none or the asker
 * has left. The thread still hears it; a turn as the app just can't set a check-back, which eve allows only a
 * person.
 */
export async function reportAuth<App>(
  asker: Asker | undefined,
  app: App,
  jobId: string,
  lookup?: SlackLookup,
): Promise<ReturnType<typeof askerAuth> | App> {
  if (!asker) return app;
  const person = slackPersonOf(asker);
  if (person && (await hasLeft(person, lookup))) {
    console.info(JSON.stringify({ event: "reports.asker_left", job: jobId, user: person.userId }));
    return app;
  }
  return askerAuth(asker);
}
