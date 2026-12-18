/**
 * Slack canvases, for the agent's canvas tools: naming one from what a person gave, and reading one back as
 * the Markdown the tools write. Slack has no method that returns a canvas's content: its file downloads as
 * HTML, which canvasMarkdown turns back into Markdown.
 */

/** A canvas's ID from what someone gave: the ID itself (F0123ABCD) or a link to it (…/docs/T…/F0123ABCD). */
export function canvasId(ref: string): string | undefined {
  const trimmed = ref.trim();
  if (/^F[A-Z0-9]{6,}$/.test(trimmed)) return trimmed;
  return /\/docs\/[A-Z0-9]+\/(F[A-Z0-9]{6,})/.exec(trimmed)?.[1];
}

/**
 * The canvas behind a mention typed into one, and the app it mentioned. Slack sends that mention as an
 * `app_mention` saying only "<@app> was mentioned in a canvas", in a conversation whose ID is the canvas's with
 * `C` for `F` (docs/field-notes.md, Slack).
 */
export function canvasMentioned(
  text: string,
  channelId: string,
): { readonly canvas: string; readonly app: string } | undefined {
  const app = /^<@([A-Z0-9]+)> was mentioned in a canvas$/.exec(text.trim())?.[1];
  if (!app || !/^C[A-Z0-9]{6,}$/.test(channelId)) return undefined;
  return { canvas: `F${channelId.slice(1)}`, app };
}

/** Whether a file Slack lists is a canvas: Slack files canvases as `quip` documents. */
export function isCanvasFile(file: { readonly filetype?: unknown; readonly mimetype?: unknown }): boolean {
  return (
    file.filetype === "quip" ||
    file.filetype === "canvas" ||
    (typeof file.mimetype === "string" && file.mimetype.startsWith("application/vnd.slack-docs"))
  );
}

/** Every `file_id` in a channel's properties: its channel canvas and the canvases in its tabs. */
export function canvasIdsIn(properties: unknown): string[] {
  const found = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object")
      for (const [key, inner] of Object.entries(value)) {
        if (key === "file_id" && typeof inner === "string" && canvasId(inner)) found.add(inner);
        else walk(inner);
      }
  };
  walk(properties);
  return [...found];
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X"))
      return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)));
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function attribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs);
  return match ? decode(match[1] ?? match[2] ?? match[3] ?? "") : undefined;
}

const BLOCKS = new Set([
  "p",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "table",
  "blockquote",
  "pre",
]);
const INLINE: Readonly<Record<string, string>> = {
  b: "**",
  strong: "**",
  i: "_",
  em: "_",
  s: "~~",
  del: "~~",
  strike: "~~",
};

/**
 * Canvas HTML as Markdown: headings, paragraphs, bulleted, numbered, and checklist items (nested), tables,
 * quotes, code, links, mentions of people, and bold, italic, and struck text. Anything else keeps its text and
 * loses its markup. A mention comes back as the `![](@U0123ABCD)` the canvas tools write, so changing a section
 * keeps it.
 */
export function canvasMarkdown(html: string): string {
  const body = html.replace(/<(head|style|script)\b[\s\S]*?<\/\1\s*>/gi, "");
  let out = "";
  const lists: { kind: "ul" | "ol" | "check"; n: number }[] = [];
  const links: string[] = [];
  const quotes: number[] = [];
  let table: string[][] | undefined;
  let cellStart: number | undefined;
  let pre = false;
  let codeLines = false;
  let inCodeLine = false;

  const closeCode = () => {
    if (codeLines) out += "\n```\n";
    codeLines = false;
  };

  for (const token of body.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+)/g)) {
    const [, closing, rawTag, attrs = "", text] = token;
    if (text !== undefined) {
      if (pre || inCodeLine) out += decode(text);
      else if (codeLines && !text.trim()) continue;
      else {
        const words = decode(text).replace(/\s+/g, " ");
        out += out === "" || /\s$/.test(out) ? words.trimStart() : words;
      }
      continue;
    }
    const tag = (rawTag ?? "").toLowerCase();
    const close = closing === "/";
    const codeLine = tag === "p" && /\bprettyprint\b/.test(attribute(attrs, "class") ?? "");
    if (!close && BLOCKS.has(tag) && !codeLine) closeCode();

    if (tag === "br") out += "\n";
    else if (codeLine || (tag === "p" && close && codeLines)) {
      inCodeLine = !close;
      if (close) continue;
      out += codeLines ? "\n" : "\n\n```\n";
      codeLines = true;
    } else if (tag === "pre") {
      out += close ? "\n```\n\n" : "\n\n```\n";
      pre = !close;
    } else if (/^h[1-6]$/.test(tag))
      out += close ? "\n\n" : `\n\n${"#".repeat(Math.min(Number(tag[1]), 3))} `;
    else if (tag === "p" || tag === "div") {
      if (!lists.length && cellStart === undefined) out += "\n\n";
    } else if (tag === "ul" || tag === "ol") {
      if (close) lists.pop();
      else
        lists.push({
          kind: tag === "ol" ? "ol" : attribute(attrs, "data-section-style") === "7" ? "check" : "ul",
          n: 0,
        });
      if (!lists.length) out += "\n\n";
    } else if (tag === "li" && !close) {
      const list = lists.at(-1) ?? { kind: "ul", n: 0 };
      list.n++;
      const checked = /\bchecked\b/.test(attribute(attrs, "class") ?? "");
      const marker =
        list.kind === "ol" ? `${list.n}.` : list.kind === "check" ? `- [${checked ? "x" : " "}]` : "-";
      out += `\n${"  ".repeat(Math.max(lists.length - 1, 0))}${marker} `;
    } else if (tag === "blockquote") {
      if (!close) {
        out += "\n\n";
        quotes.push(out.length);
      } else {
        const start = quotes.pop() ?? out.length;
        const quoted = out
          .slice(start)
          .trim()
          .replace(/\n{3,}/g, "\n\n")
          .split("\n")
          .map((line) => (line.trim() ? `> ${line}` : ">"))
          .join("\n");
        out = `${out.slice(0, start)}${quoted}\n\n`;
      }
    } else if (tag === "table") {
      if (!close) table = [];
      else if (table) {
        const width = Math.max(...table.map((row) => row.length), 1);
        const line = (row: readonly string[]) =>
          `| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`;
        const [head = [], ...rows] = table;
        out += `\n\n${[line(head), line(Array(width).fill("---")), ...rows.map(line)].join("\n")}\n\n`;
        table = undefined;
      }
    } else if (tag === "tr" && !close) table?.push([]);
    else if (tag === "td" || tag === "th") {
      if (!close) cellStart = out.length;
      else if (cellStart !== undefined) {
        const cell = out.slice(cellStart).trim().replace(/\n+/g, "<br>").replaceAll("|", "\\|");
        out = out.slice(0, cellStart);
        table?.at(-1)?.push(cell);
        cellStart = undefined;
      }
    } else if (tag === "a" || tag === "lnk") {
      if (!close) {
        links.push(attribute(attrs, "href") ?? "");
        out += "[";
      } else {
        const href = links.pop() ?? "";
        out += href ? `](${href})` : "]";
      }
    } else if (tag === "code" && !pre && !inCodeLine) out += "`";
    else if (INLINE[tag]) out += INLINE[tag];
  }
  closeCode();
  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/(?<!!)\[@([UW][A-Z0-9]{6,})\](?!\()/g, "![](@$1)")
    .trim();
}

export type TableRowAction = "table_row_replace" | "table_row_insert_after" | "table_row_delete";

/** The most canvas Markdown one `canvas_read` call returns; longer canvases paginate with `offset`. */
export const MAX_CANVAS_READ = 60_000;

/** Which part of a canvas to read, in characters: from `offset` (negative counts from the end), up to `limit`. */
export interface CanvasRange {
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

/**
 * Slices canvas Markdown by character offset and limit, mirroring `drive_read`: a full read returns the
 * raw Markdown, while a partial read appends a range footer and returns `chars`, `offset`, and `next`.
 */
export function sliceCanvasMarkdown(
  markdown: string,
  range: CanvasRange = {},
): {
  readonly markdown: string;
  readonly chars?: number;
  readonly offset?: number;
  readonly next?: number;
} {
  const limit = Math.min(Math.max(1, Math.floor(range.limit ?? MAX_CANVAS_READ)), MAX_CANVAS_READ);
  const asked = Math.floor(range.offset ?? 0);
  const start = asked < 0 ? Math.max(0, markdown.length + asked) : Math.min(asked, markdown.length);
  const end = Math.min(start + limit, markdown.length);
  const whole = start === 0 && end === markdown.length;
  return {
    markdown: whole
      ? markdown
      : `${markdown.slice(start, end)}\n[characters ${start} to ${end} of ${markdown.length}${end < markdown.length ? `; read on with offset ${end}` : ""}]`,
    ...(whole
      ? {}
      : { chars: markdown.length, offset: start, ...(end < markdown.length ? { next: end } : {}) }),
  };
}

/**
 * Turns inline Markdown produced by `canvasMarkdown` into the rendered plain text Slack's
 * `canvases.sections.lookup` matches against: unwraps links, bold/italic/struck/code spans,
 * escaped table pipes, and `<br>` line breaks, and drops mention placeholders.
 */
export function canvasPlainText(markdown: string): string {
  return markdown
    .replace(/!\[\]\(@[UW][A-Z0-9]{6,}\)/g, "")
    .replace(/!\[\]\(#C[A-Z0-9]{6,}\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[^A-Za-z0-9_])_([^_\n]+)_(?=$|[^A-Za-z0-9_])/g, "$1$2")
    .replaceAll("\\|", "|")
    .replace(/<br\s*\/?>/gi, "\n")
    .trim();
}

/**
 * Strips Markdown link and inline formatting syntax—including bare `[label]` fragments copied
 * from link syntax without their URL—to produce plain text for Slack's `canvases.sections.lookup`.
 */
export function markdownLookupText(text: string): string {
  return canvasPlainText(text)
    .replace(/\[([^\]]+)\]/g, "$1")
    .trim();
}

const TABLE_LINE = /^\|.*\|$/;
const TABLE_SEPARATOR = /^\|(?:\s*:?-{3,}:?\s*\|)+$/;

function splitTableCells(row: string): string[] {
  const inner = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      current += "\\|";
      i++;
    } else if (inner[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += inner[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function rowPlainLines(row: string): string[] {
  return splitTableCells(row)
    .flatMap((cell) => canvasPlainText(cell).split("\n"))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function tableHasPlainText(rows: readonly string[], needle: string): boolean {
  return rows.some((row, rowIdx) => rowIdx !== 1 && rowPlainLines(row).some((line) => line.includes(needle)));
}

function rowMatchesQuery(
  row: string,
  plainCells: readonly string[],
  rawMatch: string,
  plainMatch: string,
): boolean {
  if (row.includes(rawMatch)) return true;
  if (!plainMatch) return false;
  if (plainCells.some((cell) => cell.includes(plainMatch))) return true;
  return plainCells.join(" ").includes(plainMatch);
}

function chooseTableLookupText(
  tables: readonly (readonly string[])[],
  tableIdx: number,
  row: string,
  rawMatch: string,
  plainMatch: string,
): string {
  const lines = rowPlainLines(row);
  if (rawMatch && !rawMatch.includes("\n") && lines.some((line) => line.includes(rawMatch))) {
    return rawMatch;
  }
  if (plainMatch && !plainMatch.includes("\n") && lines.some((line) => line.includes(plainMatch))) {
    return plainMatch;
  }
  const tableRows = tables[tableIdx] ?? [];
  const candidates =
    lines.length > 0
      ? lines
      : tableRows.flatMap((tableRow, rowIdx) => (rowIdx === 1 ? [] : rowPlainLines(tableRow)));
  let best: { text: string; tableCount: number } | undefined;
  for (const candidate of candidates) {
    const tableCount = tables.filter((table) => tableHasPlainText(table, candidate)).length;
    if (
      !best ||
      tableCount < best.tableCount ||
      (tableCount === best.tableCount && candidate.length > best.text.length)
    ) {
      best = { text: candidate, tableCount };
    }
  }
  return best?.text ?? (plainMatch || rawMatch);
}

/**
 * Edits one row of a Markdown table produced by `canvasMarkdown`, returning the updated table's Markdown,
 * the plain `lookupText` to pass to Slack's `canvases.sections.lookup`, and which matching table (0-based
 * among tables containing `lookupText`) it belongs to so `canvases.edit` replaces that exact table section.
 */
export function editMarkdownTable(
  document: string,
  options: {
    readonly action: TableRowAction;
    readonly match: string;
    readonly row?: string | undefined;
    readonly index?: number | undefined;
    readonly expected?: string | undefined;
  },
): { readonly tableMarkdown: string; readonly tableIndex: number; readonly lookupText: string } {
  const lines = document.split("\n");
  const tables: string[][] = [];
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i] ?? "";
    const sep = lines[i + 1] ?? "";
    if (!TABLE_LINE.test(head.trim()) || !TABLE_SEPARATOR.test(sep.trim())) continue;
    const rows = [head.trim(), sep.trim()];
    i += 2;
    while (i < lines.length && TABLE_LINE.test((lines[i] ?? "").trim())) {
      rows.push((lines[i] as string).trim());
      i++;
    }
    i--;
    tables.push(rows);
  }

  const plainMatch = markdownLookupText(options.match);
  const matches: { tableIdx: number; rowIdx: number }[] = [];
  for (let tableIdx = 0; tableIdx < tables.length; tableIdx++) {
    const rows = tables[tableIdx] as string[];
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
      if (rowIdx === 1) continue;
      if (options.action !== "table_row_insert_after" && rowIdx === 0) continue;
      const row = rows[rowIdx] as string;
      const plainCells = splitTableCells(row).map(canvasPlainText);
      if (rowMatchesQuery(row, plainCells, options.match, plainMatch)) {
        matches.push({ tableIdx, rowIdx });
      }
    }
  }

  if (matches.length === 0) {
    throw new Error(`no table row contains "${options.match}": read the canvas with canvas_read`);
  }
  if (matches.length > 1 && options.index === undefined) {
    throw new Error(
      `${matches.length} table rows contain "${options.match}": give text only one row has, or pass section.index (1 to ${matches.length})`,
    );
  }
  const pick = (options.index ?? 1) - 1;
  if (pick < 0 || pick >= matches.length) {
    throw new Error(
      `only ${matches.length} ${matches.length === 1 ? "table row contains" : "table rows contain"} "${options.match}", so section.index ${options.index} is out of range`,
    );
  }
  const chosen = matches[pick] as (typeof matches)[number];
  const updated = [...(tables[chosen.tableIdx] as string[])];
  const currentRow = updated[chosen.rowIdx] as string;
  if (options.expected !== undefined) {
    const exp = options.expected.trim();
    const plainExp = markdownLookupText(exp);
    const currentPlainCells = splitTableCells(currentRow).map(canvasPlainText);
    const matchesPlain =
      exp === plainExp &&
      plainExp !== "" &&
      (currentPlainCells.some((cell) => cell.includes(plainExp)) ||
        currentPlainCells.join(" ").includes(plainExp));
    if (!currentRow.includes(exp) && !matchesPlain) {
      throw new Error(
        "the table row changed since you read it (expected text was not found); read the canvas again with canvas_read",
      );
    }
  }

  const lookupText = chooseTableLookupText(tables, chosen.tableIdx, currentRow, options.match, plainMatch);
  let tableIndex = 0;
  for (let t = 0; t < chosen.tableIdx; t++) {
    if (tableHasPlainText(tables[t] as string[], lookupText)) tableIndex++;
  }

  if (options.action === "table_row_delete") {
    updated.splice(chosen.rowIdx, 1);
  } else {
    const nextRow = (options.row ?? "").trim();
    if (!nextRow || nextRow.includes("\n") || !TABLE_LINE.test(nextRow)) {
      throw new Error("pass one Markdown table row in markdown, such as | Column 1 | Column 2 |");
    }
    if (options.action === "table_row_replace") updated[chosen.rowIdx] = nextRow;
    else updated.splice(chosen.rowIdx + 1, 0, nextRow);
  }
  return { tableMarkdown: updated.join("\n"), tableIndex, lookupText };
}
