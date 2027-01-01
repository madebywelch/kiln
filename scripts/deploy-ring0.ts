/**
 * Provisions and deploys kiln self-hosted on a Ring0 microVM with local SQLite Board,
 * disk-backed schedules, private Tailscale inference peering, and Cloudflare R2 / S3 storage.
 *
 *   pnpm run deploy [--name kiln-host] [--vlan kiln] [--size small]
 *                   [--idle-hibernate-secs 180] [--env-file .env.ring0]
 *                   [--public-url https://kiln.example.com]
 *                   [--tailscale-allow 100.64.0.10/32] [--status] [--no-build]
 *
 * What it provisions on the target Ring0 org (`RING0_API_KEY`):
 * 1. Ensures the private VLAN (`--vlan`, default `kiln`) exists; peers it to Tailscale when
 *    `RING0_TAILSCALE_AUTH_KEY` is set or prints the exact `ring0 vlans tailscale connect` command.
 * 2. Creates or updates the persistent agent microVM on that VLAN (`inbound: open` for Ring0
 *    Wake-on-HTTP on port 3000, `hard_ttl_secs: 0`, `idle_hibernate_secs: 180`).
 * 3. Installs kiln at `/opt/kiln`, writes `/etc/kiln/kiln.env` (0600, auto-generating separate
 *    256-bit agent and worker Board bearer tokens on first boot), runs `eve build`, and configures
 *    `kiln-board.service` (SQLite Board on 0.0.0.0:4100) + `kiln-agent.service` (Eve on 0.0.0.0:3000).
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { connectionNameIssues } from "../lib/agent-connections.ts";
import { DeploymentSchema, describeIssues } from "../lib/deployment.ts";
import { PNPM_VERSION } from "../lib/machines.ts";
import {
  createRing0Client,
  type Ring0Client,
  type Ring0SandboxRecord,
  type Ring0SandboxSize,
} from "../lib/ring0.ts";
import { s3ConfigFrom } from "../lib/s3-drive.ts";

/** Reads and checks kiln.config.yaml; returns KILN_CONFIG's value, or throws naming every problem. */
export function configSetting(yaml: string): string {
  let raw: unknown;
  try {
    raw = parse(yaml) ?? {};
  } catch (error) {
    throw new Error(
      `kiln.config.yaml is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = DeploymentSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`kiln.config.yaml: ${describeIssues(parsed.error)}`);
  const names = connectionNameIssues(parsed.data);
  if (names.length > 0) throw new Error(`kiln.config.yaml: ${names.join("; ")}`);
  return JSON.stringify(parsed.data);
}

/** The GitHub `owner/name` of a remote URL, or null when it isn't GitHub. */
export function githubRepo(remote: string): string | null {
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return match?.[1] ?? null;
}

export function workerCodeUrl(repo: string, commit: string): string {
  return `https://codeload.github.com/${repo}/tar.gz/${commit}`;
}

const CONFIG_FILE = join(import.meta.dirname, "..", "kiln.config.yaml");
const ENV_LOCAL_FILE = join(import.meta.dirname, "..", ".env.local");
const DEFAULT_HOST_NAME = "kiln-host";
const DEFAULT_VLAN_SLUG = "kiln";
const DEFAULT_SIZE: Ring0SandboxSize = "small";
const DEFAULT_IDLE_HIBERNATE_SECS = 180;
const AGENT_PORT = 3000;
const BOARD_PORT = 4100;

export interface Ring0DeployOptions {
  readonly name: string;
  readonly vlan: string;
  readonly vlanExplicit: boolean;
  readonly size: Ring0SandboxSize;
  readonly idleHibernateSecs: number;
  readonly envFile?: string;
  readonly publicUrl?: string;
  readonly tailscaleAllow: readonly string[];
  readonly status: boolean;
  readonly build: boolean;
}

const VALID_SIZES: readonly Ring0SandboxSize[] = ["micro", "small", "default", "large", "xlarge"];

export function parseRing0DeployArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Ring0DeployOptions {
  const normalizedArgv = argv[0] === "--" ? argv.slice(1) : [...argv];
  const envVlan = env.KILN_WORKER_VLAN?.trim();
  const { values } = parseArgs({
    args: normalizedArgv,
    options: {
      name: { type: "string", default: env.KILN_RING0_HOST_NAME?.trim() || DEFAULT_HOST_NAME },
      vlan: { type: "string" },
      size: { type: "string", default: DEFAULT_SIZE },
      "idle-hibernate-secs": { type: "string", default: String(DEFAULT_IDLE_HIBERNATE_SECS) },
      "env-file": { type: "string" },
      "public-url": { type: "string" },
      "tailscale-allow": { type: "string", multiple: true },
      status: { type: "boolean", default: false },
      "no-build": { type: "boolean", default: false },
    },
    strict: true,
  });
  if (!VALID_SIZES.includes(values.size as Ring0SandboxSize)) {
    throw new Error(`Invalid --size "${values.size}": expected one of ${VALID_SIZES.join(", ")}`);
  }
  const idleHibernateSecs = Number(values["idle-hibernate-secs"]);
  if (!Number.isInteger(idleHibernateSecs) || idleHibernateSecs < 0) {
    throw new Error(`--idle-hibernate-secs must be a non-negative integer`);
  }
  const cliVlan = values.vlan?.trim();
  const vlanExplicit = Boolean(cliVlan || envVlan);
  return {
    name: values.name.trim(),
    vlan: cliVlan || envVlan || DEFAULT_VLAN_SLUG,
    vlanExplicit,
    size: values.size as Ring0SandboxSize,
    idleHibernateSecs,
    ...(values["env-file"] ? { envFile: values["env-file"] } : {}),
    ...(values["public-url"] ? { publicUrl: values["public-url"].trim().replace(/\/+$/, "") } : {}),
    tailscaleAllow: values["tailscale-allow"] ?? [],
    status: values.status,
    build: !values["no-build"],
  };
}

/** Resolves the target VLAN: explicit `--vlan`/`KILN_WORKER_VLAN` wins, else an existing host's VLAN, else default. */
export function resolveTargetVlan(
  options: Pick<Ring0DeployOptions, "vlan" | "vlanExplicit">,
  existingHost?: { readonly vlan_slug?: string | null },
): string {
  if (options.vlanExplicit) return options.vlan;
  const existingSlug = existingHost?.vlan_slug?.trim();
  return existingSlug || options.vlan;
}

/** Builds the remote install/build shell script, preserving `.eve` and (on `--no-build`) `.output`. */
export function buildInstallCommand(input: {
  readonly codeUrl: string;
  readonly build: boolean;
  readonly readyToStartAgent: boolean;
  readonly agentLifecycle: readonly string[];
}): string {
  const buildStep = input.build
    ? `node --input-type=module -e 'import { readFileSync } from "node:fs"; import { spawnSync } from "node:child_process"; import { parseEnvFile } from "/opt/kiln/scripts/deploy-ring0.ts"; const env = { ...process.env, ...parseEnvFile(readFileSync("/etc/kiln/kiln.env", "utf8")) }; const res = spawnSync("pnpm", ["exec", "eve", "build"], { stdio: "inherit", env }); process.exit(res.status ?? 1);'`
    : input.readyToStartAgent
      ? 'test -f /opt/kiln/.output/server/index.mjs || { echo "missing /opt/kiln/.output/server/index.mjs; rerun without --no-build" >&2; exit 1; }'
      : "true";
  return [
    "set -euo pipefail",
    `[ "$(pnpm --version 2>/dev/null || true)" = "${PNPM_VERSION}" ] || npm i -g pnpm@${PNPM_VERSION} >/dev/null`,
    "mkdir -p /opt/kiln /var/lib/kiln/board /etc/kiln",
    "systemctl stop kiln-agent.service kiln-board.service 2>/dev/null || true",
    "rm -rf /tmp/kiln-src /tmp/kiln-eve-preserve /tmp/kiln-output-preserve && mkdir -p /tmp/kiln-src",
    `curl -fsSL --retry 3 '${input.codeUrl}' | tar xz --strip-components=1 -C /tmp/kiln-src`,
    "if [ -d /opt/kiln/.eve ]; then mv /opt/kiln/.eve /tmp/kiln-eve-preserve; fi",
    ...(input.build
      ? []
      : ["if [ -d /opt/kiln/.output ]; then mv /opt/kiln/.output /tmp/kiln-output-preserve; fi"]),
    "rm -rf /opt/kiln && mv /tmp/kiln-src /opt/kiln",
    "if [ -d /tmp/kiln-eve-preserve ]; then mv /tmp/kiln-eve-preserve /opt/kiln/.eve; fi",
    ...(input.build
      ? []
      : ["if [ -d /tmp/kiln-output-preserve ]; then mv /tmp/kiln-output-preserve /opt/kiln/.output; fi"]),
    "cd /opt/kiln",
    "pnpm install --frozen-lockfile --ignore-scripts",
    buildStep,
    "systemctl daemon-reload",
    ...input.agentLifecycle,
  ].join("\n");
}

/** Parses KEY=VALUE lines from a `.env` or systemd `EnvironmentFile`, unescaping double-quoted values. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(.)/g, (_match, char: string) => (char === "n" ? "\n" : char));
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** Formats a map of environment variables for a systemd `EnvironmentFile` (`KEY=VALUE`, escaped). */
export function formatSystemdEnv(values: Readonly<Record<string, string>>): string {
  const lines: string[] = [];
  for (const key of Object.keys(values).sort()) {
    const value = values[key];
    if (value === undefined) continue;
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
    lines.push(`${key}="${escaped}"`);
  }
  return `${lines.join("\n")}\n`;
}

/** Systemd unit for the self-hosted SQLite Board server on port 4100. */
export function boardServiceUnit(): string {
  return [
    "[Unit]",
    "Description=Kiln self-hosted SQLite Board server",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    "WorkingDirectory=/opt/kiln",
    "EnvironmentFile=/etc/kiln/kiln.env",
    "ExecStart=/usr/bin/env node /opt/kiln/scripts/board-server.ts",
    "Restart=always",
    "RestartSec=2",
    "StandardOutput=journal",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

/** Systemd unit for the self-hosted Eve agent Nitro server on port 3000. */
export function agentServiceUnit(): string {
  return [
    "[Unit]",
    "Description=Kiln Eve agent server",
    "After=network-online.target kiln-board.service",
    "Wants=kiln-board.service",
    "",
    "[Service]",
    "Type=simple",
    "WorkingDirectory=/opt/kiln",
    "EnvironmentFile=/etc/kiln/kiln.env",
    "Environment=HOST=0.0.0.0",
    `Environment=PORT=${AGENT_PORT}`,
    "Environment=NODE_ENV=production",
    "ExecStart=/usr/bin/env node /opt/kiln/.output/server/index.mjs",
    "Restart=always",
    "RestartSec=2",
    "StandardOutput=journal",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

function readLocalEnv(): Record<string, string> {
  return existsSync(ENV_LOCAL_FILE) ? parseEnvFile(readFileSync(ENV_LOCAL_FILE, "utf8")) : {};
}

function sh(command: string, args: readonly string[]): string {
  return execFileSync(command, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

async function execOrThrow(ring0: Ring0Client, id: string, cmd: string, timeoutSecs = 300): Promise<string> {
  const result = await ring0.exec(id, { cmd, timeout_secs: timeoutSecs });
  if (result.exit_code !== 0) {
    throw new Error(
      `remote command failed (${result.exit_code}): ${(result.stderr || result.stdout).slice(-2_000)}`,
    );
  }
  return result.stdout.trim();
}

async function ensureHostSandbox(
  ring0: Ring0Client,
  options: Ring0DeployOptions,
  existing?: Ring0SandboxRecord,
): Promise<Ring0SandboxRecord> {
  const host =
    existing ??
    (await ring0.listSandboxes()).find(
      (s) => s.name === options.name && s.state !== "stopped" && s.state !== "error",
    );
  if (host) {
    if (host.state === "hibernated") {
      process.stdout.write(`waking ${host.id} (${options.name})...\n`);
      await ring0.wakeSandbox(host.id);
    }
    if (host.idle_hibernate_secs !== options.idleHibernateSecs || host.hard_ttl_secs !== 0) {
      await ring0.updateSandbox(host.id, {
        idle_hibernate_secs: options.idleHibernateSecs,
        hard_ttl_secs: 0,
      });
    }
    return ring0.getSandbox(host.id);
  }
  process.stdout.write(
    `creating Ring0 host microVM "${options.name}" (${options.size}, vlan=${options.vlan})...\n`,
  );
  return ring0.createSandbox({
    name: options.name,
    size: options.size,
    vlan: options.vlan,
    idle_hibernate_secs: options.idleHibernateSecs,
    hard_ttl_secs: 0,
    network_policy: {
      outbound: "open",
      inbound: "open",
      allow_domains: [],
      credentials: [],
      budgets: [],
      approvals: [],
    },
  });
}

async function ensureVlan(ring0: Ring0Client, options: Ring0DeployOptions): Promise<void> {
  const vlans = await ring0.listVlans();
  if (!vlans.some((v) => v.slug === options.vlan || v.id === options.vlan)) {
    process.stdout.write(`creating private VLAN "${options.vlan}"...\n`);
    await ring0.createVlan({ name: options.vlan === "kiln" ? "Kiln" : options.vlan, slug: options.vlan });
  }
  const tsKey = process.env.RING0_TAILSCALE_AUTH_KEY?.trim();
  const status = await ring0.getVlanTailscale(options.vlan);
  if (tsKey) {
    const cidrs =
      options.tailscaleAllow.length > 0
        ? options.tailscaleAllow
        : status.status.allowed_tailnet_cidrs.length > 0
          ? status.status.allowed_tailnet_cidrs
          : [];
    const hostname =
      status.configured && status.status.hostname ? status.status.hostname : `ring0-${options.vlan}`;
    const advertiseVlanRoutes = status.configured ? status.status.advertise_vlan_routes : false;
    const acceptTailnetRoutes = status.configured ? status.status.accept_tailnet_routes : false;
    process.stdout.write(`configuring host-side Tailscale peering on VLAN "${options.vlan}"...\n`);
    await ring0.configureVlanTailscale(options.vlan, {
      auth_key: tsKey,
      hostname,
      advertise_vlan_routes: advertiseVlanRoutes,
      accept_tailnet_routes: acceptTailnetRoutes,
      ...(cidrs.length > 0 ? { allowed_tailnet_cidrs: cidrs } : {}),
    });
  } else if (!status.configured || status.status.state !== "connected") {
    const allowFlags =
      options.tailscaleAllow.length > 0
        ? options.tailscaleAllow.map((cidr) => `--allow-cidr ${cidr}`).join(" ")
        : "--allow-cidr <INFERENCE_TAILSCALE_IP>/32";
    process.stdout.write(
      `note: VLAN "${options.vlan}" Tailscale peering is "${status.status.state}". Connect it with:\n` +
        `  ring0 vlans tailscale connect ${options.vlan} --hostname ring0-${options.vlan} ${allowFlags}\n`,
    );
  }
}

async function printStatus(ring0: Ring0Client, options: Ring0DeployOptions): Promise<void> {
  const host = (await ring0.listSandboxes()).find(
    (s) => s.name === options.name && s.state !== "stopped" && s.state !== "error",
  );
  const targetVlan = resolveTargetVlan(options, host);
  const vlans = await ring0.listVlans();
  const vlan = vlans.find((v) => v.slug === targetVlan || v.id === targetVlan);
  process.stdout.write(`vlan: ${vlan ? `${vlan.slug} (${vlan.id}, ${vlan.cidr})` : "missing"}\n`);
  if (vlan) {
    const ts = await ring0.getVlanTailscale(vlan.id);
    process.stdout.write(
      `tailscale: ${ts.status.state}${ts.status.tailscale_ip ? ` (${ts.status.tailscale_ip})` : ""} allow=[${ts.status.allowed_tailnet_cidrs.join(", ")}]\n`,
    );
  }
  if (!host) {
    process.stdout.write(`host "${options.name}": not created\n`);
    return;
  }
  const edgeOrigin = `https://${host.id}-${AGENT_PORT}.on.ring0.run`;
  process.stdout.write(
    `host: ${host.id} (${host.name}, ${host.size}, ${host.state}, vlan=${host.vlan_slug ?? "-"}, ip=${host.vlan_ip ?? "-"}, idle=${host.idle_hibernate_secs}s)\n`,
  );
  process.stdout.write(`ring0 edge origin:   ${edgeOrigin}\n`);
  if (host.state === "running") {
    const out = await ring0.exec(host.id, {
      cmd: "systemctl is-active kiln-board.service kiln-agent.service || true; echo -n 'next-wake: '; cat /run/ring0/next-wake 2>/dev/null || echo none",
      timeout_secs: 15,
    });
    process.stdout.write(`${out.stdout.trim()}\n`);
  }
}

async function main(): Promise<void> {
  const options = parseRing0DeployArgs(process.argv.slice(2));
  const localEnv = readLocalEnv();
  const apiKey = (process.env.RING0_API_KEY ?? localEnv.RING0_API_KEY ?? "").trim();
  if (!apiKey) throw new Error("Set RING0_API_KEY (in env or .env.local)");
  const ring0 = createRing0Client({ apiKey, apiUrl: process.env.RING0_API_URL });

  if (options.status) {
    await printStatus(ring0, options);
    return;
  }

  if (sh("git", ["status", "--porcelain"])) {
    throw new Error("commit or stash your changes first: Ring0 host and workers run the pushed commit");
  }
  const commit = sh("git", ["rev-parse", "HEAD"]);
  if (!sh("git", ["branch", "-r", "--contains", commit])) {
    throw new Error(`push ${commit.slice(0, 7)} first: Ring0 host and workers download kiln from GitHub`);
  }
  const repo = githubRepo(sh("git", ["remote", "get-url", "origin"]));
  if (!repo) throw new Error("origin is not a GitHub repo");
  const codeUrl = workerCodeUrl(repo, commit);
  const probe = await fetch(codeUrl, { method: "HEAD" });
  if (!probe.ok) {
    throw new Error(`${codeUrl} answered ${probe.status}; the repo must be public for Ring0 downloads`);
  }

  const kilnConfig = existsSync(CONFIG_FILE) ? configSetting(readFileSync(CONFIG_FILE, "utf8")) : undefined;

  const existingHost = (await ring0.listSandboxes()).find(
    (s) => s.name === options.name && s.state !== "stopped" && s.state !== "error",
  );
  const effectiveOptions: Ring0DeployOptions = {
    ...options,
    vlan: resolveTargetVlan(options, existingHost),
  };

  await ensureVlan(ring0, effectiveOptions);
  const host = await ensureHostSandbox(ring0, effectiveOptions, existingHost);
  await ring0.setPreviewPorts(host.id, [
    { port: AGENT_PORT, auth_mode: "public_webhook", label: "kiln-agent" },
  ]);
  const edgeOrigin = `https://${host.id}-${AGENT_PORT}.on.ring0.run`;

  const existingEnvRes = await ring0.exec(host.id, {
    cmd: "cat /etc/kiln/kiln.env 2>/dev/null || true",
    timeout_secs: 15,
  });
  const mergedEnv: Record<string, string> = {
    ...parseEnvFile(existingEnvRes.stdout),
    ...(options.envFile ? parseEnvFile(readFileSync(options.envFile, "utf8")) : {}),
  };
  if (!mergedEnv.RING0_API_KEY) mergedEnv.RING0_API_KEY = apiKey;
  if (!mergedEnv.KILN_BOARD_AGENT_TOKEN) {
    mergedEnv.KILN_BOARD_AGENT_TOKEN = mergedEnv.BOARD_TOKEN || randomBytes(32).toString("hex");
  }
  if (!mergedEnv.KILN_BOARD_WORKER_TOKEN) {
    mergedEnv.KILN_BOARD_WORKER_TOKEN = mergedEnv.WORKER_BOARD_TOKEN || randomBytes(32).toString("hex");
  }
  mergedEnv.BOARD_TOKEN = mergedEnv.KILN_BOARD_AGENT_TOKEN;
  mergedEnv.WORKER_BOARD_TOKEN = mergedEnv.KILN_BOARD_WORKER_TOKEN;
  mergedEnv.BOARD_URL = `http://127.0.0.1:${BOARD_PORT}/api/board`;
  const workerBoardHost = host.vlan_ip?.trim() || `${options.name}.internal`;
  mergedEnv.WORKER_BOARD_URL = `http://${workerBoardHost}:${BOARD_PORT}/api/board`;
  mergedEnv.KILN_BOARD_DIR = "/var/lib/kiln/board";
  mergedEnv.KILN_BOARD_HOST = "0.0.0.0";
  mergedEnv.KILN_BOARD_PORT = String(BOARD_PORT);
  mergedEnv.KILN_DATA_DIR = "/var/lib/kiln";
  mergedEnv.KILN_WORKER_VLAN = effectiveOptions.vlan;
  mergedEnv.KILN_WORKER_CODE = codeUrl;
  const publicUrl = options.publicUrl || mergedEnv.KILN_PUBLIC_URL || edgeOrigin;
  mergedEnv.KILN_PUBLIC_URL = publicUrl;
  mergedEnv.KILN_ENV = "production";
  if (kilnConfig) mergedEnv.KILN_CONFIG = kilnConfig;

  let storageReady = false;
  try {
    storageReady = Boolean(s3ConfigFrom(mergedEnv));
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  const missingSecrets = [
    ...[
      "SLACK_BOT_TOKEN",
      "SLACK_SIGNING_SECRET",
      "INFERENCE_BASE_URL",
      "INFERENCE_API_KEY",
      "WORKER_GH_TOKEN",
    ].filter((name) => !mergedEnv[name]),
    ...(storageReady
      ? []
      : ["R2_ENDPOINT/R2_ACCOUNT_ID + R2_BUCKET + R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY"]),
  ];
  const readyToStartAgent = Boolean(mergedEnv.SLACK_BOT_TOKEN && mergedEnv.SLACK_SIGNING_SECRET);

  await execOrThrow(ring0, host.id, "mkdir -p /etc/kiln /opt/kiln /var/lib/kiln/board", 30);
  await ring0.writeFile(host.id, {
    path: "/etc/kiln/kiln.env",
    content: formatSystemdEnv(mergedEnv),
    mode: 0o600,
  });
  await ring0.writeFile(host.id, {
    path: "/etc/systemd/system/kiln-board.service",
    content: boardServiceUnit(),
    mode: 0o644,
  });
  await ring0.writeFile(host.id, {
    path: "/etc/systemd/system/kiln-agent.service",
    content: agentServiceUnit(),
    mode: 0o644,
  });

  process.stdout.write(`installing commit ${commit.slice(0, 7)} onto ${host.id}...\n`);
  const agentLifecycle = readyToStartAgent
    ? [
        "systemctl enable kiln-board.service kiln-agent.service",
        "systemctl restart kiln-board.service",
        `for i in $(seq 1 20); do curl -fsS http://127.0.0.1:${BOARD_PORT}/healthz >/dev/null && break; sleep 0.5; done`,
        "systemctl restart kiln-agent.service",
        `for i in $(seq 1 30); do curl -fsS http://127.0.0.1:${AGENT_PORT}/ >/dev/null 2>&1 && break; sleep 1; done`,
        "systemctl is-active kiln-board.service kiln-agent.service",
      ]
    : [
        "systemctl enable kiln-board.service",
        "systemctl disable --now kiln-agent.service 2>/dev/null || true",
        "systemctl restart kiln-board.service",
        `for i in $(seq 1 20); do curl -fsS http://127.0.0.1:${BOARD_PORT}/healthz >/dev/null && break; sleep 0.5; done`,
        "systemctl is-active kiln-board.service",
      ];
  const installCmd = buildInstallCommand({
    codeUrl,
    build: effectiveOptions.build,
    readyToStartAgent,
    agentLifecycle,
  });
  await execOrThrow(ring0, host.id, installCmd, 600);

  process.stdout.write(`\ndeployed ${commit.slice(0, 7)} to Ring0 host ${host.id} (${options.name})\n`);
  process.stdout.write(`  Ring0 Edge Origin:   ${edgeOrigin}\n`);
  process.stdout.write(`  Public URL:          ${publicUrl}\n`);
  process.stdout.write(`  Slack Events URL:    ${publicUrl}/eve/v1/slack\n`);
  process.stdout.write(`  Slack Interactivity: ${publicUrl}/slack/interactivity\n`);
  process.stdout.write(`  Worker Board URL:    ${mergedEnv.WORKER_BOARD_URL}\n`);
  if (!readyToStartAgent) {
    process.stdout.write(
      `  Staging mode: kiln-agent.service left stopped until SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET are set (prevents competing with an active deployment on the same Ring0 account).\n`,
    );
  }
  if (missingSecrets.length > 0) {
    process.stdout.write(`  Missing in /etc/kiln/kiln.env: ${missingSecrets.join(", ")}\n`);
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
