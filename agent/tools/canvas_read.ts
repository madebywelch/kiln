import { defineTool } from "eve/tools";
import { z } from "zod";
import { canvasIdOf, readCanvas } from "../lib/canvases.ts";
import { slackHere } from "../lib/slack.ts";

/** How much of a canvas reaches the model. */
const MAX_CHARS = 60_000;

export default defineTool({
  description:
    "Read a Slack canvas as Markdown, by its ID or link: when someone points you at one, and before you change " +
    "one that people also edit.",
  inputSchema: z.object({
    canvas: z.string().min(1).describe("The canvas's ID, such as F0123ABCD, or a link to it."),
  }),
  label: { start: () => "Read canvas" },
  async execute({ canvas }, ctx) {
    const here = slackHere(ctx);
    const id = canvasIdOf(canvas);
    const { title, link, markdown } = await readCanvas(id, here?.teamId);
    const clipped = markdown.length > MAX_CHARS;
    return {
      canvas: id,
      title,
      ...(link ? { link } : {}),
      markdown: clipped
        ? `${markdown.slice(0, MAX_CHARS)}\n[canvas clipped at ${MAX_CHARS} characters]`
        : markdown,
    };
  },
});
