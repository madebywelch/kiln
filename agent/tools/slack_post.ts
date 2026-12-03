import { defineTool } from "eve/tools";
import { z } from "zod";
import { once } from "../../lib/once.ts";
import { onceStore } from "../lib/drive.ts";
import {
  normalizeSlackBlocks,
  SlackApiError,
  slackApi,
  slackHere,
  unescapeSlackNewlines,
} from "../lib/slack.ts";

export default defineTool({
  description:
    "Post a Slack message yourself instead of replying in the current thread. Use it to answer in the main " +
    "channel (omit thread_ts), to start a new thread elsewhere, to post into another thread, or to send a Block " +
    "Kit layout. By default this post is your reply and ends your turn; set final=false to keep working after it. " +
    "Two of your turns can run at once on the same news, such as a scheduled check and a job's report: give news " +
    "that must be posted only once a `once` key, and a second post with that key is skipped.",
  inputSchema: z.object({
    text: z.string().min(1).describe("The message in Markdown. With blocks, the notification fallback."),
    channel_id: z.string().optional().describe("Defaults to the current conversation's channel."),
    thread_ts: z
      .string()
      .optional()
      .describe("Post into this thread. Omit to post top-level in the channel."),
    blocks: z
      .array(z.looseObject({ type: z.string() }))
      .max(50)
      .optional()
      .describe("Slack Block Kit blocks, for tables, sections, fields, buttons, and other rich layouts."),
    final: z.boolean().default(true).describe("Whether this post is your whole reply."),
    once: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Names this piece of news, such as job-bea9800e-merged: if anything was already posted with this key, " +
          "this post is skipped and you get the earlier one's ts. Never reuse a key for different news.",
      ),
  }),
  label: { start: ({ thread_ts }) => (thread_ts ? "Reply in thread" : "Post in channel") },
  async execute({ text, channel_id, thread_ts, blocks, final, once: key }, ctx) {
    const here = slackHere(ctx);
    const channel = channel_id ?? here?.channelId;
    if (!channel) throw new Error("no channel: this session is not in Slack, so pass channel_id");
    const post = async () => {
      const normalizedText = unescapeSlackNewlines(text);
      const normalizedBlocks = blocks
        ? normalizeSlackBlocks(blocks)
        : [{ type: "markdown", text: normalizedText }];
      const base = {
        channel,
        text: normalizedText,
        ...(thread_ts ? { thread_ts } : {}),
        unfurl_links: false,
      };
      let posted: Record<string, unknown>;
      try {
        posted = await slackApi(
          "chat.postMessage",
          { ...base, blocks: JSON.stringify(normalizedBlocks) },
          here?.teamId,
        );
      } catch (error) {
        if (!(error instanceof SlackApiError && error.code.startsWith("invalid_blocks"))) throw error;
        posted = await slackApi("chat.postMessage", base, here?.teamId);
      }
      return { channel, ts: String(posted.ts) };
    };
    if (!key) return { ...(await post()), endsTurn: final };
    const outcome = await once(onceStore(), key, post);
    if (outcome.first) return { ...outcome.result, endsTurn: final };
    return {
      skipped: `already posted with once key "${key}"${outcome.result ? "" : " (that post is still being sent)"}`,
      ...outcome.result,
      endsTurn: final,
    };
  },
  endsTurn: (output) => output.endsTurn,
});
