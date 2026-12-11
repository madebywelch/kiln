import { defineTool, toolOutput, toolOutputPart } from "eve/tools";
import { z } from "zod";
import { contentTypeOf, DriveError, drivePath, MAX_TEXT_READ, readText } from "../../lib/drive.ts";
import { drive } from "../lib/drive.ts";

/** Images the model can see, up to the size eve sends without warning. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

export default defineTool({
  description:
    "Read a file from your drive, or copy any drive file directly into your sandbox with sandbox_path (the mirror " +
    "of drive_write's sandbox_path). Without sandbox_path: text files (md, txt, json, csv, yaml, html, svg) come " +
    "back as text, up to 100,000 characters at a time (a longer one says where to read on (`next`), and a negative " +
    "`offset` reads its end, such as -20000 for the newest part of a log); images (PNG, JPEG, GIF, WebP up to 3 MB), " +
    "such as a worker's screenshots, come back for you to look at; other binary files return only their size and type. " +
    "With sandbox_path (such as /tmp/bundle.tar.gz or /workspace/file.bin): writes the file's raw bytes directly to " +
    "that path in your sandbox so you can extract or inspect binary worker artifacts (.tar.gz, .zip, PDFs, large images) with bash.",
  inputSchema: z
    .object({
      path: z.string().describe("Such as thanksgiving/plan.md or jobs/c497fa40/bundle.tar.gz."),
      sandbox_path: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Destination path in your sandbox to write the file's raw bytes instead of returning its contents (for example /tmp/bundle.tar.gz).",
        ),
      offset: z
        .number()
        .int()
        .optional()
        .describe("Text only: the character to start at; negative counts back from the end. Default 0."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_TEXT_READ)
        .optional()
        .describe("Text only: how many characters to read. Default and most 100,000."),
    })
    .refine(
      (input) =>
        !(input.sandbox_path !== undefined && (input.offset !== undefined || input.limit !== undefined)),
      {
        message: "pass sandbox_path without offset or limit",
      },
    ),
  label: false,
  async execute({ path, sandbox_path, offset, limit }, ctx) {
    const store = await drive();
    const clean = drivePath(path);
    if (sandbox_path !== undefined) {
      const dest = sandbox_path.trim();
      if (!dest) throw new DriveError("sandbox_path must not be empty");
      const file = await store.read(clean);
      if (!file) throw new DriveError(`no file at ${clean}`);
      const sandbox = await ctx.getSandbox();
      const resolved = sandbox.resolvePath(dest);
      await sandbox.writeBinaryFile({ path: resolved, content: file.bytes });
      return {
        path: clean,
        sandbox_path: resolved,
        contentType: contentTypeOf(clean),
        size: file.bytes.byteLength,
      };
    }
    if (!IMAGE_TYPES.has(contentTypeOf(clean))) return readText(store, path, { offset, limit });
    const file = await store.read(clean);
    if (!file) throw new DriveError(`no file at ${clean}`);
    const about = { path: clean, contentType: contentTypeOf(clean), size: file.bytes.byteLength };
    if (about.size > MAX_IMAGE_BYTES)
      return { ...about, note: "too large to view: images are shown up to 3 MB" };
    return { ...about, image: Buffer.from(file.bytes).toString("base64") };
  },
  toModelOutput(output) {
    if (!("image" in output) || typeof output.image !== "string") return toolOutput.json(output);
    const { image, ...about } = output;
    return toolOutput.content([
      toolOutputPart.text(JSON.stringify(about)),
      toolOutputPart.file(image, { mediaType: about.contentType }),
    ]);
  },
});
