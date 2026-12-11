import { defineTool } from "eve/tools";
import { z } from "zod";
import { sandboxSnapshotDays } from "../../lib/config.ts";
import type { Ring0SandboxExtensions } from "../../lib/ring0-sandbox.ts";

const MAX_TTL_HOURS = 24;
const DEFAULT_TTL_HOURS = 24;

type PreviewCapableSandbox = Pick<Ring0SandboxExtensions, "createPreviewUrl"> & {
  readonly deleteWhenIdle?: boolean;
};

function hasPreviewUrl(sandbox: unknown): sandbox is PreviewCapableSandbox {
  return (
    typeof sandbox === "object" &&
    sandbox !== null &&
    "createPreviewUrl" in sandbox &&
    typeof (sandbox as Record<string, unknown>).createPreviewUrl === "function"
  );
}

export default defineTool({
  description:
    "Mint a signed HTTPS preview URL (https://<sandbox>-<port>.on.ring0.run/?_token=...) for a web server " +
    "running inside your ring0.run sandbox. Bind the server to 0.0.0.0:<port> (not 127.0.0.1) and detach it " +
    "with stdio closed (for example: nohup ... >/tmp/server.log 2>&1 </dev/null &) so bash returns and the " +
    "server stays running across hibernation. Before sharing a preview, you can visually inspect it locally by " +
    "running `screenshot http://127.0.0.1:<port> /tmp/preview.png` (headless Chrome + playwright-core) and viewing " +
    "the PNG with read_file. Interactive thread sandboxes (including job and pull request updates in a thread) " +
    `hibernate free ($0/sec) and wake automatically on HTTP for up to ${sandboxSnapshotDays} days idle; ` +
    "standalone scheduled-task sandboxes are deleted 60 seconds after the turn ends. Each token is scoped to " +
    "that sandbox and port and expires after at most 24 hours (mint a new one anytime).",
  inputSchema: z.object({
    port: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .describe("TCP port the HTTP server inside your sandbox is listening on (bound to 0.0.0.0)."),
    path: z
      .string()
      .optional()
      .describe(
        "Optional relative path or query to open on the preview, such as /dashboard or /report?tab=2. Defaults to /.",
      ),
    ttl_hours: z
      .number()
      .min(0.05)
      .max(MAX_TTL_HOURS)
      .optional()
      .describe(
        `Hours until the signed link expires (default ${DEFAULT_TTL_HOURS}, ring0 maximum ${MAX_TTL_HOURS}).`,
      ),
  }),
  label: { start: ({ port }) => `Mint preview URL for port ${port}` },
  async execute({ port, path, ttl_hours }, ctx) {
    const sandbox = await ctx.getSandbox();
    if (!hasPreviewUrl(sandbox)) {
      throw new Error(
        "Preview URLs require a ring0.run sandbox; they are not available on the local sandbox provider.",
      );
    }
    const ttlSecs = Math.max(60, Math.round((ttl_hours ?? DEFAULT_TTL_HOURS) * 3600));
    const preview = await sandbox.createPreviewUrl(port, {
      ...(path !== undefined ? { path } : {}),
      ttlSecs,
    });
    const ephemeral = sandbox.deleteWhenIdle === true;
    return {
      sandbox: preview.sandboxId,
      port: preview.port,
      url: preview.url,
      expiresAt: preview.expiresAt,
      wakesOnHttp: !ephemeral,
      ...(ephemeral
        ? {
            warning:
              "This sandbox was opened for a standalone scheduled turn, so it is deleted 60 seconds after the turn ends.",
          }
        : {}),
    };
  },
});
