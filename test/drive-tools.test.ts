import { posix } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { drive } from "../agent/lib/drive.ts";
import driveRead from "../agent/tools/drive_read.ts";
import { writeFile } from "../lib/drive.ts";

type Tool = {
  inputSchema: { safeParse: (input: unknown) => { success: boolean } };
  execute: (input: never, ctx: never) => unknown;
  toModelOutput: (output: never) => unknown;
};
const tool = driveRead as unknown as Tool;
const read = async (path: string) => {
  const output = await tool.execute({ path } as never, {} as never);
  return { output, model: tool.toModelOutput(output as never) };
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TARBALL = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);

beforeAll(async () => {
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
  const store = await drive();
  await writeFile(store, "jobs/b906a40d/page.png", PNG);
  await writeFile(store, "jobs/b906a40d/huge.png", new Uint8Array(3 * 1024 * 1024 + 1));
  await writeFile(store, "jobs/c497fa40/bundle.tar.gz", TARBALL);
  await writeFile(store, "notes.md", new TextEncoder().encode("hello\n"));
});

describe("drive_read", () => {
  it("shows the model an image a worker returned", async () => {
    const { model } = await read("jobs/b906a40d/page.png");
    expect(model).toEqual({
      type: "content",
      value: [
        {
          type: "text",
          text: JSON.stringify({ path: "jobs/b906a40d/page.png", contentType: "image/png", size: 8 }),
        },
        {
          type: "file",
          mediaType: "image/png",
          data: { type: "data", data: Buffer.from(PNG).toString("base64") },
        },
      ],
    });
  });

  it("says an image is too large to view instead of sending it", async () => {
    const { output, model } = await read("jobs/b906a40d/huge.png");
    expect(output).toMatchObject({ note: expect.stringMatching(/too large/) });
    expect(output).not.toHaveProperty("image");
    expect(model).toMatchObject({ type: "json" });
  });

  it("still reads text as text", async () => {
    const { output } = await read("notes.md");
    expect(output).toMatchObject({ path: "notes.md", text: "hello\n" });
  });

  it("downloads any binary drive file directly into the session sandbox with sandbox_path", async () => {
    const written = new Map<string, Uint8Array>();
    const ctx = {
      getSandbox: async () => ({
        resolvePath: (target: string) => posix.resolve("/workspace", target),
        writeBinaryFile: async ({ path, content }: { path: string; content: Uint8Array }) => {
          written.set(path, new Uint8Array(content));
        },
      }),
    };

    const output = await tool.execute(
      { path: "jobs/c497fa40/bundle.tar.gz", sandbox_path: "/tmp/bundle.tar.gz" } as never,
      ctx as never,
    );
    expect(output).toEqual({
      path: "jobs/c497fa40/bundle.tar.gz",
      sandbox_path: "/tmp/bundle.tar.gz",
      contentType: "application/octet-stream",
      size: TARBALL.byteLength,
    });
    expect(written.get("/tmp/bundle.tar.gz")).toEqual(TARBALL);
    expect(tool.toModelOutput(output as never)).toEqual({ type: "json", value: output });

    const relative = await tool.execute(
      { path: "jobs/b906a40d/page.png", sandbox_path: "downloads/page.png" } as never,
      ctx as never,
    );
    expect(relative).toMatchObject({ sandbox_path: "/workspace/downloads/page.png", size: PNG.byteLength });
    expect(written.get("/workspace/downloads/page.png")).toEqual(PNG);

    await expect(
      tool.execute(
        { path: "jobs/c497fa40/missing.tar.gz", sandbox_path: "/tmp/x.tar.gz" } as never,
        ctx as never,
      ),
    ).rejects.toThrow(/no file at/);

    expect(
      tool.inputSchema.safeParse({
        path: "notes.md",
        sandbox_path: "/tmp/notes.md",
        offset: 10,
      }).success,
    ).toBe(false);
  });
});
