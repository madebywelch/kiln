import { defineTool } from "eve/tools";
import { z } from "zod";
import { CANVAS_MARKDOWN, canvasError, canvasLink, MAX_CANVAS_MARKDOWN } from "../lib/canvases.ts";
import { slackApi, slackHere } from "../lib/slack.ts";

export default defineTool({
  description:
    "Create a Slack canvas: a document that opens as a tab at the top of a channel or DM (this conversation by " +
    "default), which people and you keep editing. For something people come back to and change: a plan, a " +
    "spec, a status board, a decision log, notes. Not for a one-off answer; that is a reply. Keep its ID (in " +
    "your drive) when you will update it.",
  inputSchema: z.object({
    title: z.string().min(1).max(255).describe("Its name, as the tab shows it."),
    markdown: z.string().min(1).max(MAX_CANVAS_MARKDOWN).describe(CANVAS_MARKDOWN),
    channel_id: z
      .string()
      .optional()
      .describe("The channel or DM it opens in. Defaults to this conversation."),
  }),
  label: { start: ({ title }) => `Create canvas: ${title}` },
  async execute({ title, markdown, channel_id }, ctx) {
    const here = slackHere(ctx);
    const channel = channel_id ?? here?.channelId;
    if (!channel) throw new Error("no channel: this session is not in Slack, so pass channel_id");
    let created: Record<string, unknown>;
    try {
      created = await slackApi(
        "canvases.create",
        { title, document_content: { type: "markdown", markdown }, channel_id: channel },
        here?.teamId,
      );
    } catch (error) {
      throw canvasError(error);
    }
    const id = String(created.canvas_id ?? "");
    if (!id) throw new Error("Slack created the canvas without saying its ID");
    const warnings = [
      String(created.warning ?? ""),
      ...((created.response_metadata as { warnings?: unknown[] } | undefined)?.warnings ?? []).map(String),
    ];
    const tab = !warnings.some((warning) => warning.includes("failed_adding_canvas_to_tab"));
    if (!tab) {
      try {
        await slackApi(
          "canvases.access.set",
          { canvas_id: id, access_level: "write", channel_ids: [channel] },
          here?.teamId,
        );
      } catch (error) {
        throw canvasError(error);
      }
    }
    const link = await canvasLink(id, here?.teamId);
    return {
      canvas: id,
      title,
      channel,
      ...(link ? { link } : {}),
      ...(tab
        ? { tab: true }
        : { tab: false, note: "Slack didn't add it as a tab; the channel can edit it: post its link" }),
    };
  },
});
