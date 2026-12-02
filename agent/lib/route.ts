/**
 * Which Slack messages reach the agent, and how. Pure, so every branch is tested
 * without Slack: the channel passes in the context checks and the I/O.
 */

import type { SessionHistoryMessage } from "eve/channels";
import type { defaultSlackAuth, SlackMentionResult } from "eve/channels/slack";
import { canvasMentioned } from "../../lib/canvas.ts";

export const THREAD_GUIDANCE =
  "You are part of this Slack thread, so you see replies people send each other. This reply doesn't " +
  "mention you. Answer only if it's meant for you or you hold something the thread plainly needs; " +
  "otherwise call `no_reply`.";
export const CHANNEL_GUIDANCE =
  "This message was posted in a channel you are in, without mentioning you. The messages before it are " +
  "in your history. Take part only if you are spoken to by name, or you have something specific and " +
  "useful to add; otherwise call `no_reply`.";

/**
 * What a mention typed into a canvas asks of the agent. Slack sends none of the words and refuses replies in
 * the canvas's conversation, and each mention starts its own session, so the canvas itself records which
 * mentions are answered.
 */
export function canvasGuidance(canvas: string, app: string): string {
  return (
    `Someone typed a mention of you into canvas ${canvas}. Slack sends only this notice, never their words, and ` +
    "refuses messages in this conversation. Read the canvas with `canvas_read` and find the line with " +
    `\`![](@${app})\`; none means they took it out. Do what the line asks, in the canvas when it wants a change ` +
    "there, then take your mention out of the line (or the whole line, if it was only the request), so the " +
    "mentions left are the ones not yet answered. Answer with `slack_post`: in a DM to the sender (`channel_id` " +
    "set to their user ID), or in the canvas's channel when everyone there needs it."
  );
}

/**
 * Whether a message is marked as people talking among themselves: it starts with `aside:` or `!aside`, after
 * any mentions of the people it is for. "Aside from that, ..." is an ordinary message.
 */
export function isAside(text: string): boolean {
  return /^(?:\s*(?:<@[A-Z0-9]+(?:\|[^>]*)?>|@[\w.-]+))*\s*(?:aside:|!aside\b)/i.test(text);
}

export interface RouteInput {
  readonly fromBot: boolean;
  /** The message's text, as Slack sent it. */
  readonly text: string;
  readonly channelId: string;
  readonly topLevel: boolean;
  readonly directMessage: boolean;
  readonly mentioned: boolean;
  readonly edit: boolean;
  readonly auth: ReturnType<typeof defaultSlackAuth>;
  readonly isSubscribed: () => Promise<boolean>;
  /** The channel's messages before this one. */
  readonly history: () => Promise<SessionHistoryMessage[]>;
  /** Whether a decision model is sure the message needs nothing from the agent. */
  readonly clearlyNotForAgent: (history: readonly SessionHistoryMessage[]) => Promise<boolean>;
}

/** Why a message did or did not reach the agent, for the log. */
export type RouteReason =
  | "bot"
  | "aside"
  | "edit"
  | "canvas-mention"
  | "addressed"
  | "followed-thread"
  | "unfollowed-thread"
  | "screened-out"
  | "ambient";

export interface RouteDecision {
  readonly result: SlackMentionResult | null;
  readonly reason: RouteReason;
}

export async function route(input: RouteInput): Promise<RouteDecision> {
  const { auth } = input;
  if (input.fromBot) return { result: null, reason: "bot" };
  if (isAside(input.text)) return { result: null, reason: "aside" };
  if (input.edit) return { result: { auth, status: "deferred", guidance: THREAD_GUIDANCE }, reason: "edit" };

  const canvas = input.mentioned ? canvasMentioned(input.text, input.channelId) : undefined;
  if (canvas)
    return {
      result: { auth, guidance: canvasGuidance(canvas.canvas, canvas.app) },
      reason: "canvas-mention",
    };

  if (input.mentioned || input.directMessage) {
    const result = input.topLevel ? { auth, history: await input.history() } : { auth };
    return { result, reason: "addressed" };
  }

  if (!input.topLevel) {
    return (await input.isSubscribed())
      ? { result: { auth, status: "deferred", guidance: THREAD_GUIDANCE }, reason: "followed-thread" }
      : { result: null, reason: "unfollowed-thread" };
  }

  const history = await input.history();
  if (await input.clearlyNotForAgent(history)) return { result: null, reason: "screened-out" };
  return { result: { auth, status: "deferred", guidance: CHANNEL_GUIDANCE, history }, reason: "ambient" };
}

/** The auth attribute that carries a turn's route, so a failed turn knows whether a person is waiting on it. */
export const ROUTE_ATTRIBUTE = "kiln_route";

/** Tags a routed message's auth with why it reached the agent. */
export function withRoute(
  result: NonNullable<SlackMentionResult>,
  reason: RouteReason,
): NonNullable<SlackMentionResult> {
  if (!result.auth) return result;
  return {
    ...result,
    auth: { ...result.auth, attributes: { ...result.auth.attributes, [ROUTE_ATTRIBUTE]: reason } },
  };
}

/**
 * Whether a failed turn tells the thread. Only when a person spoke to the agent: a mention, a DM, or a reply in
 * a thread it is part of. A message it overheard, an edit, or a turn a schedule started (a job's report, a
 * check-back) fails quietly, in the log: when inference is down, every one of them would otherwise post an error.
 * So does a mention typed into a canvas: Slack refuses posts in its conversation.
 */
export function announcesFailure(turn: { readonly scheduled: boolean; readonly route: unknown }): boolean {
  return !turn.scheduled && (turn.route === "addressed" || turn.route === "followed-thread");
}
