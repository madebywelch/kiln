import { defineTool } from "eve/tools";
import { z } from "zod";
import { CANVAS_MARKDOWN, canvasError, canvasIdOf, MAX_CANVAS_MARKDOWN } from "../lib/canvases.ts";
import { slackApi, slackHere } from "../lib/slack.ts";

/** Slack's canvases.edit operation for each action. */
const OPERATIONS = {
  replace: "replace",
  append: "insert_at_end",
  prepend: "insert_at_start",
  insert_after: "insert_after",
  insert_before: "insert_before",
  delete: "delete",
  rename: "rename",
} as const;
type Action = keyof typeof OPERATIONS;
const NEEDS_SECTION: readonly Action[] = ["insert_after", "insert_before", "delete"];
const TAKES_SECTION: readonly Action[] = [...NEEDS_SECTION, "replace"];
const TAKES_MARKDOWN: readonly Action[] = ["replace", "append", "prepend", "insert_after", "insert_before"];

const SECTION_TYPES = [
  "any_header",
  "h1",
  "h2",
  "h3",
  "list",
  "table",
  "code_block",
  "blockquote",
  "callout",
] as const;

export default defineTool({
  description:
    "Change a Slack canvas: rewrite it whole, add to its start or end, insert, replace, or delete one section, or " +
    "rename it. A section is one block of the canvas (a heading, a paragraph, a list, a table), found by text it " +
    "contains. To restructure or reframe a canvas, read it with canvas_read and replace it whole; that " +
    "overwrites edits people made since you read it. Editing notifies nobody.",
  inputSchema: z
    .object({
      canvas: z.string().min(1).describe("The canvas's ID, such as F0123ABCD, or a link to it."),
      action: z
        .enum(Object.keys(OPERATIONS) as [Action, ...Action[]])
        .describe(
          "replace: the whole canvas, or one section; append or prepend: add at the end or start; insert_after " +
            "or insert_before: next to a section; delete: a section; rename: change its title.",
        ),
      markdown: z.string().min(1).max(MAX_CANVAS_MARKDOWN).optional().describe(CANVAS_MARKDOWN),
      section: z
        .object({
          text: z.string().min(1).describe("Text the section contains, as it reads on the canvas."),
          type: z
            .enum(SECTION_TYPES)
            .optional()
            .describe("What kind of block it is, to tell apart look-alikes."),
        })
        .optional()
        .describe("The one section to act on. Needed for insert_after, insert_before, and delete."),
      title: z.string().min(1).max(255).optional().describe("The new title, for rename."),
    })
    .refine((input) => (input.markdown !== undefined) === TAKES_MARKDOWN.includes(input.action), {
      message:
        "pass markdown for replace, append, prepend, insert_after, and insert_before, and only for those",
    })
    .refine((input) => !NEEDS_SECTION.includes(input.action) || input.section !== undefined, {
      message: "insert_after, insert_before, and delete need section",
    })
    .refine((input) => input.section === undefined || TAKES_SECTION.includes(input.action), {
      message: "section goes with replace, insert_after, insert_before, or delete",
    })
    .refine((input) => (input.title !== undefined) === (input.action === "rename"), {
      message: "pass title to rename, and only to rename",
    }),
  label: { start: ({ action }) => (action === "rename" ? "Rename canvas" : "Edit canvas") },
  async execute({ canvas, action, markdown, section, title }, ctx) {
    const here = slackHere(ctx);
    const id = canvasIdOf(canvas);
    try {
      let sectionId: string | undefined;
      if (section) {
        const found = await slackApi(
          "canvases.sections.lookup",
          {
            canvas_id: id,
            criteria: {
              contains_text: section.text,
              ...(section.type ? { section_types: [section.type] } : {}),
            },
          },
          here?.teamId,
        );
        const ids = ((found.sections ?? []) as { id?: unknown }[]).flatMap((s) =>
          typeof s.id === "string" ? [s.id] : [],
        );
        if (ids.length === 0)
          throw new Error(`no section of the canvas contains "${section.text}": read it with canvas_read`);
        if (ids.length > 1)
          throw new Error(
            `${ids.length} sections contain "${section.text}": give text only one of them has, or its type`,
          );
        sectionId = ids[0];
      }
      const change =
        action === "rename"
          ? { operation: OPERATIONS.rename, title_content: { type: "markdown", markdown: title } }
          : {
              operation: OPERATIONS[action],
              ...(markdown !== undefined ? { document_content: { type: "markdown", markdown } } : {}),
              ...(sectionId ? { section_id: sectionId } : {}),
            };
      await slackApi("canvases.edit", { canvas_id: id, changes: [change] }, here?.teamId);
    } catch (error) {
      throw canvasError(error);
    }
    return {
      canvas: id,
      done: action === "replace" && !section ? "replaced the whole canvas" : action,
      ...(section ? { section: section.text } : {}),
      ...(title ? { title } : {}),
    };
  },
});
