import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drive } from "../agent/lib/drive.ts";
import {
  conversationContext,
  conversationLabel,
  markdownToMrkdwn,
  normalizeSlackBlocks,
  reportsTo,
  reportThread,
  slackTarget,
  unescapeSlackNewlines,
} from "../agent/lib/slack.ts";
import driveShare from "../agent/tools/drive_share.ts";
import { buildRequestSecret } from "../agent/tools/request_secret.ts";
import slackEdit from "../agent/tools/slack_edit.ts";
import slackHistory from "../agent/tools/slack_history.ts";
import slackPost from "../agent/tools/slack_post.ts";
import slackReact from "../agent/tools/slack_react.ts";
import slackUpload from "../agent/tools/slack_upload.ts";
import { writeFile } from "../lib/drive.ts";

interface Call {
  method: string;
  body: Record<string, string>;
  raw: unknown;
}
let calls: Call[];
let replies: Record<string, (body: Record<string, string>) => Record<string, unknown>>;

function parseBody(init?: RequestInit): Record<string, string> {
  const body = init?.body;
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return Object.fromEntries(new URLSearchParams(body));
    }
  }
  if (body instanceof URLSearchParams) return Object.fromEntries(body);
  return {};
}

beforeEach(() => {
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  calls = [];
  replies = {};
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "files.example") {
      calls.push({ method: "upload", body: {}, raw: init?.body });
      return new Response("OK", { status: 200 });
    }
    const method = url.pathname.replace(/^\/api\//, "");
    const body = parseBody(init);
    calls.push({ method, body, raw: init?.body });
    const reply = replies[method]?.(body) ?? { ok: true };
    return Response.json(reply);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const ctx = {
  channel: { kind: "slack", metadata: { channelId: "C0123", threadTs: "1700000000.000100", teamId: "T1" } },
} as never;
const offSlack = { channel: { kind: "eve", metadata: {} } } as never;

type Executable = { execute: (input: never, ctx: never) => unknown };
const run = (tool: unknown, input: unknown, context: never = ctx) =>
  Promise.resolve((tool as Executable).execute(input as never, context));

describe("slack_react", () => {
  it("reacts in the current channel and strips colons", async () => {
    await run(slackReact, { emoji: ":eyes:", message_ts: "1700000000.000200" });
    expect(calls).toEqual([
      expect.objectContaining({
        method: "reactions.add",
        body: expect.objectContaining({ channel: "C0123", timestamp: "1700000000.000200", name: "eyes" }),
      }),
    ]);
  });

  it("treats an existing reaction as done and surfaces other errors", async () => {
    replies["reactions.add"] = () => ({ ok: false, error: "already_reacted" });
    await expect(run(slackReact, { emoji: "eyes", message_ts: "1" })).resolves.toEqual({ reacted: "eyes" });
    replies["reactions.add"] = () => ({ ok: false, error: "invalid_name" });
    await expect(run(slackReact, { emoji: "nope", message_ts: "1" })).rejects.toThrow(/invalid_name/);
  });

  it("needs a channel outside Slack", async () => {
    await expect(run(slackReact, { emoji: "eyes", message_ts: "1" }, offSlack)).rejects.toThrow(/channel_id/);
  });
});

describe("slack_post", () => {
  it("posts top-level in the channel as markdown and ends the turn by default", async () => {
    replies["chat.postMessage"] = () => ({ ok: true, ts: "1700000000.000300" });
    const out = await run(slackPost, { text: "**Shipped.**", final: true });
    expect(out).toEqual({ channel: "C0123", ts: "1700000000.000300", endsTurn: true });
    const body = calls[0]?.body ?? {};
    expect(body.thread_ts).toBeUndefined();
    expect(JSON.parse(String(body.blocks))).toEqual([{ type: "markdown", text: "**Shipped.**" }]);
    expect((slackPost as unknown as { endsTurn: (o: unknown) => boolean }).endsTurn(out)).toBe(true);
  });

  it("posts into a thread and can keep the turn going", async () => {
    replies["chat.postMessage"] = () => ({ ok: true, ts: "2" });
    const out = await run(slackPost, { text: "hi", thread_ts: "1700000000.000100", final: false });
    expect(calls[0]?.body.thread_ts).toBe("1700000000.000100");
    expect(out).toMatchObject({ endsTurn: false });
  });

  it("falls back to plain text when Slack refuses the blocks", async () => {
    let attempts = 0;
    replies["chat.postMessage"] = (body) =>
      ++attempts === 1 && body.blocks ? { ok: false, error: "invalid_blocks" } : { ok: true, ts: "3" };
    await run(slackPost, { text: "table", blocks: [{ type: "bogus" }], final: true });
    expect(calls.map((call) => call.method)).toEqual(["chat.postMessage", "chat.postMessage"]);
    expect(calls[1]?.body.blocks).toBeUndefined();
  });

  it("unescapes double-escaped newlines in Block Kit text and fields without touching code spans", async () => {
    replies["chat.postMessage"] = () => ({ ok: true, ts: "1700000000.000400" });
    await run(slackPost, {
      text: "Audit summary\\nTwo asks below",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "*7-day audit*\\nTraffic is steady. Keep `\\n` literal in code.",
          },
        },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: "*Clicks*\\n6,195" },
            { type: "mrkdwn", text: "*Impressions*\\n142,395" },
          ],
        },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: "Go" },
              value: "keep\\nvalue",
            },
          ],
        },
      ],
      final: true,
    });
    const body = calls[0]?.body ?? {};
    expect(body.text).toBe("Audit summary\nTwo asks below");
    expect(JSON.parse(String(body.blocks))).toEqual([
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "*7-day audit*\nTraffic is steady. Keep `\\n` literal in code.",
        },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: "*Clicks*\n6,195" },
          { type: "mrkdwn", text: "*Impressions*\n142,395" },
        ],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Go" },
            value: "keep\\nvalue",
          },
        ],
      },
    ]);
  });
});

describe("slack_post with a once key", () => {
  it("posts news once when two turns post it at the same time, and tells the second the first's ts", async () => {
    let posts = 0;
    replies["chat.postMessage"] = () => ({ ok: true, ts: `9.${++posts}` });
    const [first, second] = await Promise.all([
      run(slackPost, { text: "merged", final: true, once: "job-race-merged" }),
      run(slackPost, { text: "merged", final: true, once: "job-race-merged" }),
    ]);
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(first).toEqual({ channel: "C0123", ts: "9.1", endsTurn: true });
    expect(second).toMatchObject({ skipped: expect.stringMatching(/already posted/), endsTurn: true });
    const later = await run(slackPost, { text: "merged again", final: false, once: "job-race-merged" });
    expect(later).toMatchObject({
      skipped: expect.stringMatching(/already posted/),
      ts: "9.1",
      endsTurn: false,
    });
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
  });

  it("lets a later post through when the first one failed", async () => {
    replies["chat.postMessage"] = () => ({ ok: false, error: "channel_not_found" });
    await expect(run(slackPost, { text: "x", final: true, once: "job-fail-once" })).rejects.toThrow(
      /channel_not_found/,
    );
    replies["chat.postMessage"] = () => ({ ok: true, ts: "10" });
    await expect(run(slackPost, { text: "x", final: true, once: "job-fail-once" })).resolves.toMatchObject({
      ts: "10",
    });
  });
});

describe("slack_edit", () => {
  it("changes a message in place as markdown", async () => {
    const out = await run(slackEdit, { ts: "5.1", text: "**Merged.**" });
    expect(out).toEqual({ channel: "C0123", ts: "5.1", edited: true });
    expect(calls[0]).toMatchObject({ method: "chat.update", body: { channel: "C0123", ts: "5.1" } });
    expect(JSON.parse(String(calls[0]?.body.blocks))).toEqual([{ type: "markdown", text: "**Merged.**" }]);
  });

  it("deletes a message", async () => {
    await expect(run(slackEdit, { ts: "5.2", delete: true, channel_id: "C9" })).resolves.toEqual({
      channel: "C9",
      ts: "5.2",
      deleted: true,
    });
    expect(calls.map((call) => call.method)).toEqual(["chat.delete"]);
  });

  it("says so when the message isn't the agent's own", async () => {
    replies["chat.delete"] = () => ({ ok: false, error: "cant_delete_message" });
    await expect(run(slackEdit, { ts: "5.3", delete: true })).rejects.toThrow(/only your own messages/);
  });

  it("takes text or delete, not both or neither", () => {
    const schema = (
      slackEdit as unknown as { inputSchema: { safeParse: (v: unknown) => { success: boolean } } }
    ).inputSchema;
    expect(schema.safeParse({ ts: "1", text: "a", delete: true }).success).toBe(false);
    expect(schema.safeParse({ ts: "1" }).success).toBe(false);
    expect(schema.safeParse({ ts: "1", delete: true }).success).toBe(true);
  });
});

describe("slack_upload", () => {
  it("uploads text into the current thread in three steps", async () => {
    replies["files.getUploadURLExternal"] = () => ({
      ok: true,
      upload_url: "https://files.example/u",
      file_id: "F1",
    });
    const out = await run(slackUpload, { filename: "plan.md", content: "# Plan\n", comment: "Here it is" });
    expect(calls.map((call) => call.method)).toEqual([
      "files.getUploadURLExternal",
      "upload",
      "files.completeUploadExternal",
    ]);
    expect(calls[0]?.body).toMatchObject({ filename: "plan.md", length: "7" });
    expect(calls[2]?.body).toMatchObject({
      channel_id: "C0123",
      thread_ts: "1700000000.000100",
    });
    expect(JSON.parse(String(calls[2]?.body.blocks))).toEqual([{ type: "markdown", text: "Here it is" }]);
    expect(calls[2]?.body).not.toHaveProperty("initial_comment");
    expect(JSON.parse(String(calls[2]?.body.files))).toEqual([{ id: "F1", title: "plan.md" }]);
    expect(out).toMatchObject({ uploaded: "plan.md", bytes: 7 });
  });

  it("falls back to the comment in Slack's mrkdwn when Slack won't take blocks with a file", async () => {
    replies["files.getUploadURLExternal"] = () => ({
      ok: true,
      upload_url: "https://files.example/u",
      file_id: "F1",
    });
    replies["files.completeUploadExternal"] = (body) =>
      body.blocks ? { ok: false, error: "invalid_blocks" } : { ok: true };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await run(slackUpload, {
      filename: "a.png",
      content: "x",
      comment: "**Approve?** See [the PR](https://x.test/1)",
    });
    expect(calls.filter((call) => call.method === "files.completeUploadExternal")).toHaveLength(2);
    expect(calls.at(-1)?.body).toMatchObject({ initial_comment: "*Approve?* See <https://x.test/1|the PR>" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("slack.upload_blocks_refused"));
    warn.mockRestore();
  });

  it("does not retry a share Slack refused for another reason", async () => {
    replies["files.getUploadURLExternal"] = () => ({
      ok: true,
      upload_url: "https://files.example/u",
      file_id: "F1",
    });
    replies["files.completeUploadExternal"] = () => ({ ok: false, error: "not_in_channel" });
    await expect(run(slackUpload, { filename: "a.png", content: "x", comment: "hi" })).rejects.toThrow(
      /not_in_channel/,
    );
    expect(calls.filter((call) => call.method === "files.completeUploadExternal")).toHaveLength(1);
  });

  it("refuses an empty file before calling Slack", async () => {
    await expect(run(slackUpload, { filename: "x.txt", content: "" })).rejects.toThrow(/empty/);
    expect(calls).toEqual([]);
  });
});

describe("reportThread", () => {
  const here = { channelId: "C0123", threadTs: "1700000000.000100", teamId: "T1" };

  it("reports to this thread unless told otherwise, and nowhere outside one", async () => {
    expect(await reportThread({}, here, "opener")).toEqual({
      channelId: "C0123",
      threadTs: "1700000000.000100",
    });
    expect(
      await reportThread({}, { channelId: "C0123", threadTs: undefined, teamId: "T1" }, "opener"),
    ).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("uses a named thread as is, in this channel or the named one", async () => {
    expect(await reportThread({ threadTs: "1795393911.357859" }, here, "opener")).toEqual({
      channelId: "C0123",
      threadTs: "1795393911.357859",
    });
    expect(
      await reportThread({ channelId: "C0GUACA", threadTs: "1795393911.357859" }, here, "opener"),
    ).toEqual({
      channelId: "C0GUACA",
      threadTs: "1795393911.357859",
    });
    expect(calls).toEqual([]);
  });

  it("posts an opener in a channel named without a thread, and reports to its thread", async () => {
    replies["chat.postMessage"] = () => ({ ok: true, ts: "1795400000.000200" });
    const thread = await reportThread({ channelId: "C0GUACA" }, here, "Job on guaca: Add search.");
    expect(thread).toEqual({ channelId: "C0GUACA", threadTs: "1795400000.000200" });
    expect(calls.map((call) => call.method)).toEqual(["chat.postMessage"]);
    expect(calls[0]?.body).toMatchObject({ channel: "C0GUACA", text: "Job on guaca: Add search." });
    expect(reportsTo(thread, here)).toBe("<#C0GUACA>, thread 1795400000.000200");
  });

  it("refuses IDs that aren't Slack's before posting anything", async () => {
    await expect(reportThread({ channelId: "#guaca" }, here, "x")).rejects.toThrow(/not a Slack channel ID/);
    await expect(reportThread({ threadTs: "yesterday" }, here, "x")).rejects.toThrow(
      /not a Slack message timestamp/,
    );
    await expect(reportThread({ threadTs: "1795393911.357859" }, undefined, "x")).rejects.toThrow(
      /name the channel/,
    );
    expect(calls).toEqual([]);
  });
});

describe("markdownToMrkdwn", () => {
  it("turns the agent's Markdown into Slack's mrkdwn", () => {
    expect(
      markdownToMrkdwn("## Ready\n**Bold** and ~~gone~~, [docs](https://x.test/d)\n- one\n  * two"),
    ).toBe("*Ready*\n*Bold* and ~gone~, <https://x.test/d|docs>\n• one\n  • two");
  });
});

describe("unescapeSlackNewlines and normalizeSlackBlocks", () => {
  it("turns literal \\n and \\r\\n into newlines outside code spans while keeping escaped backslashes", () => {
    expect(unescapeSlackNewlines("*Title*\\nLine 1\\r\\nLine 2\\n\\nDone")).toBe(
      "*Title*\nLine 1\nLine 2\n\nDone",
    );
    expect(unescapeSlackNewlines("Use `a\\nb` here\\nand ```\nfoo\\nbar\n```\\nend")).toBe(
      "Use `a\\nb` here\nand ```\nfoo\\nbar\n```\nend",
    );
    expect(unescapeSlackNewlines("Literal backslash: \\\\n stays")).toBe("Literal backslash: \\\\n stays");
  });

  it("normalizes rich_text prose but leaves preformatted and inline-code elements untouched", () => {
    const blocks = normalizeSlackBlocks([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "text", text: "Heading\\nBody" },
              { type: "text", text: "keep\\ncode", style: { code: true } },
            ],
          },
          {
            type: "rich_text_preformatted",
            elements: [{ type: "text", text: "pre\\nformatted" }],
          },
        ],
      },
      {
        type: "table",
        rows: [[{ type: "raw_text", text: "Row 1\\nSub" }]],
      },
    ]);
    expect(blocks).toEqual([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "text", text: "Heading\nBody" },
              { type: "text", text: "keep\\ncode", style: { code: true } },
            ],
          },
          {
            type: "rich_text_preformatted",
            elements: [{ type: "text", text: "pre\\nformatted" }],
          },
        ],
      },
      {
        type: "table",
        rows: [[{ type: "raw_text", text: "Row 1\nSub" }]],
      },
    ]);
  });
});

describe("slack_history", () => {
  it("reads a thread oldest first, with names", async () => {
    replies["conversations.replies"] = () => ({
      ok: true,
      messages: [
        { ts: "1700000000.000300", user: "U2", text: "second", thread_ts: "1700000000.000100" },
        { ts: "1700000000.000100", user: "U1", text: "first", thread_ts: "1700000000.000100" },
        { ts: "1700000000.000200", subtype: "channel_join", user: "U3", text: "joined" },
      ],
    });
    replies["users.info"] = (body) => ({
      ok: true,
      user: { profile: { display_name: body.user === "U1" ? "ada" : "bob" } },
    });
    const out = (await run(slackHistory, { thread_ts: "1700000000.000100", limit: 30 })) as {
      messages: { from: string; text: string }[];
    };
    expect(out.messages.map((m) => [m.from, m.text])).toEqual([
      ["ada <@U1>", "first"],
      ["bob <@U2>", "second"],
    ]);
  });
});

describe("conversationContext", () => {
  it("names a channel once per process, and says a DM is a DM", async () => {
    replies["conversations.info"] = (body) =>
      body.channel === "D1"
        ? { ok: true, channel: { id: "D1", is_im: true } }
        : { ok: true, channel: { id: body.channel, name: "guaca" } };
    expect(await conversationContext("C_GUACA", "T1")).toBe(
      "This conversation is in the Slack channel #guaca.",
    );
    expect(await conversationContext("C_GUACA", "T1")).toBe(
      "This conversation is in the Slack channel #guaca.",
    );
    expect(await conversationContext("D1", "T1")).toBe("This conversation is in a direct message.");
    expect(calls.filter((call) => call.method === "conversations.info")).toHaveLength(2);
  });

  it("gives no context, rather than failing the message, when Slack refuses or names nothing", async () => {
    replies["conversations.info"] = () => ({ ok: false, error: "missing_scope" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await conversationContext("C_SECRET", "T1")).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"error":"missing_scope"'));
    warn.mockRestore();
    replies["conversations.info"] = () => ({ ok: true, channel: {} });
    expect(await conversationContext("C_NAMELESS", "T1")).toBeUndefined();
    expect(conversationLabel({ is_mpim: true, name: "mpdm-a--b" })).toBe("a group direct message");
  });
});

describe("slackTarget, drive_share, and request_secret destination targeting", () => {
  it("resolves default and explicit channel/thread targets and rejects malformed IDs", () => {
    const here = { channelId: "C0123", threadTs: "1700000000.000100", teamId: "T1" };
    expect(slackTarget({}, here)).toEqual({ channel: "C0123", thread: "1700000000.000100" });
    expect(slackTarget({ channel_id: "C0999" }, here)).toEqual({ channel: "C0999", thread: undefined });
    expect(slackTarget({ channel_id: "C0999", thread_ts: "1796184466.387399" }, here)).toEqual({
      channel: "C0999",
      thread: "1796184466.387399",
    });
    expect(slackTarget({ thread_ts: "" }, here)).toEqual({ channel: "C0123", thread: undefined });
    expect(() => slackTarget({}, undefined)).toThrow(/channel_id/);
    expect(() => slackTarget({ channel_id: "#general" }, here)).toThrow(/Slack channel ID/);
    expect(() => slackTarget({ thread_ts: "not-a-ts" }, here)).toThrow(/timestamp/);
  });

  it("shares a drive file into another Slack channel and thread", async () => {
    for (const key of [
      "R2_ENDPOINT",
      "R2_ACCOUNT_ID",
      "R2_BUCKET",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "S3_ENDPOINT",
      "S3_BUCKET",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
    ]) {
      delete process.env[key];
    }
    await writeFile(await drive(), "jobs/demo/clip.mp4", new Uint8Array([1, 2, 3]));
    replies["files.getUploadURLExternal"] = () => ({
      ok: true,
      upload_url: "https://files.example/up",
      file_id: "F99",
    });
    replies["files.completeUploadExternal"] = () => ({ ok: true });
    const out = await run(driveShare, {
      path: "jobs/demo/clip.mp4",
      channel_id: "C0999",
      thread_ts: "1796184466.387399",
    });
    expect(out).toEqual({
      shared: "jobs/demo/clip.mp4",
      bytes: 3,
      channel: "C0999",
      thread_ts: "1796184466.387399",
    });
    const complete = calls.find((call) => call.method === "files.completeUploadExternal");
    expect(complete?.body.channel_id).toBe("C0999");
    expect(complete?.body.thread_ts).toBe("1796184466.387399");
  });

  it("posts a request_secret form to a target channel/thread and returns its message ts", async () => {
    const previousConfig = process.env.KILN_CONFIG;
    process.env.KILN_CONFIG = JSON.stringify({
      repos: { web: { github: "acme/web", description: "the website" } },
    });
    try {
      const tool = buildRequestSecret();
      expect(tool).not.toBeNull();
      replies["chat.postMessage"] = () => ({ ok: true, ts: "1796508877.999999" });
      const out = await run(tool, {
        repo: "web",
        group: "staging",
        name: "LINEAR_API_KEY",
        description: "Staging Linear token",
        channel_id: "C0999",
        thread_ts: "1796508877.839599",
      });
      expect(out).toEqual({
        asked: "LINEAR_API_KEY",
        repo: "web",
        group: "staging",
        channel: "C0999",
        thread_ts: "1796508877.839599",
        ts: "1796508877.999999",
      });
      expect(calls[0]?.body.channel).toBe("C0999");
      expect(calls[0]?.body.thread_ts).toBe("1796508877.839599");
    } finally {
      if (previousConfig === undefined) delete process.env.KILN_CONFIG;
      else process.env.KILN_CONFIG = previousConfig;
    }
  });
});
