import { describe, expect, it } from "vitest";
import {
  canvasId,
  canvasIdsIn,
  canvasMarkdown,
  canvasMentioned,
  canvasPlainText,
  editMarkdownTable,
  isCanvasFile,
  markdownLookupText,
  sliceCanvasMarkdown,
} from "../lib/canvas.ts";

describe("naming a canvas", () => {
  it("takes an ID or a link to one", () => {
    expect(canvasId("F0123ABCD")).toBe("F0123ABCD");
    expect(canvasId(" https://acme.slack.com/docs/T0123ABC/F0456DEFG ")).toBe("F0456DEFG");
    expect(canvasId("https://acme.slack.com/archives/C0123/p1700000000000100")).toBeUndefined();
    expect(canvasId("roadmap")).toBeUndefined();
  });

  it("finds the canvas behind a mention typed into one, and nothing else", () => {
    expect(canvasMentioned("<@U0BOT1234> was mentioned in a canvas", "C0CANVAS01")).toEqual({
      canvas: "F0CANVAS01",
      app: "U0BOT1234",
    });
    expect(canvasMentioned(" <@U0BOT1234> was mentioned in a canvas\n", "C0CANVAS01")?.canvas).toBe(
      "F0CANVAS01",
    );
    expect(canvasMentioned("<@U0BOT1234> was mentioned in a canvas", "D0CANVAS01")).toBeUndefined();
    expect(canvasMentioned("<@U0BOT1234> was mentioned in a canvas, see?", "C0CANVAS01")).toBeUndefined();
    expect(canvasMentioned("<@U0BOT1234> can you read the canvas?", "C0CANVAS01")).toBeUndefined();
    expect(canvasMentioned("<@U0BOT1234|bot> was mentioned in a canvas", "C0CANVAS01")).toBeUndefined();
  });

  it("tells a canvas from other files", () => {
    expect(isCanvasFile({ filetype: "quip", mimetype: "application/vnd.slack-docs" })).toBe(true);
    expect(isCanvasFile({ filetype: "canvas" })).toBe(true);
    expect(isCanvasFile({ filetype: "png", mimetype: "image/png" })).toBe(false);
  });

  it("finds the canvases in a channel's properties, wherever Slack keeps them", () => {
    expect(
      canvasIdsIn({
        canvas: { file_id: "F0CHANNEL1", is_empty: false },
        tabs: [
          { id: "Ct01", type: "canvas", data: { file_id: "F0TABBED22" } },
          { id: "Ct02", type: "files" },
          { id: "Ct03", type: "canvas", data: { file_id: "F0CHANNEL1" } },
        ],
      }),
    ).toEqual(["F0CHANNEL1", "F0TABBED22"]);
    expect(canvasIdsIn(undefined)).toEqual([]);
  });
});

describe("reading a canvas back as Markdown", () => {
  it("keeps headings, paragraphs, inline styles, and links", () => {
    const html = `<html><head><title>x</title><style>p{}</style></head><body>
      <h1 id="temp:C:1">Launch plan</h1>
      <p id="temp:C:2">Ship <b>Friday</b>, <i>maybe</i> <del>Thursday</del>. See <a href="https://acme.example/spec?a=1&amp;b=2">the spec</a>.</p>
      <h2>Risks &amp; owners</h2>
      <h4>Small heading</h4>
    </body></html>`;
    expect(canvasMarkdown(html)).toBe(
      [
        "# Launch plan",
        "",
        "Ship **Friday**, _maybe_ ~~Thursday~~. See [the spec](https://acme.example/spec?a=1&b=2).",
        "",
        "## Risks & owners",
        "",
        "### Small heading",
      ].join("\n"),
    );
  });

  it("keeps bulleted, numbered, nested, and checklist items", () => {
    const html = `<ul><li>One</li><li>Two<ul><li>Two a</li></ul></li></ul>
      <ol><li>First</li><li><p>Second</p></li></ol>
      <ul data-section-style="7"><li class="checked">Done</li><li>Not yet</li></ul>
      <p>After</p>`;
    expect(canvasMarkdown(html)).toBe(
      [
        "- One",
        "- Two",
        "  - Two a",
        "",
        "1. First",
        "2. Second",
        "",
        "- [x] Done",
        "- [ ] Not yet",
        "",
        "After",
      ].join("\n"),
    );
  });

  it("keeps tables, quotes, and code", () => {
    const html = `<table><tr><th>Who</th><th>What</th></tr><tr><td>Ana</td><td>a | b<br>c</td></tr><tr><td>Bo</td></tr></table>
      <blockquote><p>Quoted line</p><p>Second</p></blockquote>
      <pre><code>const x = 1;
if (x &lt; 2) go();</code></pre>
      <p class="prettyprint">npm  test</p><p class="prettyprint">npm run build</p>
      <p>Use <code>pnpm check</code>.</p>`;
    expect(canvasMarkdown(html)).toBe(
      [
        "| Who | What |",
        "| --- | --- |",
        "| Ana | a \\| b<br>c |",
        "| Bo |  |",
        "",
        "> Quoted line",
        ">",
        "> Second",
        "",
        "```",
        "const x = 1;",
        "if (x < 2) go();",
        "```",
        "",
        "```",
        "npm  test",
        "npm run build",
        "```",
        "",
        "Use `pnpm check`.",
      ].join("\n"),
    );
  });

  it("reads a mention of a person back as the Markdown that writes one, so an edit keeps it", () => {
    expect(canvasMarkdown("<p><a>@U0BOT1234</a> can you read this line?</p>")).toBe(
      "![](@U0BOT1234) can you read this line?",
    );
    expect(canvasMarkdown("<p>[@W0ENTERP1] and [@U0BOT1234]</p>")).toBe(
      "![](@W0ENTERP1) and ![](@U0BOT1234)",
    );
    expect(canvasMarkdown("<p>[@ana] and [@U0BOT1234](https://acme.example)</p>")).toBe(
      "[@ana] and [@U0BOT1234](https://acme.example)",
    );
  });

  it("keeps the text of markup it doesn't know, and survives broken HTML", () => {
    expect(canvasMarkdown(`<p>Hi <span class="x">there</span> <control><img src="x">@ana</control>`)).toBe(
      "Hi there @ana",
    );
    expect(canvasMarkdown("<p>unclosed <b>bold")).toBe("unclosed **bold");
    expect(canvasMarkdown("")).toBe("");
  });
});

describe("editing one row of a Markdown table", () => {
  const doc = [
    "## Now",
    "",
    "| Item | Status |",
    "| --- | --- |",
    "| Email | Pending |",
    "| Sandbox | In progress |",
    "",
    "## Later",
    "",
    "| Item | Status |",
    "| --- | --- |",
    "| Email | Backlog |",
  ].join("\n");

  it("replaces, inserts after, and deletes a single row without touching others", () => {
    expect(
      editMarkdownTable(doc, {
        action: "table_row_replace",
        match: "Sandbox",
        row: "| Sandbox | Shipped |",
      }),
    ).toEqual({
      tableIndex: 0,
      lookupText: "Sandbox",
      tableMarkdown: [
        "| Item | Status |",
        "| --- | --- |",
        "| Email | Pending |",
        "| Sandbox | Shipped |",
      ].join("\n"),
    });

    expect(
      editMarkdownTable(doc, {
        action: "table_row_insert_after",
        match: "Sandbox",
        row: "| Search | Queued |",
      }).tableMarkdown,
    ).toContain("| Sandbox | In progress |\n| Search | Queued |");

    expect(
      editMarkdownTable(doc, {
        action: "table_row_delete",
        match: "Sandbox",
      }).tableMarkdown,
    ).toBe("| Item | Status |\n| --- | --- |\n| Email | Pending |");
  });

  it("picks a duplicate row by 1-based index and returns the matching table index", () => {
    expect(() =>
      editMarkdownTable(doc, {
        action: "table_row_replace",
        match: "Email",
        row: "| Email | Done |",
      }),
    ).toThrow(/2 table rows contain "Email"/);

    expect(
      editMarkdownTable(doc, {
        action: "table_row_replace",
        match: "Email",
        index: 2,
        row: "| Email | Done |",
      }),
    ).toEqual({
      tableIndex: 1,
      lookupText: "Email",
      tableMarkdown: "| Item | Status |\n| --- | --- |\n| Email | Done |",
    });
  });

  it("refuses a stale row when expected no longer matches", () => {
    expect(() =>
      editMarkdownTable(doc, {
        action: "table_row_replace",
        match: "Sandbox",
        expected: "| Sandbox | Queued |",
        row: "| Sandbox | Shipped |",
      }),
    ).toThrow(/changed since you read it/);
  });

  it("normalizes Markdown link and formatting syntax for lookup while keeping literal brackets", () => {
    const linked = [
      "| Date | Notes |",
      "| --- | --- |",
      "| Dec 14 | Done so far: [PR #1485](https://github.com/acme/web/pull/1485) and **tests** |",
      "| Dec 15 | [WIP] Launch prep |",
    ].join("\n");

    expect(
      editMarkdownTable(linked, {
        action: "table_row_replace",
        match: "Done so far: [PR #1485]",
        expected: "Done so far: [PR #1485]",
        row: "| Dec 14 | Shipped [PR #1485](https://github.com/acme/web/pull/1485) |",
      }),
    ).toMatchObject({
      tableIndex: 0,
      lookupText: "Done so far: PR #1485",
    });

    expect(
      editMarkdownTable(linked, {
        action: "table_row_replace",
        match: "Done so far: PR #1485",
        expected: "Done so far: PR #1485",
        row: "| Dec 14 | Shipped |",
      }),
    ).toMatchObject({
      tableIndex: 0,
      lookupText: "Done so far: PR #1485",
    });

    expect(() =>
      editMarkdownTable(linked, {
        action: "table_row_replace",
        match: "Done so far: [PR #1485]",
        expected: "[PR #1485](https://github.com/acme/web/pull/9999)",
        row: "| Dec 14 | Shipped |",
      }),
    ).toThrow(/changed since you read it/);

    expect(
      editMarkdownTable(linked, {
        action: "table_row_replace",
        match: "[WIP] Launch",
        row: "| Dec 15 | Ready |",
      }),
    ).toMatchObject({
      tableIndex: 0,
      lookupText: "[WIP] Launch",
    });

    expect(
      editMarkdownTable(linked, {
        action: "table_row_replace",
        match: "| Dec 14 | Done so far: [PR #1485]",
        row: "| Dec 14 | Shipped |",
      }),
    ).toMatchObject({
      tableIndex: 0,
      lookupText: "Done so far: PR #1485 and tests",
    });
  });

  it("counts tables containing the plain lookupText so tableIndex stays aligned with Slack", () => {
    const twoTables = [
      "| Item | Link |",
      "| --- | --- |",
      "| First | [PR #1485](https://github.com/acme/web/pull/1485) |",
      "",
      "| Item | Link |",
      "| --- | --- |",
      "| Second | [PR #1485](https://github.com/acme/web/pull/1485) |",
    ].join("\n");

    expect(
      editMarkdownTable(twoTables, {
        action: "table_row_replace",
        match: "[PR #1485]",
        index: 2,
        row: "| Second | Merged |",
      }),
    ).toEqual({
      tableIndex: 1,
      lookupText: "PR #1485",
      tableMarkdown: "| Item | Link |\n| --- | --- |\n| Second | Merged |",
    });
  });
});

describe("canvasPlainText and markdownLookupText", () => {
  it("strips inline Markdown while preserving snake_case identifiers", () => {
    expect(
      canvasPlainText(
        "![](@U0BOT1234) See [PR #1485](https://acme.example/1485) for **foo_bar_baz**, _maybe_, ~~old~~, `pnpm check`, a \\| b<br>next",
      ),
    ).toBe("See PR #1485 for foo_bar_baz, maybe, old, pnpm check, a | b\nnext");
    expect(markdownLookupText("Done so far: [PR #1485]")).toBe("Done so far: PR #1485");
  });
});

describe("sliceCanvasMarkdown", () => {
  it("returns raw markdown when the whole canvas fits, and paginates with offset and negative offset", () => {
    expect(sliceCanvasMarkdown("short")).toEqual({ markdown: "short" });
    expect(sliceCanvasMarkdown("abcdefghij", { offset: 0, limit: 4 })).toEqual({
      markdown: "abcd\n[characters 0 to 4 of 10; read on with offset 4]",
      chars: 10,
      offset: 0,
      next: 4,
    });
    expect(sliceCanvasMarkdown("abcdefghij", { offset: 4, limit: 6 })).toEqual({
      markdown: "efghij\n[characters 4 to 10 of 10]",
      chars: 10,
      offset: 4,
    });
    expect(sliceCanvasMarkdown("abcdefghij", { offset: -3 })).toEqual({
      markdown: "hij\n[characters 7 to 10 of 10]",
      chars: 10,
      offset: 7,
    });
  });
});
