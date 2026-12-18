import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  canvasPlainText,
  editMarkdownTable,
  markdownLookupText,
  type TableRowAction,
} from "../../lib/canvas.ts";
import {
  CANVAS_MARKDOWN,
  canvasError,
  canvasIdOf,
  MAX_CANVAS_MARKDOWN,
  readCanvas,
} from "../lib/canvases.ts";
import { slackApi, slackHere } from "../lib/slack.ts";

/** Slack's canvases.edit operation for each native section action. */
const OPERATIONS = {
  replace: "replace",
  append: "insert_at_end",
  prepend: "insert_at_start",
  insert_after: "insert_after",
  insert_before: "insert_before",
  delete: "delete",
  rename: "rename",
} as const;
const TABLE_ROW_ACTIONS: readonly TableRowAction[] = [
  "table_row_replace",
  "table_row_insert_after",
  "table_row_delete",
];
const ALL_ACTIONS = [
  ...(Object.keys(OPERATIONS) as (keyof typeof OPERATIONS)[]),
  ...TABLE_ROW_ACTIONS,
] as const;
type Action = (typeof ALL_ACTIONS)[number];

const NEEDS_SECTION: readonly Action[] = ["insert_after", "insert_before", "delete", ...TABLE_ROW_ACTIONS];
const TAKES_SECTION: readonly Action[] = [...NEEDS_SECTION, "replace"];
const TAKES_MARKDOWN: readonly Action[] = [
  "replace",
  "append",
  "prepend",
  "insert_after",
  "insert_before",
  "table_row_replace",
  "table_row_insert_after",
];
const TAKES_EXPECTED: readonly Action[] = ["replace", "delete", ...TABLE_ROW_ACTIONS];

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

function isTableRowAction(action: Action): action is TableRowAction {
  return (TABLE_ROW_ACTIONS as readonly string[]).includes(action);
}

export default defineTool({
  description:
    "Change a Slack canvas: rewrite it whole, add to its start or end, insert, replace, or delete one section, " +
    "edit a single table row safely, or rename it. A section is one block of the canvas: a heading, a paragraph, " +
    "a single list item (each bullet or checklist item is its own section, NOT the whole list — replace only that " +
    "one item, or you will duplicate the list), a table, a code block, or a quote. To update one row of a table " +
    "without clobbering concurrent edits to other rows, use table_row_replace, table_row_insert_after, or " +
    "table_row_delete. Pass `expected` on replace/delete/table_row_* as a compare-and-swap guard so a stale edit " +
    "is refused instead of overwriting changes made since you read the canvas. Pass `section.index` (1-based) to " +
    "pick a specific duplicate section or row. Editing notifies nobody.",
  inputSchema: z
    .object({
      canvas: z.string().min(1).describe("The canvas's ID, such as F0123ABCD, or a link to it."),
      action: z
        .enum(ALL_ACTIONS)
        .describe(
          "replace: the whole canvas, or one section; append or prepend: add at the end or start; insert_after " +
            "or insert_before: next to a section; delete: a section; table_row_replace, table_row_insert_after, " +
            "table_row_delete: read-modify-write a single Markdown table row safely; rename: change its title.",
        ),
      markdown: z.string().min(1).max(MAX_CANVAS_MARKDOWN).optional().describe(CANVAS_MARKDOWN),
      section: z
        .object({
          text: z
            .string()
            .min(1)
            .describe(
              "Text the section (or table row) contains, as it reads on the canvas (plain text works best; Markdown link/style syntax is stripped for Slack lookup).",
            ),
          type: z
            .enum(SECTION_TYPES)
            .optional()
            .describe("What kind of block it is, to tell apart look-alikes."),
          index: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe(
              "1-based position when more than one section or table row matches text (e.g. 2 for the second).",
            ),
        })
        .optional()
        .describe(
          "The one section (or table row) to act on. Needed for insert_after, insert_before, delete, and table_row_*.",
        ),
      expected: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Compare-and-swap guard for replace, delete, or table_row_*: text that must still appear in the " +
            "canvas (or matched table row) right now; if changed since you read it, the edit is refused.",
        ),
      title: z.string().min(1).max(255).optional().describe("The new title, for rename."),
    })
    .refine((input) => (input.markdown !== undefined) === TAKES_MARKDOWN.includes(input.action), {
      message:
        "pass markdown for replace, append, prepend, insert_after, insert_before, table_row_replace, and table_row_insert_after, and only for those",
    })
    .refine((input) => !NEEDS_SECTION.includes(input.action) || input.section !== undefined, {
      message: "insert_after, insert_before, delete, and table_row_* need section",
    })
    .refine((input) => input.section === undefined || TAKES_SECTION.includes(input.action), {
      message: "section goes with replace, insert_after, insert_before, delete, or table_row_*",
    })
    .refine((input) => input.expected === undefined || TAKES_EXPECTED.includes(input.action), {
      message: "expected goes with replace, delete, or table_row_*",
    })
    .refine((input) => (input.title !== undefined) === (input.action === "rename"), {
      message: "pass title to rename, and only to rename",
    }),
  label: { start: ({ action }) => (action === "rename" ? "Rename canvas" : "Edit canvas") },
  async execute({ canvas, action, markdown, section, expected, title }, ctx) {
    const here = slackHere(ctx);
    const id = canvasIdOf(canvas);
    try {
      if (isTableRowAction(action)) {
        if (!section) throw new Error("table_row_* needs section");
        const { markdown: current } = await readCanvas(id, here?.teamId);
        const { tableMarkdown, tableIndex, lookupText } = editMarkdownTable(current, {
          action,
          match: section.text,
          row: markdown,
          index: section.index,
          expected,
        });
        const found = await slackApi(
          "canvases.sections.lookup",
          {
            canvas_id: id,
            criteria: { contains_text: lookupText, section_types: ["table"] },
          },
          here?.teamId,
        );
        const ids = ((found.sections ?? []) as { id?: unknown }[]).flatMap((s) =>
          typeof s.id === "string" ? [s.id] : [],
        );
        const sectionId = ids[tableIndex];
        if (!sectionId)
          throw new Error(
            `no table section of the canvas contains "${section.text}": read it with canvas_read`,
          );
        await slackApi(
          "canvases.edit",
          {
            canvas_id: id,
            changes: [
              {
                operation: "replace",
                section_id: sectionId,
                document_content: { type: "markdown", markdown: tableMarkdown },
              },
            ],
          },
          here?.teamId,
        );
        return { canvas: id, done: action, section: section.text };
      }

      if (expected !== undefined) {
        const { markdown: current } = await readCanvas(id, here?.teamId);
        const exp = expected.trim();
        const matchesPlain = exp === markdownLookupText(exp) && canvasPlainText(current).includes(exp);
        if (!current.includes(exp) && !matchesPlain) {
          throw new Error(
            "the canvas changed since you read it (expected text was not found); read it again with canvas_read before editing",
          );
        }
      }

      let sectionId: string | undefined;
      if (section) {
        const lookup = async (text: string): Promise<string[]> => {
          const found = await slackApi(
            "canvases.sections.lookup",
            {
              canvas_id: id,
              criteria: {
                contains_text: text,
                ...(section.type ? { section_types: [section.type] } : {}),
              },
            },
            here?.teamId,
          );
          return ((found.sections ?? []) as { id?: unknown }[]).flatMap((s) =>
            typeof s.id === "string" ? [s.id] : [],
          );
        };
        let ids = await lookup(section.text);
        if (ids.length === 0) {
          const plain = markdownLookupText(section.text);
          if (plain && plain !== section.text) ids = await lookup(plain);
        }
        if (ids.length === 0)
          throw new Error(`no section of the canvas contains "${section.text}": read it with canvas_read`);
        if (ids.length > 1 && section.index === undefined)
          throw new Error(
            `${ids.length} sections contain "${section.text}": give text only one of them has, its type, or section.index (1 to ${ids.length})`,
          );
        const pick = (section.index ?? 1) - 1;
        if (pick < 0 || pick >= ids.length)
          throw new Error(
            `only ${ids.length} ${ids.length === 1 ? "section contains" : "sections contain"} "${section.text}", so section.index ${section.index} is out of range`,
          );
        sectionId = ids[pick];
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
