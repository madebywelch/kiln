import { defineTool } from "eve/tools";
import { z } from "zod";
import { canvasIdsIn, isCanvasFile } from "../../lib/canvas.ts";
import { canvasError } from "../lib/canvases.ts";
import { slackApi, slackHere } from "../lib/slack.ts";

/** Canvases whose titles are looked up one by one, at most, when the channel's file list doesn't name them. */
const MAX_LOOKUPS = 10;

interface SlackFile {
  readonly id?: unknown;
  readonly title?: unknown;
  readonly name?: unknown;
  readonly permalink?: unknown;
  readonly filetype?: unknown;
  readonly mimetype?: unknown;
}

export default defineTool({
  description:
    "List the Slack canvases of a channel or DM (this conversation by default): the canvases in its tabs, and " +
    "others shared in it, with their IDs and titles.",
  inputSchema: z.object({
    channel_id: z.string().optional().describe("Defaults to the current conversation's channel."),
  }),
  label: { start: () => "List canvases" },
  async execute({ channel_id }, ctx) {
    const here = slackHere(ctx);
    const channel = channel_id ?? here?.channelId;
    if (!channel) throw new Error("no channel: this session is not in Slack, so pass channel_id");
    let tabbed: string[];
    try {
      const info = await slackApi("conversations.info", { channel }, here?.teamId);
      tabbed = canvasIdsIn((info.channel as { properties?: unknown } | undefined)?.properties);
    } catch (error) {
      throw canvasError(error);
    }
    const shared = await slackApi("files.list", { channel, count: 100 }, here?.teamId).then(
      (listed) => ((listed.files ?? []) as SlackFile[]).filter(isCanvasFile),
      () => [] as SlackFile[],
    );
    const known = new Map(shared.flatMap((file) => (typeof file.id === "string" ? [[file.id, file]] : [])));
    for (const id of tabbed.filter((id) => !known.has(id)).slice(0, MAX_LOOKUPS)) {
      const info = await slackApi("files.info", { file: id }, here?.teamId).catch(() => undefined);
      known.set(id, (info?.file ?? { id }) as SlackFile);
    }
    const canvases = [...new Set([...tabbed, ...known.keys()])].map((id) => {
      const file = known.get(id);
      const title = file?.title ?? file?.name;
      return {
        canvas: id,
        ...(typeof title === "string" && title ? { title } : {}),
        tab: tabbed.includes(id),
        ...(typeof file?.permalink === "string" ? { link: file.permalink } : {}),
      };
    });
    return { channel, canvases };
  },
});
