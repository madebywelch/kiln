/**
 * The agent's sandbox: on ring0.run (dedicated Ubuntu 24.04 KVM microVM, `micro` tier:
 * 1 vCPU / 2 GiB / 25 GiB, `$0.009/hr` active and `$0/sec` hibernated) when deployed on
 * Vercel or when `RING0_API_KEY` is set; locally without `RING0_API_KEY` (such as
 * `pnpm eval`), eve's local Docker or just-bash sandbox.
 *
 * Installs the GitHub CLI and the file tools people drop into Slack (ImageMagick, zip,
 * unzip, file) once into a cached ring0 template snapshot during `eve build`.
 *
 * GitHub: ring0's Safe YOLO egress proxy injects the real GitHub token on requests to
 * `api.github.com` (replacing `GH_TOKEN_PLACEHOLDER` in `Authorization`) and `github.com`
 * (injecting `Basic` auth for HTTPS git), while leaving all other outbound egress open.
 * The real token never enters the microVM, so the agent cannot print it into Slack or a
 * trace. The token is `KILN_GH_TOKEN`, or the workers' `WORKER_GH_TOKEN` when unset.
 */

import { DefaultSandbox, defineSandbox, type SandboxSession } from "eve/sandbox";
import { agentGitHubToken, sandboxSnapshotDays } from "../../lib/config.ts";
import type { Ring0NetworkPolicy } from "../../lib/ring0.ts";
import { Ring0Sandbox } from "../../lib/ring0-sandbox.ts";
import { parseWarmPoolSize } from "../../lib/worker-template.ts";

const PACKAGES = ["gh", "imagemagick", "zip", "unzip", "file"];
const AGENT_TEMPLATE_SLUG = "kiln-agent";
const NODE_GLOBAL_MODULES = "/usr/local/lib/node_modules";

/** The playwright-core release baked into the agent sandbox for `/usr/local/bin/screenshot`. */
export const PLAYWRIGHT_CORE_VERSION = "1.66.0";

/**
 * Headless Chrome screenshot CLI baked into `/usr/local/bin/screenshot` on the `kiln-agent`
 * ring0 template (reusing the `google-chrome` binary pre-installed in ring0's `ubuntu-24.04`
 * base image plus globally installed `playwright-core`).
 */
export const SCREENSHOT_CLI_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
let playwright;
try {
  playwright = require("playwright-core");
} catch {
  playwright = require("${NODE_GLOBAL_MODULES}/playwright-core");
}
const { chromium } = playwright;

const args = process.argv.slice(2);
let out = "/tmp/screenshot.png";
let width = 1440;
let height = 900;
let fullPage = false;
let waitMs = 300;
let dpr = 1;
const clicks = [];
const positional = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--width") width = Number(args[++i]);
  else if (a === "--height") height = Number(args[++i]);
  else if (a === "--full-page") fullPage = true;
  else if (a === "--wait") waitMs = Number(args[++i]);
  else if (a === "--dpr") dpr = Number(args[++i]);
  else if (a === "--click") clicks.push(args[++i]);
  else if (a === "-o" || a === "--out") out = args[++i];
  else if (a === "-h" || a === "--help") {
    console.log("usage: screenshot <url> [output.png] [--width 1440] [--height 900] [--full-page] [--wait 300] [--dpr 1] [--click <selector>]");
    process.exit(0);
  } else {
    positional.push(a);
  }
}

const url = positional[0] || "";
if (positional[1]) out = positional[1];
if (!url) {
  console.error("usage: screenshot <url> [output.png] [--width 1440] [--height 900] [--full-page] [--wait 300] [--dpr 1] [--click <selector>]");
  process.exit(2);
}

const executablePath = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((p) => p && fs.existsSync(p));

(async () => {
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--hide-scrollbars",
    ],
  });
  const consoleErrors = [];
  const pageErrors = [];
  try {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: dpr,
      ignoreHTTPSErrors: true,
    });
    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    try {
      await page.goto(url, { waitUntil: "networkidle", timeout: 15000 });
    } catch (err) {
      if (!/Timeout/i.test(String(err))) throw err;
      await page.waitForLoadState("load", { timeout: 5000 }).catch(() => {});
    }
    for (const selector of clicks) {
      await page.locator(selector).first().click({ timeout: 10000 });
      await page.waitForTimeout(200);
    }
    if (waitMs > 0) await page.waitForTimeout(waitMs);
    const resolved = path.resolve(out);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    await page.screenshot({ path: resolved, fullPage });
    const buf = fs.readFileSync(resolved);
    const pngWidth = buf.length >= 24 ? buf.readUInt32BE(16) : width;
    const pngHeight = buf.length >= 24 ? buf.readUInt32BE(20) : height;
    const result = {
      url,
      path: resolved,
      width: pngWidth,
      height: pngHeight,
      bytes: buf.length,
      consoleErrors,
      pageErrors,
    };
    if (Math.max(pngWidth, pngHeight) > 8000 || buf.length > 3 * 1024 * 1024) {
      result.warning =
        "Image exceeds read_file limits (3 MiB or 8000px per side); capture without --full-page or crop with magick before calling read_file.";
    }
    console.log(JSON.stringify(result));
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
`;

export const AGENT_SETUP_SCRIPT = [
  "export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1",
  "{ command -v gh && command -v magick && command -v zip && command -v unzip && command -v file; } > /dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends gh imagemagick zip unzip file > /dev/null; }",
  `[ "$(node -p "require('${NODE_GLOBAL_MODULES}/playwright-core/package.json').version" 2> /dev/null)" = ${PLAYWRIGHT_CORE_VERSION} ] || PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install -g --no-audit --no-fund playwright-core@${PLAYWRIGHT_CORE_VERSION} > /dev/null`,
  `printf 'export NODE_PATH="${NODE_GLOBAL_MODULES}\${NODE_PATH:+:$NODE_PATH}"\\n' > /etc/profile.d/kiln-node.sh`,
  "cat <<'__KILN_SCREENSHOT_CLI__' > /usr/local/bin/screenshot",
  SCREENSHOT_CLI_SCRIPT.trimEnd(),
  "__KILN_SCREENSHOT_CLI__",
  "chmod 0755 /usr/local/bin/screenshot",
].join("\n");
/** What the sandbox's `GH_TOKEN` holds; ring0's Safe YOLO egress proxy swaps in the real token. */
export const GH_TOKEN_PLACEHOLDER = "added-by-the-sandbox-firewall";

/** Allows all outbound egress while signing GitHub API and git HTTPS requests at ring0's egress proxy. */
export function githubPolicy(token: string): Ring0NetworkPolicy {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    outbound: "open",
    inbound: "ring0-only",
    allow_domains: [],
    credentials: [
      {
        domain: "api.github.com",
        methods: [],
        path_prefix: "",
        header_name: "Authorization",
        placeholder: GH_TOKEN_PLACEHOLDER,
        secret_ref: token,
        forward_url: "",
        attach_oidc_token: false,
      },
      {
        domain: "github.com",
        methods: [],
        path_prefix: "",
        header_name: "Authorization",
        placeholder: "",
        secret_ref: `Basic ${basic}`,
        forward_url: "",
        attach_oidc_token: false,
      },
    ],
    budgets: [],
    approvals: [],
  };
}

async function preparePackages(sandbox: SandboxSession): Promise<void> {
  const command = `sudo=""; [ "$(id -u)" -eq 0 ] || sudo=sudo; $sudo apt-get update -qq && $sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ${PACKAGES.join(" ")}`;
  const result = await sandbox.run({ command });
  if (result.exitCode !== 0) throw new Error(`Sandbox setup failed: ${result.stderr || result.stdout}`);
}

const token = agentGitHubToken();
if (!token && (process.env.VERCEL || process.env.RING0_API_KEY)) {
  console.warn(JSON.stringify({ event: "sandbox.github_token_missing", effect: "gh is unauthenticated" }));
}

const useRing0 = Boolean(process.env.VERCEL?.trim() || process.env.RING0_API_KEY?.trim());
const agentWarmPool = parseWarmPoolSize(process.env.RING0_AGENT_WARM_POOL);

const ring0 = useRing0
  ? Ring0Sandbox.environment({
      size: "micro",
      idleTimeoutMs: 60_000,
      idleHibernateSecs: 180,
      hardTtlSecs: sandboxSnapshotDays * 86_400,
      prepare: preparePackages,
      template: {
        slug: AGENT_TEMPLATE_SLUG,
        name: "kiln agent",
        setupScript: AGENT_SETUP_SCRIPT,
        ...(agentWarmPool !== undefined ? { warmPoolSize: agentWarmPool, warmPoolTier: "micro" } : {}),
      },
      env: {
        NODE_PATH: NODE_GLOBAL_MODULES,
        ...(token ? { GH_TOKEN: GH_TOKEN_PLACEHOLDER } : {}),
      },
      ...(token ? { networkPolicy: githubPolicy(token) } : {}),
    })
  : undefined;

export const environment =
  ring0 ??
  DefaultSandbox.environment({
    prepare: preparePackages,
  });

/**
 * Schedules that always deliver into an interactive Slack thread (a job's origin thread), where
 * people follow up and open preview links. A sandbox opened during one of their turns hibernates
 * like any other thread sandbox instead of being deleted 60 seconds after the turn ends.
 */
const THREAD_SCHEDULES = new Set(["job-reports", "pull-requests"]);

/**
 * Whether a sandbox opened during this turn should be deleted once idle rather than hibernated.
 *
 * eve sets `schedule` on the session for a scheduled turn only, and its selector's type leaves it
 * out (docs/field-notes.md, eve). Standalone scheduled sessions nothing will reach again (`tasks`
 * firings, or unthreaded webhook hand-overs starting a fresh session) delete on idle. Turns started
 * by a person, turns continuing an existing session (`turn.sequence > 0`, such as a thread-bound
 * webhook), and `job-reports` / `pull-requests` turns into a job's interactive thread hibernate so
 * they wake on the next reply or preview HTTP request.
 */
export function deletesWhenIdle(session: object): boolean {
  if (!("schedule" in session) || session.schedule === undefined) return false;
  const schedule = session.schedule as { readonly definition?: unknown } | null;
  const definition = typeof schedule?.definition === "string" ? schedule.definition : undefined;
  if (definition && THREAD_SCHEDULES.has(definition)) return false;
  if (definition !== "tasks" && "turn" in session) {
    const turn = session.turn as { readonly sequence?: unknown } | null;
    if (typeof turn?.sequence === "number" && turn.sequence > 0) return false;
  }
  return true;
}

/**
 * Opens the session's sandbox. Standalone scheduled turns whose session nothing will reach again
 * delete their microVM once idle instead of hibernating it (docs/decisions.md, The agent's
 * sandbox).
 */
export default defineSandbox(({ session }) =>
  ring0 ? ring0.open(deletesWhenIdle(session) ? { whenIdle: "delete" } : undefined) : environment.open(),
);
