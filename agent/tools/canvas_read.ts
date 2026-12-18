import { defineTool } from "eve/tools";
import { z } from "zod";
import { MAX_CANVAS_READ, sliceCanvasMarkdown } from "../../lib/canvas.ts";
import { canvasIdOf, readCanvas } from "../lib/canvases.ts";
import { slackHere } from "../lib/slack.ts";

export default defineTool({
  description:
    "Read a Slack canvas as Markdown, by its ID or link: when someone points you at one, and before you change " +
    "one that people also edit. Returns up to 60,000 characters at a time; a longer canvas returns its total " +
    "length (`chars`) and `next` offset to read on, and a negative `offset` counts back from the end (such as " +
    "-20000 for the bottom of a large canvas).",
  inputSchema: z.object({
    canvas: z.string().min(1).describe("The canvas's ID, such as F0123ABCD, or a link to it."),
    offset: z
      .number()
      .int()
      .optional()
      .describe("The character to start at; negative counts back from the end. Default 0."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_CANVAS_READ)
      .optional()
      .describe("How many characters to read. Default and most 60,000."),
  }),
  label: { start: () => "Read canvas" },
  async execute({ canvas, offset, limit }, ctx) {
    const here = slackHere(ctx);
    const id = canvasIdOf(canvas);
    const { title, link, markdown } = await readCanvas(id, here?.teamId);
    return {
      canvas: id,
      title,
      ...(link ? { link } : {}),
      ...sliceCanvasMarkdown(markdown, { offset, limit }),
    };
  },
});
