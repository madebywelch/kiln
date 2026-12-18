import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import canvasCreate from "../agent/tools/canvas_create.ts";
import canvasEdit from "../agent/tools/canvas_edit.ts";
import canvasList from "../agent/tools/canvas_list.ts";
import canvasRead from "../agent/tools/canvas_read.ts";

interface Call {
  method: string;
  body: Record<string, unknown>;
  authorization?: string | null;
}
let calls: Call[];
let replies: Record<string, (body: Record<string, unknown>) => Record<string, unknown>>;
let files: Record<string, string>;

/** A request body as Slack gets it, with nested arguments (sent as JSON strings) parsed back. */
function parseBody(init?: RequestInit): Record<string, unknown> {
  const raw =
    typeof init?.body === "string"
      ? init.body
      : init?.body instanceof URLSearchParams
        ? init.body.toString()
        : "";
  let fields: Record<string, unknown>;
  try {
    fields = JSON.parse(raw);
  } catch {
    fields = Object.fromEntries(new URLSearchParams(raw));
  }
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => {
      if (typeof value !== "string" || !/^[[{]/.test(value)) return [key, value];
      try {
        return [key, JSON.parse(value)];
      } catch {
        return [key, value];
      }
    }),
  );
}

beforeEach(() => {
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  calls = [];
  replies = {};
  files = {};
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "files.slack.com") {
      calls.push({
        method: "download",
        body: {},
        authorization: new Headers(init?.headers).get("authorization"),
      });
      const html = files[url.pathname];
      return html === undefined ? new Response("no", { status: 404 }) : new Response(html, { status: 200 });
    }
    const method = url.pathname.replace(/^\/api\//, "");
    const body = parseBody(init);
    calls.push({ method, body });
    return Response.json(replies[method]?.(body) ?? { ok: true });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const ctx = {
  channel: { kind: "slack", metadata: { channelId: "C0123", threadTs: "1700000000.000100", teamId: "T1" } },
} as never;
const offSlack = { channel: { kind: "eve", metadata: {} } } as never;

type Executable = {
  execute: (input: never, ctx: never) => unknown;
  inputSchema: { safeParse: (v: unknown) => { success: boolean } };
};
const run = (tool: unknown, input: unknown, context: never = ctx) =>
  Promise.resolve((tool as Executable).execute(input as never, context));
const accepts = (tool: unknown, input: unknown) => (tool as Executable).inputSchema.safeParse(input).success;
const callsTo = (method: string) => calls.filter((call) => call.method === method);

describe("canvas_create", () => {
  it("creates the canvas as a tab in this conversation and returns its link", async () => {
    replies["canvases.create"] = () => ({ ok: true, canvas_id: "F0CANVAS01" });
    replies["files.info"] = () => ({
      ok: true,
      file: { permalink: "https://acme.slack.com/docs/T1/F0CANVAS01" },
    });
    const out = await run(canvasCreate, { title: "Launch plan", markdown: "# Goals\n\n- Ship" });
    expect(callsTo("canvases.create")[0]?.body).toMatchObject({
      title: "Launch plan",
      document_content: { type: "markdown", markdown: "# Goals\n\n- Ship" },
      channel_id: "C0123",
    });
    expect(out).toEqual({
      canvas: "F0CANVAS01",
      title: "Launch plan",
      channel: "C0123",
      link: "https://acme.slack.com/docs/T1/F0CANVAS01",
      tab: true,
    });
  });

  it("shares it with the channel when Slack couldn't add the tab", async () => {
    replies["canvases.create"] = () => ({
      ok: true,
      canvas_id: "F0CANVAS01",
      warning: "failed_adding_canvas_to_tab",
      response_metadata: { warnings: ["failed_adding_canvas_to_tab"] },
    });
    const out = await run(canvasCreate, { title: "Plan", markdown: "x", channel_id: "C0999" });
    expect(callsTo("canvases.access.set")[0]?.body).toMatchObject({
      canvas_id: "F0CANVAS01",
      access_level: "write",
      channel_ids: ["C0999"],
    });
    expect(out).toMatchObject({ tab: false, channel: "C0999" });
  });

  it("says what to fix when Slack refuses", async () => {
    replies["canvases.create"] = () => ({ ok: false, error: "missing_scope" });
    await expect(run(canvasCreate, { title: "Plan", markdown: "x" })).rejects.toThrow(/canvases:write/);
    replies["canvases.create"] = () => ({
      ok: false,
      error: "canvas_creation_failed",
      detail: "Unsupported list inside block quote",
    });
    await expect(run(canvasCreate, { title: "Plan", markdown: "> - x" })).rejects.toThrow(
      /Unsupported list inside block quote/,
    );
    replies["canvases.create"] = () => ({ ok: false, error: "free_team_canvas_tab_already_exists" });
    await expect(run(canvasCreate, { title: "Plan", markdown: "x" })).rejects.toThrow(/canvas_list/);
  });

  it("needs a channel outside Slack", async () => {
    await expect(run(canvasCreate, { title: "Plan", markdown: "x" }, offSlack)).rejects.toThrow(/channel_id/);
  });
});

describe("canvas_edit", () => {
  it("replaces the whole canvas, taking a link for its ID", async () => {
    const out = await run(canvasEdit, {
      canvas: "https://acme.slack.com/docs/T1/F0CANVAS01",
      action: "replace",
      markdown: "# New frame",
    });
    expect(callsTo("canvases.sections.lookup")).toEqual([]);
    expect(callsTo("canvases.edit")[0]?.body).toMatchObject({
      canvas_id: "F0CANVAS01",
      changes: [{ operation: "replace", document_content: { type: "markdown", markdown: "# New frame" } }],
    });
    expect(out).toEqual({ canvas: "F0CANVAS01", done: "replaced the whole canvas" });
  });

  it("finds the one section a change is about", async () => {
    replies["canvases.sections.lookup"] = () => ({ ok: true, sections: [{ id: "temp:C:abc" }] });
    await run(canvasEdit, {
      canvas: "F0CANVAS01",
      action: "insert_after",
      section: { text: "Risks", type: "h2" },
      markdown: "- Snow melts",
    });
    expect(callsTo("canvases.sections.lookup")[0]?.body).toMatchObject({
      canvas_id: "F0CANVAS01",
      criteria: { contains_text: "Risks", section_types: ["h2"] },
    });
    expect(callsTo("canvases.edit")[0]?.body).toMatchObject({
      changes: [{ operation: "insert_after", section_id: "temp:C:abc" }],
    });
  });

  it("refuses to guess between sections, or when none matches", async () => {
    replies["canvases.sections.lookup"] = () => ({ ok: true, sections: [{ id: "a" }, { id: "b" }] });
    await expect(
      run(canvasEdit, { canvas: "F0CANVAS01", action: "delete", section: { text: "TODO" } }),
    ).rejects.toThrow(/2 sections contain "TODO"/);
    replies["canvases.sections.lookup"] = () => ({ ok: true, sections: [] });
    await expect(
      run(canvasEdit, { canvas: "F0CANVAS01", action: "delete", section: { text: "TODO" } }),
    ).rejects.toThrow(/canvas_read/);
    expect(callsTo("canvases.edit")).toEqual([]);
  });

  it("renames, appends, and prepends with Slack's operations", async () => {
    await run(canvasEdit, { canvas: "F0CANVAS01", action: "rename", title: "Launch plan v2" });
    await run(canvasEdit, { canvas: "F0CANVAS01", action: "append", markdown: "Done." });
    await run(canvasEdit, { canvas: "F0CANVAS01", action: "prepend", markdown: "Draft." });
    expect(callsTo("canvases.edit").map((call) => call.body.changes)).toEqual([
      [{ operation: "rename", title_content: { type: "markdown", markdown: "Launch plan v2" } }],
      [{ operation: "insert_at_end", document_content: { type: "markdown", markdown: "Done." } }],
      [{ operation: "insert_at_start", document_content: { type: "markdown", markdown: "Draft." } }],
    ]);
  });

  it("takes only inputs that make one change", () => {
    expect(accepts(canvasEdit, { canvas: "F0CANVAS01", action: "replace", markdown: "x" })).toBe(true);
    expect(accepts(canvasEdit, { canvas: "F0CANVAS01", action: "replace" })).toBe(false);
    expect(accepts(canvasEdit, { canvas: "F0CANVAS01", action: "delete" })).toBe(false);
    expect(
      accepts(canvasEdit, { canvas: "F0CANVAS01", action: "append", markdown: "x", section: { text: "a" } }),
    ).toBe(false);
    expect(accepts(canvasEdit, { canvas: "F0CANVAS01", action: "rename" })).toBe(false);
    expect(accepts(canvasEdit, { canvas: "F0CANVAS01", action: "rename", title: "x", markdown: "y" })).toBe(
      false,
    );
  });

  it("names what it takes when the canvas isn't one", async () => {
    await expect(run(canvasEdit, { canvas: "roadmap", action: "append", markdown: "x" })).rejects.toThrow(
      /pass its ID, such as F0123ABCD, or a link/,
    );
  });

  it("says when someone else is editing", async () => {
    replies["canvases.edit"] = () => ({ ok: false, error: "canvas_editing_locked" });
    await expect(run(canvasEdit, { canvas: "F0CANVAS01", action: "append", markdown: "x" })).rejects.toThrow(
      /try again/,
    );
  });

  it("picks a duplicate section by 1-based section.index", async () => {
    replies["canvases.sections.lookup"] = () => ({ ok: true, sections: [{ id: "a" }, { id: "b" }] });
    await run(canvasEdit, {
      canvas: "F0CANVAS01",
      action: "delete",
      section: { text: "TODO", index: 2 },
    });
    expect(callsTo("canvases.edit")[0]?.body).toMatchObject({
      changes: [{ operation: "delete", section_id: "b" }],
    });
    await expect(
      run(canvasEdit, { canvas: "F0CANVAS01", action: "delete", section: { text: "TODO", index: 3 } }),
    ).rejects.toThrow(/out of range/);
  });

  it("guards replace and delete with expected (compare-and-swap)", async () => {
    replies["files.info"] = () => ({
      ok: true,
      file: { title: "Roadmap", url_private_download: "https://files.slack.com/files-pri/T1-F0/canvas" },
    });
    files["/files-pri/T1-F0/canvas"] = "<p>Current text</p>";
    replies["canvases.sections.lookup"] = () => ({ ok: true, sections: [{ id: "s1" }] });
    await expect(
      run(canvasEdit, {
        canvas: "F0CANVAS01",
        action: "replace",
        section: { text: "Current" },
        expected: "Stale text",
        markdown: "Updated",
      }),
    ).rejects.toThrow(/changed since you read it/);
    expect(callsTo("canvases.edit")).toEqual([]);

    await run(canvasEdit, {
      canvas: "F0CANVAS01",
      action: "replace",
      section: { text: "Current" },
      expected: "Current text",
      markdown: "Updated",
    });
    expect(callsTo("canvases.edit")).toHaveLength(1);
  });

  it("edits a single table row against the fresh canvas without clobbering concurrent rows", async () => {
    replies["files.info"] = () => ({
      ok: true,
      file: { title: "Roadmap", url_private_download: "https://files.slack.com/files-pri/T1-F0/table" },
    });
    files["/files-pri/T1-F0/table"] =
      "<table><tr><th>Item</th><th>Status</th></tr><tr><td>Email</td><td>Updated by turn A</td></tr><tr><td>Sandbox</td><td>Pending</td></tr></table>";
    replies["canvases.sections.lookup"] = () => ({ ok: true, sections: [{ id: "tbl1" }] });
    const out = await run(canvasEdit, {
      canvas: "F0CANVAS01",
      action: "table_row_replace",
      section: { text: "Sandbox" },
      expected: "| Sandbox | Pending |",
      markdown: "| Sandbox | Shipped |",
    });
    expect(out).toEqual({ canvas: "F0CANVAS01", done: "table_row_replace", section: "Sandbox" });
    expect(callsTo("canvases.edit")[0]?.body).toMatchObject({
      canvas_id: "F0CANVAS01",
      changes: [
        {
          operation: "replace",
          section_id: "tbl1",
          document_content: {
            type: "markdown",
            markdown: [
              "| Item | Status |",
              "| --- | --- |",
              "| Email | Updated by turn A |",
              "| Sandbox | Shipped |",
            ].join("\n"),
          },
        },
      ],
    });
  });

  it("looks up linked table rows and regular sections using plain rendered text", async () => {
    replies["files.info"] = () => ({
      ok: true,
      file: { title: "Roadmap", url_private_download: "https://files.slack.com/files-pri/T1-F0/links" },
    });
    files["/files-pri/T1-F0/links"] =
      '<table><tr><th>Date</th><th>Update</th></tr><tr><td>Dec 14</td><td>Done so far: <a href="https://github.com/acme/web/pull/1485">PR #1485</a></td></tr></table>';
    replies["canvases.sections.lookup"] = (body) => {
      const criteria = body.criteria as { contains_text?: string };
      return {
        ok: true,
        sections: criteria.contains_text === "Done so far: PR #1485" ? [{ id: "tbl-links" }] : [],
      };
    };

    await run(canvasEdit, {
      canvas: "F0CANVAS01",
      action: "table_row_replace",
      section: { text: "Done so far: [PR #1485]" },
      expected: "Done so far: [PR #1485]",
      markdown: "| Dec 14 | Shipped [PR #1485](https://github.com/acme/web/pull/1485) |",
    });
    expect(callsTo("canvases.sections.lookup")[0]?.body).toMatchObject({
      criteria: { contains_text: "Done so far: PR #1485", section_types: ["table"] },
    });
    expect(callsTo("canvases.edit")[0]?.body).toMatchObject({
      changes: [{ operation: "replace", section_id: "tbl-links" }],
    });

    calls = [];
    replies["canvases.sections.lookup"] = (body) => {
      const criteria = body.criteria as { contains_text?: string };
      return {
        ok: true,
        sections: criteria.contains_text === "Done so far: PR #1485" ? [{ id: "sec-1" }] : [],
      };
    };
    await run(canvasEdit, {
      canvas: "F0CANVAS01",
      action: "replace",
      section: { text: "Done so far: [PR #1485]" },
      markdown: "Shipped",
    });
    expect(
      callsTo("canvases.sections.lookup").map(
        (c) => (c.body.criteria as { contains_text: string }).contains_text,
      ),
    ).toEqual(["Done so far: [PR #1485]", "Done so far: PR #1485"]);
    expect(callsTo("canvases.edit")[0]?.body).toMatchObject({
      changes: [{ operation: "replace", section_id: "sec-1" }],
    });
  });
});

describe("canvas_read", () => {
  it("downloads the canvas with the bot token and returns it as Markdown", async () => {
    replies["files.info"] = () => ({
      ok: true,
      file: {
        title: "Launch plan",
        permalink: "https://acme.slack.com/docs/T1/F0CANVAS01",
        url_private_download: "https://files.slack.com/files-pri/T1-F0CANVAS01/download/canvas",
      },
    });
    files["/files-pri/T1-F0CANVAS01/download/canvas"] = "<h1>Goals</h1><ul><li>Ship</li></ul>";
    const out = await run(canvasRead, { canvas: "F0CANVAS01" });
    expect(callsTo("download")[0]?.authorization).toBe("Bearer xoxb-test");
    expect(out).toEqual({
      canvas: "F0CANVAS01",
      title: "Launch plan",
      link: "https://acme.slack.com/docs/T1/F0CANVAS01",
      markdown: "# Goals\n\n- Ship",
    });
  });

  it("never sends the token anywhere but Slack", async () => {
    replies["files.info"] = () => ({ ok: true, file: { url_private: "https://evil.example/canvas" } });
    await expect(run(canvasRead, { canvas: "F0CANVAS01" })).rejects.toThrow(/not a Slack file URL/);
    expect(callsTo("download")).toEqual([]);
  });

  it("paginates a long canvas with offset, limit, next, and negative offset from the end", async () => {
    replies["files.info"] = () => ({
      ok: true,
      file: { title: "Big", url_private: "https://files.slack.com/files-pri/T1-F0BIG/canvas" },
    });
    const full = `${"word ".repeat(15_000)}TAIL-MARKER`;
    files["/files-pri/T1-F0BIG/canvas"] = `<p>${full}</p>`;

    const first = (await run(canvasRead, { canvas: "F0CANVAS01" })) as {
      markdown: string;
      chars: number;
      offset: number;
      next?: number;
    };
    expect(first.chars).toBe(full.length);
    expect(first.offset).toBe(0);
    expect(first.next).toBe(60_000);
    expect(first.markdown).toMatch(/\[characters 0 to 60000 of \d+; read on with offset 60000\]$/);

    const rest = (await run(canvasRead, { canvas: "F0CANVAS01", offset: first.next })) as {
      markdown: string;
      chars: number;
      offset: number;
      next?: number;
    };
    expect(rest.offset).toBe(60_000);
    expect(rest.next).toBeUndefined();
    expect(rest.markdown).toContain("TAIL-MARKER");
    expect(rest.markdown).toMatch(/\[characters 60000 to \d+ of \d+\]$/);

    const tail = (await run(canvasRead, { canvas: "F0CANVAS01", offset: -100, limit: 100 })) as {
      markdown: string;
      chars: number;
      offset: number;
      next?: number;
    };
    expect(tail.offset).toBe(full.length - 100);
    expect(tail.next).toBeUndefined();
    expect(tail.markdown).toContain("TAIL-MARKER");
  });
});

describe("canvas_list", () => {
  it("lists the conversation's tabbed canvases and the canvases shared in it", async () => {
    replies["conversations.info"] = () => ({
      ok: true,
      channel: {
        properties: {
          canvas: { file_id: "F0CHANNEL1" },
          tabs: [{ type: "canvas", data: { file_id: "F0TABBED22" } }],
        },
      },
    });
    replies["files.list"] = () => ({
      ok: true,
      files: [
        {
          id: "F0CHANNEL1",
          title: "Channel notes",
          filetype: "quip",
          permalink: "https://acme.slack.com/docs/T1/F0CHANNEL1",
        },
        { id: "F0SHARED33", title: "Spec", filetype: "quip" },
        { id: "F0IMAGE444", title: "screenshot.png", filetype: "png" },
      ],
    });
    replies["files.info"] = () => ({ ok: true, file: { id: "F0TABBED22", title: "Roadmap" } });
    const out = await run(canvasList, {});
    expect(callsTo("files.list")[0]?.body).toMatchObject({ channel: "C0123" });
    expect(out).toEqual({
      channel: "C0123",
      canvases: [
        {
          canvas: "F0CHANNEL1",
          title: "Channel notes",
          tab: true,
          link: "https://acme.slack.com/docs/T1/F0CHANNEL1",
        },
        { canvas: "F0TABBED22", title: "Roadmap", tab: true },
        { canvas: "F0SHARED33", title: "Spec", tab: false },
      ],
    });
  });

  it("still lists the tabs when Slack won't list the channel's files", async () => {
    replies["conversations.info"] = () => ({
      ok: true,
      channel: { properties: { canvas: { file_id: "F0CHANNEL1" } } },
    });
    replies["files.list"] = () => ({ ok: false, error: "missing_scope" });
    replies["files.info"] = () => ({ ok: false, error: "file_not_found" });
    expect(await run(canvasList, {})).toEqual({
      channel: "C0123",
      canvases: [{ canvas: "F0CHANNEL1", tab: true }],
    });
  });
});
