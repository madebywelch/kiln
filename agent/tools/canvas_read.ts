import { defineTool } from "eve/tools";
import { z } from "zod";
import { canvasMarkdown } from "../../lib/canvas.ts";
import { canvasError, canvasIdOf } from "../lib/canvases.ts";
import { downloadSlackFile, slackApi, slackHere } from "../lib/slack.ts";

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
    let file: {
      title?: unknown;
      name?: unknown;
      permalink?: unknown;
      url_private_download?: unknown;
      url_private?: unknown;
    };
    try {
      file = ((await slackApi("files.info", { file: id }, here?.teamId)).file ?? {}) as typeof file;
    } catch (error) {
      throw canvasError(error);
    }
    const url = [file.url_private_download, file.url_private].find((u) => typeof u === "string") as
      | string
      | undefined;
    if (!url) throw new Error("Slack gave no way to download this canvas");
    const markdown = canvasMarkdown(await (await downloadSlackFile(url, here?.teamId)).text());
    const clipped = markdown.length > MAX_CHARS;
    return {
      canvas: id,
      title: String(file.title ?? file.name ?? ""),
      ...(typeof file.permalink === "string" ? { link: file.permalink } : {}),
      markdown: clipped
        ? `${markdown.slice(0, MAX_CHARS)}\n[canvas clipped at ${MAX_CHARS} characters]`
        : markdown,
    };
  },
});
