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
const AGENT_SETUP_SCRIPT = [
  "export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1",
  "{ command -v gh && command -v magick && command -v zip && command -v unzip && command -v file; } > /dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends gh imagemagick zip unzip file > /dev/null; }",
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
if (!token && process.env.VERCEL) {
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
      ...(token ? { env: { GH_TOKEN: GH_TOKEN_PLACEHOLDER }, networkPolicy: githubPolicy(token) } : {}),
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
