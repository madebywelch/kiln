import { defineTool } from "eve/tools";
import { z } from "zod";
import { drivePath } from "../../lib/drive.ts";
import { drive } from "../lib/drive.ts";
import { slackHere, slackTarget, uploadToSlack } from "../lib/slack.ts";

export default defineTool({
  description:
    "Post a file from your drive into Slack, such as a plan, screenshot, or video a worker saved. Posts into " +
    "the current conversation by default; pass channel_id and thread_ts (for example from a scheduled turn) " +
    "to post into another channel or thread.",
  inputSchema: z.object({
    path: z.string(),
    comment: z.string().optional(),
    channel_id: z.string().optional().describe("Defaults to the current conversation's channel."),
    thread_ts: z
      .string()
      .optional()
      .describe("Defaults to the current thread. Pass an empty string to post top-level."),
  }),
  label: { start: ({ path }) => `Share ${path}` },
  async execute({ path, comment, channel_id, thread_ts }, ctx) {
    const here = slackHere(ctx);
    const { channel, thread } = slackTarget({ channel_id, thread_ts }, here);
    const clean = drivePath(path);
    const file = await (await drive()).read(clean);
    if (!file) throw new Error(`no file at ${clean}`);
    await uploadToSlack({
      channel,
      threadTs: thread,
      filename: clean.split("/").at(-1) ?? clean,
      bytes: new Uint8Array(file.bytes),
      comment,
      teamId: here?.teamId,
    });
    return { shared: clean, bytes: file.bytes.byteLength, channel, ...(thread ? { thread_ts: thread } : {}) };
  },
});
