import { defineTool } from "eve/tools";
import { z } from "zod";
import { SlackApiError, slackApi, slackHere, unescapeSlackNewlines } from "../lib/slack.ts";

/** What Slack answers when the message isn't the agent's own. */
const NOT_YOURS = new Set(["cant_update_message", "cant_delete_message", "edit_window_closed"]);

export default defineTool({
  description:
    "Change or delete a Slack message you posted: correct a mistake, update a status in place instead of " +
    "posting again, or remove a duplicate. Only your own messages; take the ts from slack_post or slack_history. " +
    "An edit notifies nobody. A deletion can't be undone.",
  inputSchema: z
    .object({
      ts: z.string().min(1).describe("The ts of your message."),
      channel_id: z.string().optional().describe("Defaults to the current conversation's channel."),
      text: z.string().min(1).optional().describe("The whole new message in Markdown."),
      delete: z.literal(true).optional().describe("Delete the message instead of changing it."),
    })
    .refine((input) => (input.text === undefined) !== (input.delete === undefined), {
      message: "pass text to change the message, or delete: true to remove it",
    }),
  label: { start: (input) => (input.delete ? "Delete a message" : "Edit a message") },
  async execute({ ts, channel_id, text, delete: remove }, ctx) {
    const here = slackHere(ctx);
    const channel = channel_id ?? here?.channelId;
    if (!channel) throw new Error("no channel: this session is not in Slack, so pass channel_id");
    try {
      if (remove) {
        await slackApi("chat.delete", { channel, ts }, here?.teamId);
        return { channel, ts, deleted: true };
      }
      const normalizedText = text !== undefined ? unescapeSlackNewlines(text) : "";
      const body = { channel, ts, text: normalizedText };
      try {
        await slackApi(
          "chat.update",
          { ...body, blocks: JSON.stringify([{ type: "markdown", text: normalizedText }]) },
          here?.teamId,
        );
      } catch (error) {
        if (!(error instanceof SlackApiError && error.code.startsWith("invalid_blocks"))) throw error;
        await slackApi("chat.update", body, here?.teamId);
      }
      return { channel, ts, edited: true };
    } catch (error) {
      if (error instanceof SlackApiError && NOT_YOURS.has(error.code))
        throw new Error(`that message isn't one you can change (${error.code}): only your own messages`);
      throw error;
    }
  },
});
