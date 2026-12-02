import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  DEFAULT_PER_DAY,
  HOOK_NAME,
  MAX_INSTRUCTIONS_CHARS,
  MAX_PER_DAY,
  saveHook,
} from "../../lib/hooks.ts";
import { askerOfSession } from "../../lib/jobs.ts";
import { hookStore } from "../lib/drive.ts";
import { hookUrl } from "../lib/hook-url.ts";
import { slackApi, slackHere } from "../lib/slack.ts";

export default defineTool({
  description:
    "Set up an inbound webhook so a service outside Slack (alerts, CI, a cron elsewhere) can reach you: what it " +
    "posts comes to you in this conversation within a minute, as the person who asked, with the instructions " +
    "you give here. Deliveries in the same minute arrive together. The URL is safe to share; the token is shown " +
    "once, only to that person, by kiln, never to you. Setting an existing name changes that hook, and moves it " +
    "here.",
  inputSchema: z.object({
    name: z.string().regex(HOOK_NAME).describe("lowercase-with-dashes, e.g. grafana-alerts."),
    instructions: z
      .string()
      .min(1)
      .max(MAX_INSTRUCTIONS_CHARS)
      .describe("What to do with what arrives: what to check, when to start a job, when to say nothing."),
    post: z
      .enum(["thread", "channel"])
      .default("thread")
      .describe("thread: every delivery in this thread. channel: a new message in this channel each time."),
    perDay: z
      .number()
      .int()
      .min(1)
      .max(MAX_PER_DAY)
      .optional()
      .describe(
        `The most turns it starts in a day, default ${DEFAULT_PER_DAY}. Past it, deliveries are only logged.`,
      ),
    newToken: z
      .boolean()
      .optional()
      .describe("Give an existing hook a new token; the old one stops working."),
  }),
  label: { start: ({ name }) => `Set up webhook ${name}` },
  async execute({ name, instructions, post, perDay, newToken }, ctx) {
    const here = slackHere(ctx);
    if (!here)
      throw new Error("not in Slack: a webhook posts to a Slack conversation, so set it up from one");
    const asker = askerOfSession(ctx.session.auth);
    if (!asker?.userId)
      throw new Error("a webhook runs as the person who sets it up: set it up from a turn a person started");
    const { hook, token } = await saveHook(hookStore(), {
      name,
      instructions,
      channelId: here.channelId,
      threadTs: post === "thread" ? here.threadTs : undefined,
      teamId: here.teamId,
      perDay,
      runsAs: asker,
      newToken,
    });
    const url = hookUrl(hook.id);
    if (token)
      await slackApi(
        "chat.postEphemeral",
        {
          channel: here.channelId,
          user: asker.userId,
          ...(here.threadTs ? { thread_ts: here.threadTs } : {}),
          text: `Webhook "${hook.name}": POST to ${url} with the header \`Authorization: Bearer ${token}\` (or Basic auth with it as the password). Only you see this, once; ask for a new token if it's lost.`,
        },
        here.teamId,
      );
    return {
      hook: hook.name,
      url,
      token: token ? `shown once, only to <@${asker.userId}>` : "unchanged",
      posts: hook.threadTs ? "in this thread" : "as a new message in this channel",
      perDay: hook.perDay,
    };
  },
});
