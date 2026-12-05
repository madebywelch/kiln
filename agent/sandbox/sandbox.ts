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

const PACKAGES = ["gh", "imagemagick", "zip", "unzip", "file"];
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

export const environment = useRing0
  ? Ring0Sandbox.environment({
      size: "micro",
      idleTimeoutMs: 60_000,
      idleHibernateSecs: 180,
      hardTtlSecs: sandboxSnapshotDays * 86_400,
      prepare: preparePackages,
      ...(token ? { env: { GH_TOKEN: GH_TOKEN_PLACEHOLDER }, networkPolicy: githubPolicy(token) } : {}),
    })
  : DefaultSandbox.environment({
      prepare: preparePackages,
    });

export default defineSandbox(() => environment.open());
