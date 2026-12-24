import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Board, ClaimedTask } from "@vercel/board";
import { beforeEach, describe, expect, it } from "vitest";
import { postJob, prioritizeJob } from "../lib/board-jobs.ts";
import {
  CLAUDE_CODE_VERSION,
  maxRunningJobs,
  PI_PACKAGE,
  PI_PREFIX,
  PI_VERSION,
  UV_VERSION,
} from "../lib/config.ts";
import type { ProbeResult } from "../lib/inference.ts";
import {
  ANSWER_WAIT_LABEL,
  FAILED_STARTS_LABEL,
  INFERENCE_KIND,
  type JobSpec,
  KEPT_UNTIL_LABEL,
  NOTICE_LABEL,
  REPORT_LABEL,
  REPORT_PENDING,
  RESUME_LABEL,
  RESUMED_AT_LABEL,
  WAIT_MODEL_LABEL,
  WAIT_SINCE_LABEL,
  WAIT_UNTIL_LABEL,
} from "../lib/jobs.ts";
import {
  CLAIMED_PID_PATH,
  discardKeptMachine,
  failedStartsOf,
  harnessIssue,
  INFERENCE_RECHECK_MS,
  type InferenceNotices,
  LAUNCHES_LABEL,
  type LaunchConfig,
  launchConfig,
  launchMachine,
  logShowsClaim,
  MACHINE_HOME,
  MAX_FAILED_STARTS,
  MAX_INFERENCE_WAIT_MS,
  type MachineDeps,
  machineName,
  machineOf,
  PNPM_VERSION,
  rawDeathTail,
  reconcileMachines,
  START_COMMAND,
  START_MARKER,
  STARTUP_GRACE_MS,
  serversWithSecrets,
  startError,
  startScript,
  TOKEN_HELD_LABEL,
  type TokenNotices,
  unsetEveryJobSecrets,
  WORKER_LOG_PATH,
  WORKER_SETTINGS_PATH,
  WORKER_TEMPLATE_SLUG,
  workerCode,
  workerSettings,
  workerTokenCheck,
} from "../lib/machines.ts";
import { createRing0Client, type Ring0Client } from "../lib/ring0.ts";
import { setSecret } from "../lib/secrets.ts";
import { testBoard } from "./fixtures/board.ts";
import { type FakeMachine, FakeRing0 } from "./fixtures/fake-ring0.ts";

const env = {
  KILN_WORKER_CODE: "https://codeload.github.com/acme/kiln/tar.gz/abc123",
  WORKER_BOARD_TOKEN: "board",
  WORKER_VERCEL_ORG_ID: "team_x",
  WORKER_GH_TOKEN: "ghp_push",
  INFERENCE_BASE_URL: "https://llm.example.com",
  INFERENCE_API_KEY: "sk-endpoint",
  WORKER_AI_GATEWAY_API_KEY: "gateway",
  UNRELATED: "not for workers",
  KILN_CONFIG: JSON.stringify({
    repos: { web: { github: "acme/web", description: "the games site" } },
  }),
};
const config = launchConfig(env) as LaunchConfig;
const everyHarness: LaunchConfig = { ...config, enabled: ["claude", "pi", "opencode"] };

const spec: JobSpec = {
  repo: "web",
  kind: "change",
  title: "Add snow",
  brief: "Make it snow.",
  harness: "claude",
  model: "opus",
  effort: "high",
  origin: { channelId: "C0123", threadTs: "1700000000.000100" },
};

let team: Board;
let fake: FakeRing0;
let ring0: Ring0Client;
let deps: MachineDeps;
let now: number;
const events: { event: string; fields?: Record<string, unknown> }[] = [];

beforeEach(() => {
  team = testBoard();
  fake = new FakeRing0();
  now = Date.now();
  fake.now = () => new Date(now).toISOString();
  events.length = 0;
  ring0 = createRing0Client({ apiKey: "ring0_test", fetch: fake.fetch, retryAttempts: 1 });
  deps = {
    team,
    ring0,
    config: everyHarness,
    log: (event, fields) => events.push({ event, ...(fields ? { fields } : {}) }),
    now: () => now,
  };
});

const message = async (id: string) => (await team.thread(id, { limit: 1 })).message;
const iso = (ms: number) => new Date(ms).toISOString();
const asker = {
  authenticator: "slack-webhook",
  principalType: "user",
  principalId: "slack:T1:U1",
  issuer: "slack:T1",
  userId: "U1",
} as const;

const settingsPath = `${MACHINE_HOME}/${WORKER_SETTINGS_PATH}`;
/** Every settings file written to a machine, oldest first, as the worker would read it. */
const settingsOn = (machine: FakeMachine | undefined): Record<string, string>[] =>
  (machine?.files ?? []).filter((file) => file.path === settingsPath).map((file) => JSON.parse(file.content));
/** The machine named for a job. */
const machineFor = (jobId: string) => fake.machines.find((machine) => machine.name.endsWith(`-${jobId}`));
/** The jobs that have a machine, by the machines' names. */
const jobsWithMachines = () => fake.machines.map((machine) => machine.name.replace(/^kiln-job-[a-z]+-/, ""));

describe("launchConfig", () => {
  it("names what the agent's project is missing", () => {
    expect(launchConfig({})).toBe(
      "set KILN_WORKER_CODE (deploy with pnpm run deploy), WORKER_BOARD_TOKEN, WORKER_VERCEL_ORG_ID, WORKER_GH_TOKEN on the agent's Vercel project",
    );
  });

  it("passes WORKER_ settings to workers under their own names, and nothing else", () => {
    expect(config.settings).toEqual({
      BOARD_TOKEN: "board",
      VERCEL_ORG_ID: "team_x",
      GH_TOKEN: "ghp_push",
      AI_GATEWAY_API_KEY: "gateway",
    });
    expect(config.inference).toEqual({ baseURL: "https://llm.example.com", apiKey: "sk-endpoint" });
    expect(config.jobTimeoutMinutes).toBe(180);
  });

  it("allows self-hosted WORKER_BOARD_URL without WORKER_VERCEL_ORG_ID and carries KILN_WORKER_VLAN", async () => {
    const selfHosted = launchConfig({
      KILN_WORKER_CODE: env.KILN_WORKER_CODE,
      WORKER_BOARD_URL: "http://10.200.2.10:4100/v1",
      WORKER_BOARD_TOKEN: "board",
      WORKER_GH_TOKEN: "ghp_push",
      INFERENCE_BASE_URL: "https://inference.internal",
      INFERENCE_API_KEY: "sk-endpoint",
      KILN_WORKER_VLAN: "kiln",
      KILN_CONFIG: env.KILN_CONFIG,
    }) as LaunchConfig;
    expect(typeof selfHosted).toBe("object");
    expect(selfHosted.settings).toEqual({
      BOARD_URL: "http://10.200.2.10:4100/v1",
      BOARD_TOKEN: "board",
      GH_TOKEN: "ghp_push",
    });
    expect(selfHosted.workerVlan).toBe("kiln");
    const job = await postJob(team, spec);
    const launched = await launchMachine({ ...deps, config: selfHosted }, job.message);
    expect(fake.machine(launched.machine?.id).vlan).toBe("kiln");
  });
});

describe("workerCode", () => {
  it("runs the commit this deployment was built from when Vercel names it, else the one deploy pinned", () => {
    const git = {
      VERCEL_GIT_PROVIDER: "github",
      VERCEL_GIT_REPO_OWNER: "acme",
      VERCEL_GIT_REPO_SLUG: "kiln",
      VERCEL_GIT_COMMIT_SHA: "73f3805",
    };
    expect(workerCode({ ...git, KILN_WORKER_CODE: "https://old" })).toBe(
      "https://codeload.github.com/acme/kiln/tar.gz/73f3805",
    );
    expect(workerCode({ ...git, VERCEL_GIT_PROVIDER: "gitlab", KILN_WORKER_CODE: "https://pinned" })).toBe(
      "https://pinned",
    );
    expect(workerCode({})).toBeUndefined();
    expect((launchConfig({ ...env, KILN_WORKER_CODE: "", ...git }) as LaunchConfig).code).toContain(
      "73f3805",
    );
  });
});

describe("workerSettings", () => {
  it("gives each machine its own harness's credential and not another's", () => {
    const claude = workerSettings("msg_1", "claude", config);
    expect(claude).toMatchObject({
      INFERENCE_BASE_URL: "https://llm.example.com",
      INFERENCE_API_KEY: "sk-endpoint",
      KILN_JOB_ID: "msg_1",
      WORKER_HARNESS: "claude",
      BOARD_PROFILE: "claude",
    });
    expect(claude.AI_GATEWAY_API_KEY).toBeUndefined();
    const opencode = workerSettings("msg_1", "opencode", config);
    expect(opencode.AI_GATEWAY_API_KEY).toBe("gateway");
    expect(opencode.INFERENCE_API_KEY).toBeUndefined();
  });

  it("tells the worker its job's group and secrets by name and description, never their values", () => {
    const secrets = {
      group: "production-read" as const,
      secrets: { DATABASE_URL: "read only", STRIPE_API_KEY: "" },
    };
    expect(
      JSON.parse(workerSettings("msg_1", "claude", config, undefined, secrets).KILN_SECRETS ?? "{}"),
    ).toEqual(secrets);
    expect(workerSettings("msg_1", "claude", config).KILN_SECRETS).toBeUndefined();
  });

  it("sends a job's machine its servers without what only the agent reads", () => {
    const described = launchConfig({
      ...env,
      KILN_CONFIG: JSON.stringify({
        repos: { web: { github: "acme/web", description: "games", mcp: ["sentry"] } },
        mcpServers: { sentry: { url: "https://mcp.sentry.dev/mcp", description: "Sentry" } },
      }),
    }) as LaunchConfig;
    expect(JSON.parse(workerSettings("msg_1", "claude", described, "web").KILN_MCP_SERVERS ?? "{}")).toEqual({
      sentry: { url: "https://mcp.sentry.dev/mcp" },
    });
  });

  it("puts a job's work under the machine user's home", () => {
    expect(workerSettings("msg_1", "claude", config).WORK_DIR).toBe("/home/user/work");
  });

  it("gives a job only the MCP servers its group holds every secret for", () => {
    const servers = {
      linear: {
        url: "https://mcp.linear.app/mcp",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
        headers: { Authorization: "Bearer ${LINEAR_API_KEY}" },
      },
      open: { url: "https://open.example/mcp" },
    };
    expect(Object.keys(serversWithSecrets(servers, []))).toEqual(["open"]);
    expect(Object.keys(serversWithSecrets(servers, ["LINEAR_API_KEY"]))).toEqual(["linear", "open"]);
  });

  it("gives a job's machine its own repo and that repo's MCP servers, and no other repo's", () => {
    const withMcp = launchConfig({
      ...env,
      KILN_CONFIG: JSON.stringify({
        repos: {
          web: {
            github: "acme/web",
            description: "games",
            baseBranch: "dev",
            mcp: ["linear"],
          },
          docs: { github: "acme/docs", description: "docs", mcp: ["other"] },
        },
        mcpServers: { linear: { url: "https://mcp.linear.app/mcp" }, other: { command: "x" } },
      }),
    }) as LaunchConfig;
    const settings = workerSettings("msg_1", "opencode", withMcp, "web");
    expect(JSON.parse(settings.KILN_REPO ?? "{}")).toEqual({
      key: "web",
      repos: [{ key: "web", github: "acme/web", baseBranch: "dev" }],
    });
    expect(settings.KILN_AGENT_NAME).toBe("eve");
    expect(JSON.parse(settings.KILN_MCP_SERVERS ?? "{}")).toEqual({
      linear: { url: "https://mcp.linear.app/mcp" },
    });
  });

  describe("servers every job gets", () => {
    const everyJob = (extra: Record<string, string> = {}) =>
      launchConfig({
        ...env,
        ...extra,
        MCP_MEM0_API_KEY: "m0-agent-only",
        KILN_CONFIG: JSON.stringify({
          repos: {
            web: { github: "acme/web", description: "games" },
            docs: { github: "acme/docs", description: "docs" },
          },
          mcpServers: {
            revyl: {
              command: "revyl",
              args: ["mcp", "serve"],
              // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
              env: { REVYL_API_KEY: "${MCP_REVYL_API_KEY}" },
              jobs: { everywhere: true },
            },
            mem0: {
              url: "https://mcp.mem0.ai/mcp/",
              // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
              headers: { Authorization: "Bearer ${MCP_MEM0_API_KEY}" },
              description: "Memory.",
              agent: { everywhere: true },
            },
          },
        }),
      }) as LaunchConfig;

    it("go to every project's jobs, whatever their secret group, with their secrets' values", () => {
      const config = everyJob({ MCP_REVYL_API_KEY: "revyl_sk_1" });
      for (const repo of ["web", "docs"]) {
        const settings = workerSettings("msg_1", "claude", config, repo);
        expect(JSON.parse(settings.KILN_MCP_SERVERS ?? "{}")).toEqual({
          // biome-ignore lint/suspicious/noTemplateCurlyInString: the worker fills it in
          revyl: { command: "revyl", args: ["mcp", "serve"], env: { REVYL_API_KEY: "${MCP_REVYL_API_KEY}" } },
        });
        expect(settings.MCP_REVYL_API_KEY).toBe("revyl_sk_1");
        expect(settings.KILN_SECRETS).toBeUndefined();
      }
    });

    it("never send the agent's own MCP_ secrets to a machine", () => {
      const config = everyJob({ MCP_REVYL_API_KEY: "revyl_sk_1" });
      expect(config.everyJobSecrets).toEqual({ MCP_REVYL_API_KEY: "revyl_sk_1" });
      expect(JSON.stringify(workerSettings("msg_1", "claude", config, "web"))).not.toContain("m0-agent-only");
    });

    it("are left out, and say what to set, while their secrets aren't set on the agent's project", async () => {
      const config = everyJob();
      expect(workerSettings("msg_1", "claude", config, "web").KILN_MCP_SERVERS).toBeUndefined();
      expect(unsetEveryJobSecrets(config)).toEqual({ revyl: ["MCP_REVYL_API_KEY"] });
      expect(unsetEveryJobSecrets(everyJob({ MCP_REVYL_API_KEY: "revyl_sk_1" }))).toEqual({});
      const job = await postJob(team, spec);
      await launchMachine({ ...deps, config }, job.message);
      expect(events.find((e) => e.event === "machines.server_left_out")?.fields).toMatchObject({
        job: job.id,
        server: "revyl",
        unset: ["MCP_REVYL_API_KEY"],
      });
    });
  });

  it("refuses to launch with a KILN_CONFIG it can't read", () => {
    expect(launchConfig({ ...env, KILN_CONFIG: "{nope" })).toMatch(/KILN_CONFIG is not JSON/);
  });

  it("fails a job whose repo was taken out of kiln.config.yaml", async () => {
    const job = await postJob(team, spec);
    const gone = launchConfig({ ...env, KILN_CONFIG: "" }) as LaunchConfig;
    const { failed } = await launchMachine({ ...deps, config: gone }, job.message);
    expect(failed).toMatch(/web is no longer a repo or project in kiln.config.yaml/);
  });

  it("gives a project's job every repo in it, the project's servers, and the configured agent name", () => {
    const project = launchConfig({
      ...env,
      KILN_CONFIG: JSON.stringify({
        name: "Mabel",
        repos: {
          app: { github: "acme/app", description: "the app" },
          cloud: { github: "acme/cloud", description: "the hosted service", baseBranch: "dev" },
        },
        projects: { shop: { description: "Shop", repos: ["app", "cloud"], mcp: ["linear"] } },
        mcpServers: { linear: { url: "https://mcp.linear.app/mcp" } },
      }),
    }) as LaunchConfig;
    const settings = workerSettings("msg_1", "claude", project, "shop");
    expect(JSON.parse(settings.KILN_REPO ?? "{}")).toEqual({
      key: "shop",
      repos: [
        { key: "app", github: "acme/app" },
        { key: "cloud", github: "acme/cloud", baseBranch: "dev" },
      ],
    });
    expect(Object.keys(JSON.parse(settings.KILN_MCP_SERVERS ?? "{}"))).toEqual(["linear"]);
    expect(settings.KILN_AGENT_NAME).toBe("Mabel");
  });

  it("gives a Claude machine the deployment's prompt cache TTL, 5 minutes unless it says otherwise", () => {
    expect(workerSettings("msg_1", "claude", config).KILN_PROMPT_CACHE_TTL).toBe("5m");
    const hour = launchConfig({
      ...env,
      KILN_CONFIG: JSON.stringify({ promptCacheTtl: "1h" }),
    }) as LaunchConfig;
    expect(workerSettings("msg_1", "claude", hour).KILN_PROMPT_CACHE_TTL).toBe("1h");
    expect(workerSettings("msg_1", "pi", hour).KILN_PROMPT_CACHE_TTL).toBeUndefined();
  });

  it("refuses half an inference endpoint rather than run Claude jobs without one", () => {
    expect(launchConfig({ ...env, INFERENCE_API_KEY: "" })).toMatch(
      /INFERENCE_BASE_URL is set without INFERENCE_API_KEY/,
    );
  });

  it("says why a harness can't run", () => {
    expect(harnessIssue("opencode", config)).toMatch(/opencode is off: workers run claude, pi only/);
    expect(harnessIssue("pi", config)).toBeNull();
    const noGateway = {
      ...(launchConfig({ ...env, WORKER_AI_GATEWAY_API_KEY: "" }) as LaunchConfig),
      enabled: everyHarness.enabled,
    };
    expect(harnessIssue("opencode", noGateway)).toMatch(/WORKER_AI_GATEWAY_API_KEY/);
    expect(harnessIssue("claude", config)).toBeNull();
    const noEndpoint = launchConfig({
      ...env,
      INFERENCE_BASE_URL: "",
      INFERENCE_API_KEY: "",
    }) as LaunchConfig;
    expect(harnessIssue("claude", noEndpoint)).toMatch(/INFERENCE_BASE_URL and INFERENCE_API_KEY/);
    expect(harnessIssue("pi", noEndpoint)).toMatch(/pi jobs need INFERENCE_BASE_URL and INFERENCE_API_KEY/);
  });

  it("gives Pi jobs the inference endpoint, as it gives Claude jobs", () => {
    const settings = workerSettings("msg_1", "pi", config, "web");
    expect(settings.INFERENCE_BASE_URL).toBe(
      workerSettings("msg_1", "claude", config, "web").INFERENCE_BASE_URL,
    );
    expect(settings.INFERENCE_API_KEY).toBeTruthy();
    expect(workerSettings("msg_1", "opencode", everyHarness, "web").INFERENCE_API_KEY).toBeUndefined();
  });
});

describe("machine names", () => {
  it("carry the harness and the job, and nothing else on the account reads as a job machine", () => {
    expect(machineName("pi", "msg_1-a")).toBe("kiln-job-pi-msg_1-a");
    const sandbox = {
      id: "sbx-9",
      size: "default" as const,
      state: "running" as const,
      created_at: "2026-01-01T00:00:00Z",
      generation: 3,
      hard_ttl_secs: 3600,
    };
    expect(machineOf({ ...sandbox, name: "kiln-job-pi-msg_1-a" })).toEqual({
      id: "sbx-9",
      harness: "pi",
      job: "msg_1-a",
      size: "medium",
      state: "running",
      createdAt: "2026-01-01T00:00:00Z",
      generation: 3,
      deadline: Date.parse("2026-01-01T01:00:00Z"),
    });
    for (const name of [
      undefined,
      "",
      "kiln-job-",
      "kiln-job-pi",
      "kiln-job-pi-",
      "eve-sbx-ring0-1",
      "x-kiln-job-pi-1",
    ])
      expect(machineOf({ ...sandbox, ...(name === undefined ? {} : { name }) })).toBeUndefined();
  });

  it("give a machine's size kiln's name, and ring0's own for a size kiln doesn't launch", () => {
    const sandbox = {
      id: "sbx-9",
      name: "kiln-job-pi-msg_1-a",
      state: "running" as const,
      created_at: "2026-01-01T00:00:00Z",
      generation: 1,
      hard_ttl_secs: 3600,
    };
    expect(machineOf({ ...sandbox, size: "small" })?.size).toBe("small");
    expect(machineOf({ ...sandbox, size: "default" })?.size).toBe("medium");
    expect(machineOf({ ...sandbox, size: "xlarge" })?.size).toBe("xlarge");
  });
});

describe("startScript", () => {
  const code = "https://codeload.github.com/acme/kiln/tar.gz/abc'123";

  it("parses as bash, for a Claude machine and a Pi machine", () => {
    for (const harness of ["claude", "pi"] as const)
      expect(() => execFileSync("bash", ["-n"], { input: startScript(code, harness) })).not.toThrow();
  });

  it("logs to the worker log and leaves the command that failed, from its first line", () => {
    expect(startScript(code, "claude").split("\n").slice(0, 3)).toEqual([
      "set -euo pipefail",
      `exec >> ${MACHINE_HOME}/${WORKER_LOG_PATH} 2>&1`,
      `trap 'echo "$BASH_COMMAND" > ${MACHINE_HOME}/.kiln/setup-failed' ERR`,
    ]);
  });

  it("sets the machine up as root, locks down the settings file, and hands over to the user", () => {
    const lines = startScript(code, "claude").split("\n");
    const root = lines.slice(lines.indexOf('if [ "$(id -u)" = 0 ]; then') + 1, lines.indexOf("fi"));
    expect(root[0]).toBe(`rm -f ${MACHINE_HOME}/.kiln/setup-failed ${MACHINE_HOME}/${CLAIMED_PID_PATH}`);
    expect(root.some((line) => line.includes("useradd") && line.includes(`--home-dir ${MACHINE_HOME}`))).toBe(
      true,
    );
    const install = root.findIndex((line) => line.includes("apt-get install") && line.includes(" gh "));
    expect(install).toBeGreaterThan(-1);
    expect(
      root.indexOf("echo force-unsafe-io > /etc/dpkg/dpkg.cfg.d/kiln && rm -f /var/lib/man-db/auto-update"),
    ).toBe(install - 1);
    expect(root.some((line) => line.startsWith("command -v google-chrome-stable"))).toBe(true);
    expect(root).toContain("systemctl start docker");
    expect(root).toContain("usermod -aG docker user");
    expect(root).toContain(
      `chmod 700 ${MACHINE_HOME}/.kiln && chmod 600 ${MACHINE_HOME}/${WORKER_SETTINGS_PATH}`,
    );
    expect(root.at(-1)).toBe(
      `exec runuser -u user -- env HOME=${MACHINE_HOME} USER=user LOGNAME=user PATH=${MACHINE_HOME}/.local/bin:$PATH bash ${MACHINE_HOME}/.kiln/start.sh`,
    );
    expect(root.join("\n")).not.toContain("worker/main.ts");
  });

  it("downloads the pinned commit as the user and runs the worker last, in place of the script", () => {
    const lines = startScript(code, "claude").split("\n");
    const user = lines.slice(lines.indexOf("fi") + 1);
    expect(user[0]).toBe("cd ~");
    expect(user).toContain(
      "curl -fsSL --retry 3 'https://codeload.github.com/acme/kiln/tar.gz/abc'\\''123' | tar xz --strip-components=1 -C ~/kiln",
    );
    expect(user.some((line) => line.includes(`bash -s ${CLAUDE_CODE_VERSION}`))).toBe(true);
    expect(user.some((line) => line.includes(`astral.sh/uv/${UV_VERSION}/install.sh`))).toBe(true);
    expect(user.at(-1)).toBe("exec node worker/main.ts < /dev/null");
  });

  it("gets the pinned Pi on a Pi machine, before the worker starts, and only there", () => {
    const pi = startScript("https://example.com/kiln.tgz", "pi").split("\n");
    const line = pi.findIndex((text) => text.includes(PI_PACKAGE));
    expect(line).toBeGreaterThan(pi.indexOf("fi"));
    expect(line).toBeLessThan(pi.findIndex((text) => text.startsWith("exec node worker/main.ts")));
    expect(startScript("https://example.com/kiln.tgz", "claude")).not.toContain(PI_PACKAGE);
  });

  describe("the user's part, run under bash", () => {
    let home: string;
    let bin: string;
    let source: string;

    const stub = async (name: string, body: string) => {
      await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
      await chmod(join(bin, name), 0o755);
    };

    beforeEach(async () => {
      const dir = await mkdtemp(join(tmpdir(), "kiln-start-"));
      home = join(dir, "home");
      bin = join(dir, "bin");
      source = join(dir, "source");
      await mkdir(join(home, ".kiln"), { recursive: true });
      await mkdir(bin, { recursive: true });
      await mkdir(join(source, "kiln-abc123", "worker"), { recursive: true });
      await writeFile(join(source, "kiln-abc123", "worker", "main.ts"), "");
      await stub("claude", `echo "${CLAUDE_CODE_VERSION} (Claude Code)"`);
      await stub("uv", `echo "uv ${UV_VERSION} (test)"`);
      await stub("npx", 'echo "npx $@" >> "$HOME/calls.log"');
      await stub("node", 'echo "node $@ in $PWD" >> "$HOME/calls.log"');
      await stub(
        "curl",
        [
          'case "$*" in',
          `*claude.ai/install.sh*) echo 'echo "claude installer $1" >> "$HOME/calls.log"' ;;`,
          `*astral.sh*) echo 'echo "uv installer" >> "$HOME/calls.log"' ;;`,
          '*) tar czf - -C "$SOURCE" kiln-abc123 ;;',
          "esac",
        ].join("\n"),
      );
    });

    /** Runs what the script does once it is the machine's user, with that user's home in a folder of the test's. */
    const run = () => {
      const lines = startScript("https://example.com/kiln.tgz", "claude").split("\n");
      const script = [...lines.slice(0, 3), ...lines.slice(lines.indexOf("fi") + 1)]
        .join("\n")
        .replaceAll(MACHINE_HOME, home);
      return spawnSync("bash", ["-c", script], {
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SOURCE: source },
      }).status;
    };
    const calls = async () =>
      (await readFile(join(home, "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
    const setupFailed = () => readFile(join(home, ".kiln", "setup-failed"), "utf8").catch(() => "");

    it("leaves the failing command and never runs the worker when the commit can't be downloaded", async () => {
      await stub("curl", "exit 22");
      expect(run()).not.toBe(0);
      expect(await setupFailed()).toMatch(/curl|tar/);
      expect((await calls()).some((call) => call.startsWith("node"))).toBe(false);
    });

    it("unpacks the commit, installs its packages, and runs the worker from it, installing no CLI it already has", async () => {
      expect(run()).toBe(0);
      expect(await calls()).toEqual([
        `npx -y pnpm@${PNPM_VERSION} install --prod --frozen-lockfile --ignore-scripts --prefer-offline`,
        `node worker/main.ts in ${join(home, "kiln")}`,
      ]);
      expect(await setupFailed()).toBe("");
    });

    it("uses the preinstalled pnpm directly without npx when the pinned release is on PATH", async () => {
      await stub(
        "pnpm",
        `if [ "$1" = "--version" ]; then echo "${PNPM_VERSION}"; else echo "pnpm $@" >> "$HOME/calls.log"; fi`,
      );
      expect(run()).toBe(0);
      expect(await calls()).toEqual([
        "pnpm install --prod --frozen-lockfile --ignore-scripts --prefer-offline",
        `node worker/main.ts in ${join(home, "kiln")}`,
      ]);
    });

    it("installs the pinned Claude Code when the machine has another release", async () => {
      await stub("claude", 'echo "2.0.0 (Claude Code)"');
      expect(run()).toBe(0);
      expect((await calls())[0]).toBe(`claude installer ${CLAUDE_CODE_VERSION}`);
      expect(await calls()).not.toContain("uv installer");
    });
  });

  describe("Pi's line", () => {
    const line =
      startScript("https://example.com/kiln.tgz", "pi")
        .split("\n")
        .find((text) => text.includes(PI_PACKAGE)) ?? "";
    let home: string;
    let bin: string;

    beforeEach(async () => {
      const dir = await mkdtemp(join(tmpdir(), "kiln-pi-setup-"));
      home = join(dir, "home");
      bin = join(dir, "bin");
      await mkdir(home, { recursive: true });
      await mkdir(bin, { recursive: true });
      const script = async (name: string, body: string) => {
        await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
        await chmod(join(bin, name), 0o755);
      };
      await script("pi", 'echo "$IMAGE_PI"');
      await script(
        "npm",
        [
          'echo "$@" >> "$HOME/npm.log"',
          'prefix=$(echo "$@" | sed -E "s/.*--prefix ([^ ]+).*/\\1/")',
          'mkdir -p "$prefix/bin" && printf "#!/bin/sh\\necho $PI_VERSION\\n" > "$prefix/bin/pi" && chmod +x "$prefix/bin/pi"',
        ].join("\n"),
      );
    });

    const run = (imagePi: string) =>
      execFileSync("bash", ["-euo", "pipefail", "-c", line], {
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, IMAGE_PI: imagePi, PI_VERSION },
      });
    const installed = () =>
      execFileSync(join(home, PI_PREFIX, "bin", "pi"), { env: { IMAGE_PI: "image" } })
        .toString()
        .trim();
    const npmCalls = async () =>
      (await readFile(join(home, "npm.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);

    it("links the image's own Pi when it is the pinned release, installing nothing", async () => {
      run(PI_VERSION);
      expect(await readlink(join(home, PI_PREFIX, "bin", "pi"))).toBe(join(bin, "pi"));
      expect(await npmCalls()).toEqual([]);
      run(PI_VERSION);
      expect(await npmCalls()).toEqual([]);
    });

    it("installs the pinned release when the image's is another, replacing a link to it", async () => {
      run(PI_VERSION);
      run("0.1.0");
      expect(await npmCalls()).toEqual([
        `i -g --prefix ${join(home, PI_PREFIX)} --ignore-scripts ${PI_PACKAGE}@${PI_VERSION}`,
      ]);
      expect(installed()).toBe(PI_VERSION);
      run("0.1.0");
      expect(await npmCalls()).toHaveLength(1);
    });
  });
});

describe("launchMachine", () => {
  it("fails a job whose harness can't run, so the thread hears why", async () => {
    const job = await postJob(team, { ...spec, harness: "opencode", model: "openai/gpt-6-luna-fast" });
    const { failed } = await launchMachine({ ...deps, config }, job.message);
    expect(failed).toMatch(/opencode is off/);
    const settled = await message(job.id);
    expect(settled.task?.state).toBe("failed");
    expect(settled.labels[REPORT_LABEL]).toBe(REPORT_PENDING);
    expect(fake.machines).toHaveLength(0);
  });

  it("gives up after the machine failed to start too often, saying what the last one said", async () => {
    const job = await postJob(team, spec);
    await team.label(job.id, {
      set: { [FAILED_STARTS_LABEL]: `${MAX_FAILED_STARTS}: job.claim_refused: replace it` },
    });
    const { failed } = await launchMachine(deps, await message(job.id));
    expect(failed).toBe(
      "its worker machine failed to start 3 times; the last one said: job.claim_refused: replace it",
    );
    expect((await message(job.id)).task?.state).toBe("failed");
    expect(fake.machines).toHaveLength(0);
  });

  it("refuses to launch a job whose machine size it doesn't know, rather than pick one for it", async () => {
    const job = await postJob(team, { ...spec, machine: "medium" });
    const root = await message(job.id);
    const huge = { ...root, text: root.text.replace('"machine":"medium"', '"machine":"huge"') };
    expect(huge.text).not.toBe(root.text);
    await expect(launchMachine(deps, huge)).rejects.toThrow(/machine=huge is not one of small, medium/);
    expect(fake.machines).toHaveLength(0);
  });

  it("launches a job on the size it was posted with, and one posted before sizes on the default", async () => {
    const medium = await postJob(team, { ...spec, machine: "medium" });
    await launchMachine(deps, medium.message);
    const small = await postJob(team, { ...spec, machine: "small" });
    await launchMachine(deps, small.message);
    const unsized = await postJob(team, spec);
    expect(unsized.message.text).not.toContain('"machine"');
    await launchMachine(deps, unsized.message);
    expect(fake.machines.map(({ size }) => size)).toEqual(["default", "small", "small"]);
    expect(
      events.filter(({ event }) => event === "machines.launched").map(({ fields }) => fields?.size),
    ).toEqual(["medium", "small", "small"]);
  });

  it("gives up saying no error was logged when the last machine said nothing", async () => {
    const job = await postJob(team, spec);
    await team.label(job.id, { set: { [FAILED_STARTS_LABEL]: String(MAX_FAILED_STARTS) } });
    const { failed } = await launchMachine(deps, await message(job.id));
    expect(failed).toBe("its worker machine failed to start 3 times, and the last one logged no error");
  });

  it("launches nothing and fails nothing while the agent's project lacks settings", async () => {
    const job = await postJob(team, spec);
    const result = await launchMachine({ ...deps, config: "set KILN_WORKER_CODE" }, job.message);
    expect(result).toEqual({});
    expect((await message(job.id)).task?.state).toBe("ready");
    expect(events.map((e) => e.event)).toEqual(["machines.unconfigured"]);
    expect(fake.requests).toEqual([]);
  });

  it("launches nothing, and counts no launch, when the drive can't be read", async () => {
    const job = await postJob(team, spec);
    const failing: MachineDeps = {
      ...deps,
      jobRules: async () => {
        throw new Error("Vercel Blob: service unavailable");
      },
    };
    await expect(launchMachine(failing, job.message)).rejects.toThrow(/service unavailable/);
    expect(fake.machines).toHaveLength(0);
    expect((await message(job.id)).labels).not.toHaveProperty(LAUNCHES_LABEL);
  });

  it("starts a job with no secrets in no environment, awake until its deadline, with its settings in a file", async () => {
    const job = await postJob(team, spec);
    const { machine } = await launchMachine(deps, job.message);
    expect(machine).toMatchObject({ id: "sbx-1", job: job.id, harness: "claude", state: "running" });

    const [launched] = fake.machines;
    expect(launched).toMatchObject({
      name: `kiln-job-claude-${job.id}`,
      size: "small",
      environment: undefined,
      idle_hibernate_secs: 0,
      hard_ttl_secs: STARTUP_GRACE_MS / 1000 + (180 + 30) * 60,
      network_policy: {
        outbound: "open",
        inbound: "ring0-only",
        allow_domains: [],
        credentials: [],
        budgets: [],
        approvals: [],
      },
      starts: 1,
    });
    const create = fake.requests.find((r) => r.method === "POST" && r.path === "/sandboxes");
    expect(create?.body).not.toHaveProperty("environment");
    expect(create?.body).not.toHaveProperty("env_vars");
    expect(fake.environments.size).toBe(0);

    expect(launched?.files.map(({ path, mode }) => ({ path, mode }))).toEqual([
      { path: settingsPath, mode: 0o600 },
      { path: `${MACHINE_HOME}/.kiln/start.sh`, mode: 0o700 },
    ]);
    const [settings] = settingsOn(launched);
    expect(settings).toMatchObject({
      KILN_JOB_ID: job.id,
      GH_TOKEN: "ghp_push",
      INFERENCE_API_KEY: "sk-endpoint",
      WORK_DIR: `${MACHINE_HOME}/work`,
    });
    expect(settings?.UNRELATED).toBeUndefined();
    expect(launched?.files[1]?.content).toBe(startScript(everyHarness.code, "claude"));
    expect(launched?.commands.at(-1)).toBe(START_COMMAND);
    expect(launched?.template).toBe(WORKER_TEMPLATE_SLUG);
    expect(START_COMMAND).toContain(
      `nohup setsid systemd-run --scope --quiet --collect -p OOMPolicy=continue bash ${MACHINE_HOME}/.kiln/start.sh > /dev/null 2>&1 < /dev/null &`,
    );
    expect(launched?.commands.some((command) => command.includes("ghp_push"))).toBe(false);
  });

  it("falls back to the stock image when the custom worker template does not exist yet", async () => {
    fake.missingTemplates.add(WORKER_TEMPLATE_SLUG);
    const job = await postJob(team, spec);
    const result = await launchMachine(deps, job.message);
    expect(result.machine).toBeDefined();
    expect(fake.machines).toHaveLength(1);
    expect(fake.machines[0]?.template).toBeUndefined();
    expect(
      events.some(
        (e) => e.event === "machines.template_unavailable" && e.fields?.template === WORKER_TEMPLATE_SLUG,
      ),
    ).toBe(true);
  });

  it("omits template when KILN_WORKER_TEMPLATE is empty", async () => {
    const disabled = launchConfig({ ...env, KILN_WORKER_TEMPLATE: "" });
    if (typeof disabled === "string") throw new Error(disabled);
    const job = await postJob(team, spec);
    const result = await launchMachine({ ...deps, config: disabled }, job.message);
    expect(result.machine).toBeDefined();
    expect(fake.machines[0]?.template).toBeUndefined();
    expect((await message(job.id)).labels).toMatchObject({ [LAUNCHES_LABEL]: "1" });
  });

  it("starts a job in its group's environment and tells the worker that group's secrets by name and description, never a value", async () => {
    await setSecret(ring0, "web", "production-read", "PROD_READ_DATABASE_URL", "postgres://reader:pw@db/app");
    await setSecret(ring0, "web", "production-write", "PROD_WRITE_DEPLOY_TOKEN", "never-this-one");
    const job = await postJob(team, { ...spec, secrets: "production-read" });
    const labels = {
      "kiln-web-production-read": {
        PROD_READ_DATABASE_URL: { description: "read only", savedBy: "U", savedAt: "t" },
      },
    };
    await launchMachine({ ...deps, secretLabels: async () => labels }, job.message);
    const [launched] = fake.machines;
    expect(launched?.environment).toBe("kiln-web-production-read");
    expect(launched?.env).toEqual({ PROD_READ_DATABASE_URL: "postgres://reader:pw@db/app" });
    const [settings] = settingsOn(launched);
    expect(JSON.parse(settings?.KILN_SECRETS ?? "{}")).toEqual({
      group: "production-read",
      secrets: { PROD_READ_DATABASE_URL: "read only" },
    });
    const toMachines = JSON.stringify(fake.requests.filter((r) => r.path.startsWith("/sandboxes")));
    expect(toMachines).not.toContain("postgres://");
    expect(toMachines).not.toContain("never-this-one");
  });

  it("fails fast without creating an environment or machine when a requested secret group is empty", async () => {
    const job = await postJob(team, { ...spec, secrets: "staging" });
    const outcome = await launchMachine(deps, job.message);
    expect(outcome.failed).toMatch(/staging secret group has no secrets saved in ring0/);
    expect(fake.environments.size).toBe(0);
    expect(fake.requests.filter((r) => r.method === "PUT" && r.path.startsWith("/environments"))).toEqual([]);
    expect(fake.machines).toHaveLength(0);
    const updated = (await team.thread(job.id, { limit: 1 })).message;
    expect(updated.task?.state).toBe("failed");
    expect(updated.task?.reason).toMatch(/staging secret group has no secrets saved in ring0/);
    expect(updated.labels.report).toBe("pending");
    expect(events.find((e) => e.event === "machines.job_failed")?.fields).toMatchObject({
      job: job.id,
      reason: expect.stringMatching(/staging secret group has no secrets/),
    });
  });

  it("gives the machine an upload URL for its trajectory, good until the machine's own deadline", async () => {
    const issued: { pathname: string; validUntil: number }[] = [];
    const trajectoryUrl = async (pathname: string, validUntil: number) => {
      issued.push({ pathname, validUntil });
      return `https://blob.example/put?pathname=${pathname}`;
    };
    const job = await postJob(team, spec);
    await launchMachine({ ...deps, trajectoryUrl }, job.message);
    expect(issued).toEqual([
      {
        pathname: `kiln/trajectories/web/${job.id}/${new Date(now)
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z")
          .replaceAll(":", "-")}.tar.gz`,
        validUntil: now + STARTUP_GRACE_MS + (180 + 30) * 60_000,
      },
    ]);
    expect(settingsOn(fake.machines[0])[0]?.KILN_TRAJECTORY_URL).toBe(
      `https://blob.example/put?pathname=${issued[0]?.pathname}`,
    );
  });

  it("launches without a trajectory when Blob won't presign one, and says so", async () => {
    const job = await postJob(team, spec);
    const { machine } = await launchMachine(
      {
        ...deps,
        trajectoryUrl: async () => {
          throw new Error("Vercel Blob: forbidden");
        },
      },
      job.message,
    );
    expect(machine).toBeDefined();
    expect(settingsOn(fake.machines[0])[0]?.KILN_TRAJECTORY_URL).toBeUndefined();
    expect(events).toContainEqual({
      event: "machines.trajectory_url_failed",
      fields: { job: job.id, error: "Error: Vercel Blob: forbidden" },
    });
  });

  it("sends no rules setting when the drive has none", async () => {
    const job = await postJob(team, spec);
    await launchMachine({ ...deps, jobRules: async () => "" }, job.message);
    expect(settingsOn(fake.machines[0])[0]).not.toHaveProperty("KILN_JOB_RULES");
  });
});

describe("two machines named for one job", () => {
  it("leaves one machine and one worker when two launches race", async () => {
    const job = await postJob(team, spec);
    await Promise.all([launchMachine(deps, job.message), launchMachine(deps, job.message)]);
    expect(fake.machines).toHaveLength(1);
    expect(fake.machines[0]?.starts).toBe(1);
  });

  it("keeps the earliest for a launch that finds one already there: its own is deleted and no second worker starts", async () => {
    const job = await postJob(team, spec);
    const first = await launchMachine(deps, job.message);
    now += 1_000;
    const second = await launchMachine(deps, await message(job.id));
    expect(first.machine?.id).toBe("sbx-1");
    expect(second.machine?.id).toBe("sbx-1");
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-1"]);
    expect(fake.machine("sbx-1").starts).toBe(1);
    expect(settingsOn(fake.machine("sbx-1"))).toHaveLength(1);
    expect(events).toContainEqual({
      event: "machines.duplicate_deleted",
      fields: { job: job.id, machine: "sbx-2", kept: "sbx-1" },
    });
  });

  it("are brought back to the earliest by the next reconcile, which starts nothing again", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    now += 1_000;
    await ring0.createSandbox({ name: machineName("claude", job.id) });
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([
      { machine: "sbx-2", job: job.id, why: "an earlier machine has its job" },
    ]);
    expect(result.launched).toEqual([]);
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-1"]);
    expect(fake.machine("sbx-1").starts).toBe(1);
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBeUndefined();
  });

  it("give the job to the later one when ring0 stopped the earliest", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    fake.machine("sbx-1").state = "stopped";
    now += 1_000;
    await ring0.createSandbox({ name: machineName("claude", job.id) });
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([{ machine: "sbx-1", job: job.id, why: "ring0 reports it as stopped" }]);
    expect(result.launched).toEqual([]);
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-2"]);
    expect(fake.machine("sbx-2").starts).toBe(1);
  });
});

/** A ring0 client whose next file write fails, once, when armed: a worker start that breaks after its marker. */
function flakyWrites() {
  const state = { armed: false };
  const fetchFn: typeof fetch = async (input, init) => {
    if (state.armed && init?.method === "PUT" && String(input).endsWith("/files")) {
      state.armed = false;
      return Response.json({ error: "internal", message: "disk full" }, { status: 500 });
    }
    return fake.fetch(input, init);
  };
  return { state, ring0: createRing0Client({ apiKey: "ring0_test", fetch: fetchFn, retryAttempts: 1 }) };
}

describe("starting a machine's worker", () => {
  it("gives its marker back when the start fails, so the next reconcile starts the worker on the same machine", async () => {
    const flaky = flakyWrites();
    const job = await postJob(team, spec);
    flaky.state.armed = true;
    const first = await reconcileMachines({ ...deps, ring0: flaky.ring0 });
    expect(first).toMatchObject({ launched: [], waiting: [job.id], failed: [] });
    const machine = fake.machine("sbx-1");
    expect(machine.starts).toBe(0);
    expect(machine.folders.size).toBe(0);
    expect(machine.commands.at(-1)).toBe(`rmdir ${START_MARKER}1`);
    expect(events.find((e) => e.event === "machines.launch_failed")?.fields).toMatchObject({
      job: job.id,
      error: expect.stringContaining("disk full"),
    });

    const second = await reconcileMachines({ ...deps, ring0: flaky.ring0 });
    expect(second).toMatchObject({ launched: [], waiting: [], deleted: [] });
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-1"]);
    expect(machine.starts).toBe(1);
    expect(events.map((e) => e.event)).toContain("machines.worker_started");
    expect((await message(job.id)).labels[LAUNCHES_LABEL]).toBe("1");
  });

  it("counts no worker started on a machine that can't put it in a scope of its own, and tries again", async () => {
    const job = await postJob(team, spec);
    await launchMachine(deps, job.message);
    const machine = fake.machine("sbx-1");
    machine.folders.clear();
    machine.starts = 0;
    events.length = 0;
    fake.noSystemd.add("sbx-1");

    await reconcileMachines(deps);
    expect(machine.starts).toBe(0);
    expect(machine.folders.size).toBe(0);
    expect(events.map((e) => e.event)).not.toContain("machines.worker_started");
    expect(JSON.stringify(events)).toContain("exited 127");

    fake.noSystemd.delete("sbx-1");
    await reconcileMachines(deps);
    expect(machine.starts).toBe(1);
    expect(events.map((e) => e.event)).toContain("machines.worker_started");
  });

  it("happens once, however many reconciles find its job still unclaimed", async () => {
    await postJob(team, spec);
    await reconcileMachines(deps);
    await reconcileMachines(deps);
    await reconcileMachines(deps);
    const machine = fake.machine("sbx-1");
    expect(machine.starts).toBe(1);
    expect(settingsOn(machine)).toHaveLength(1);
    expect([...machine.folders]).toEqual([`${START_MARKER}1`]);
    expect(events.filter((e) => e.event === "machines.worker_started")).toHaveLength(1);
  });
});

describe("reconcileMachines", () => {
  it("launches nothing for a job someone other than the agent posted", async () => {
    await postJob(team.as("intruder"), spec);
    const result = await reconcileMachines(deps);
    expect(result).toEqual({
      launched: [],
      resumed: [],
      hibernated: [],
      deleted: [],
      failed: [],
      waiting: [],
      inferenceHeld: false,
      tokenHeld: false,
    });
    expect(fake.machines).toHaveLength(0);
  });

  it("leaves a job ready when ring0 has no room for its machine, counting no launch and no failed start, and launches it the next minute", async () => {
    const job = await postJob(team, spec);
    fake.refuseCreate = { status: 429, error: "resource_exhausted" };
    const refused = await reconcileMachines(deps);
    expect(refused).toMatchObject({ launched: [], waiting: [job.id], failed: [] });
    expect(fake.machines).toHaveLength(0);
    expect(events.find((e) => e.event === "machines.capacity_refused")?.fields).toMatchObject({
      job: job.id,
      error: expect.stringContaining("429 resource_exhausted"),
    });
    expect(events.map((e) => e.event)).not.toContain("machines.launch_failed");
    const held = await message(job.id);
    expect(held.labels[FAILED_STARTS_LABEL]).toBeUndefined();
    expect(held.labels).not.toHaveProperty(LAUNCHES_LABEL);
    expect(held.task?.state).toBe("ready");

    expect((await reconcileMachines(deps)).launched).toEqual([job.id]);
    expect(fake.machines).toHaveLength(1);
    expect((await message(job.id)).labels[LAUNCHES_LABEL]).toBe("1");
  });

  it("asks ring0 for nothing more in a pass once it has no room, and launches every job the next minute", async () => {
    const first = await postJob(team, spec);
    const second = await postJob(team, { ...spec, title: "Snow again" });
    fake.refuseCreate = { status: 429, error: "resource_exhausted" };
    const refused = await reconcileMachines(deps);
    expect(refused).toMatchObject({ launched: [], waiting: [first.id, second.id], failed: [] });
    expect(fake.requests.filter((r) => r.method === "POST" && r.path === "/sandboxes")).toHaveLength(1);
    expect(events.filter((e) => e.event === "machines.capacity_refused")).toHaveLength(1);
    expect(fake.machines).toHaveLength(0);

    expect((await reconcileMachines(deps)).launched).toEqual([first.id, second.id]);
  });

  it("keeps launching the other jobs after a create that failed for another reason", async () => {
    const first = await postJob(team, spec);
    const second = await postJob(team, { ...spec, title: "Snow again" });
    fake.refuseCreate = { status: 500, error: "internal" };
    const result = await reconcileMachines(deps);
    expect(result).toMatchObject({ launched: [second.id], waiting: [first.id], failed: [] });
    expect(events.find((e) => e.event === "machines.launch_failed")?.fields).toMatchObject({
      job: first.id,
      error: expect.stringContaining("500 internal"),
    });
    expect(events.map((e) => e.event)).not.toContain("machines.capacity_refused");
  });

  it("never touches a microVM that isn't a job machine, whatever its state", async () => {
    fake.others = [
      { id: "sbx-agent", name: "eve-sbx-ring0-thread", state: "running", created_at: iso(now) },
      { id: "sbx-runner", name: "ring0-runner-7", state: "stopped", created_at: iso(now) },
      { id: "sbx-unnamed", state: "error", created_at: iso(now) },
      { id: "sbx-near", name: "kiln-job-", state: "hibernated", created_at: iso(now) },
    ];
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.complete("done"));
    const result = await reconcileMachines(deps);
    expect(result.deleted.map((d) => d.machine)).toEqual(["sbx-1"]);
    expect(await discardKeptMachine(deps, job.id)).toBe(false);
    expect(fake.requests.filter((r) => /sbx-(agent|runner|unnamed|near)/.test(r.path))).toEqual([]);
  });

  it("starts a priority job before older queued jobs, and a job moved up later the same way", async () => {
    const limit = maxRunningJobs;
    const queued = [];
    for (let i = 0; i < limit + 2; i++) queued.push(await postJob(team, { ...spec, title: `Snow ${i}` }));
    const urgent = await postJob(team, { ...spec, title: "Fix the email going out at 1pm", priority: true });
    const first = await reconcileMachines(deps);
    expect(first.launched).toContain(urgent.id);
    expect(first.launched).toHaveLength(limit);
    expect(first.waiting).toEqual(queued.slice(limit - 1).map((job) => job.id));

    const moved = queued.at(-1);
    await prioritizeJob(team, moved?.id ?? "");
    const done = machineFor(urgent.id);
    if (done) fake.machines.splice(fake.machines.indexOf(done), 1);
    const claim = await team.tasks.claim(urgent.id, { lease: 60 });
    await claim.complete("done");
    const second = await reconcileMachines(deps);
    expect(second.launched).toEqual([moved?.id]);
  });

  it("puts a prioritizeJob bump ahead of older priority: true jobs and earlier bumps", async () => {
    const limit = maxRunningJobs;
    const running = [];
    for (let i = 0; i < limit; i++) running.push(await postJob(team, { ...spec, title: `Running ${i}` }));
    await reconcileMachines(deps);

    const olderPriority = await postJob(team, { ...spec, title: "Older priority", priority: true });
    const earlierBump = await postJob(team, { ...spec, title: "Earlier bump", priority: true });
    const latestBump = await postJob(team, { ...spec, title: "Urgent lookup", priority: true });

    await prioritizeJob(team, earlierBump.id, now + 1_000);
    await prioritizeJob(team, latestBump.id, now + 2_000);

    const firstDone = running[0];
    const doneMachine = machineFor(firstDone?.id ?? "");
    if (doneMachine) fake.machines.splice(fake.machines.indexOf(doneMachine), 1);
    const claim = await team.tasks.claim(firstDone?.id ?? "", { lease: 60 });
    await claim.complete("done");

    const next = await reconcileMachines(deps);
    expect(next.launched).toEqual([latestBump.id]);
    expect(next.waiting).toEqual([earlierBump.id, olderPriority.id]);
  });

  it("moves up only a queued job", async () => {
    const job = await postJob(team, spec);
    const claim = await team.tasks.claim(job.id, { lease: 60 });
    await claim.fail("boom");
    await expect(prioritizeJob(team, job.id)).rejects.toThrow(/only a queued or waiting job can move up/);
  });

  it("launches a machine for each ready job, up to one limit shared by every harness", async () => {
    const claude = [];
    for (let i = 0; i < maxRunningJobs - 1; i++)
      claude.push(await postJob(team, { ...spec, title: `Snow ${i}` }));
    const research = await postJob(team, {
      ...spec,
      kind: "investigate",
      harness: "opencode",
      model: "openai/gpt-6-luna-fast",
    });
    const overClaude = await postJob(team, { ...spec, title: "One too many" });
    const overOther = await postJob(team, { ...spec, harness: "opencode", model: "openai/gpt-6-luna-fast" });
    const result = await reconcileMachines(deps);
    expect(result.launched.sort()).toEqual([...claude, research].map((job) => job.id).sort());
    expect(result.waiting).toEqual([overClaude.id, overOther.id]);
    expect(fake.machines).toHaveLength(maxRunningJobs);
    expect(machineFor(research.id)?.name).toBe(`kiln-job-opencode-${research.id}`);

    const again = await reconcileMachines(deps);
    expect(again.launched).toEqual([]);
    expect(fake.machines).toHaveLength(maxRunningJobs);
  });

  it("launches nothing for a job waiting on prerequisites until those prerequisites complete", async () => {
    const first = await postJob(team, { ...spec, kind: "investigate", title: "Investigate" });
    const second = await postJob(team, { ...spec, title: "Fix" }, [], { needs: [first.id] });
    const before = await reconcileMachines(deps);
    expect(before.launched).toEqual([first.id]);
    expect(jobsWithMachines()).toEqual([first.id]);

    const claim = await team.as("claude").tasks.claim(first.id, { lease: 60 });
    await claim.complete("Found root cause");

    const after = await reconcileMachines(deps);
    expect(after.launched).toEqual([second.id]);
    expect(jobsWithMachines()).toEqual([second.id]);
  });

  it("deletes the machine once its job is over, and starts the next job", async () => {
    const first = await postJob(team, spec);
    for (let i = 1; i < maxRunningJobs; i++) await postJob(team, { ...spec, title: `Snow ${i}` });
    const next = await postJob(team, { ...spec, title: "Most snow" });
    await reconcileMachines(deps);
    const machine = machineFor(first.id)?.id;
    const claim = await team.as("claude").tasks.claim(first.id, { lease: 60 });
    await claim.complete("done");

    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([{ machine, job: first.id, why: "its job is over" }]);
    expect(result.launched).toEqual([next.id]);
    expect(jobsWithMachines()).not.toContain(first.id);
  });

  it("deletes the machine of a job waiting for an answer, and of a canceled job", async () => {
    const asked = await postJob(team, spec);
    const canceled = await postJob(team, {
      ...spec,
      kind: "investigate",
      harness: "opencode",
      model: "openai/gpt-6-luna-fast",
    });
    await reconcileMachines(deps);
    const claim = await team.as("claude").tasks.claim(asked.id, { lease: 60 });
    await claim.block("which shade of white?", { kind: "needs_input" });
    await team.tasks.cancel(canceled.id, "never mind");

    const result = await reconcileMachines(deps);
    expect(result.deleted.map((d) => d.why).sort()).toEqual([
      "its job is over",
      "its job is waiting for an answer",
    ]);
    expect(fake.machines).toHaveLength(0);
  });

  it("deletes the machine of a job paused for secrets, which only a new machine would have", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.block("Set LINEAR_API_KEY for web.", { kind: "needs_secret" }));
    const result = await reconcileMachines(deps);
    expect(result.deleted[0]?.why).toBe("its job is waiting for an answer");
    expect(result.hibernated).toEqual([]);
    expect(fake.machines).toHaveLength(0);
  });

  it("replaces a machine whose worker never claimed the job, counting the failed start", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    now += STARTUP_GRACE_MS + 1;
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([
      { machine: "sbx-1", job: job.id, why: "its worker never claimed the job" },
    ]);
    expect(result.launched).toEqual([job.id]);
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-2"]);
    expect((await message(job.id)).labels).toMatchObject({
      [LAUNCHES_LABEL]: "2",
      [FAILED_STARTS_LABEL]: "1",
    });
    expect(failedStartsOf((await message(job.id)).labels)).toEqual({ count: 1 });
  });

  it("fails the job on the pass that deletes its last failed machine, with that machine's error", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    let result: Awaited<ReturnType<typeof reconcileMachines>> | undefined;
    for (let start = 1; start <= MAX_FAILED_STARTS; start++) {
      const [machine] = fake.machines;
      if (machine)
        machine.log = JSON.stringify({ at: "t", event: "job.claim_refused", fix: `replace it ${start}` });
      now += STARTUP_GRACE_MS + 1;
      result = await reconcileMachines(deps);
    }
    expect(result?.failed).toEqual([job.id]);
    expect(fake.machines).toHaveLength(0);
    const settled = await message(job.id);
    expect(settled.labels[LAUNCHES_LABEL]).toBe(String(MAX_FAILED_STARTS));
    expect(settled.task?.state).toBe("failed");
    expect(events).toContainEqual({
      event: "machines.job_failed",
      fields: {
        job: job.id,
        reason:
          "its worker machine failed to start 3 times; the last one said: job.claim_refused: replace it 3",
      },
    });
  });

  it("records the worker's last error from its log before deleting a machine that never claimed the job", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    fake.machine("sbx-1").log = [
      "npm warn install-scripts 1 package has install scripts",
      JSON.stringify({ at: "t", event: "worker.ready", task: job.id }),
      JSON.stringify({
        at: "t",
        event: "job.claim_refused",
        error: "Not authorized",
        fix: "replace WORKER_BOARD_TOKEN",
      }),
      JSON.stringify({ at: "t", event: "worker.done", task: job.id }),
    ].join("\n");
    now += STARTUP_GRACE_MS + 1;
    await reconcileMachines(deps);
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBe(
      "1: job.claim_refused: replace WORKER_BOARD_TOKEN",
    );
    expect(events).toContainEqual({
      event: "machines.start_failed",
      fields: { job: job.id, machine: "sbx-1", error: "job.claim_refused: replace WORKER_BOARD_TOKEN" },
    });
  });

  it("replaces a machine whose start script failed at once, counting the failed start with the command that failed", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    fake.machine("sbx-1").setupFailed = "curl -fsSL 'https://codeload.github.com/acme/kiln/tar.gz/abc123'";
    const result = await reconcileMachines(deps);
    const why = "setup failed: curl -fsSL 'https://codeload.github.com/acme/kiln/tar.gz/abc123'";
    expect(result.deleted).toEqual([{ machine: "sbx-1", job: job.id, why }]);
    expect(result.launched).toEqual([job.id]);
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-2"]);
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBe(`1: ${why}`);
    expect(events).toContainEqual({
      event: "machines.start_failed",
      fields: { job: job.id, machine: "sbx-1", error: why },
    });
  });

  it("cuts a long failing command to what a label holds", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    fake.machine("sbx-1").setupFailed = `apt-get install ${"x".repeat(400)}`;
    await reconcileMachines(deps);
    const label = (await message(job.id)).labels[FAILED_STARTS_LABEL] ?? "";
    expect(label).toMatch(/^1: setup failed: apt-get install x+…$/);
    expect(Buffer.byteLength(label)).toBeLessThanOrEqual(256);
  });

  it("replaces a machine whose worker died mid-run at once, preserves its log tail on the job thread, and reports mid-run death instead of failed start", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    let result: Awaited<ReturnType<typeof reconcileMachines>> | undefined;
    for (let attempt = 1; attempt <= MAX_FAILED_STARTS; attempt++) {
      const [machine] = fake.machines;
      if (machine) {
        machine.workerDied = true;
        machine.log = [
          JSON.stringify({ at: "t", event: "worker.ready", task: job.id }),
          JSON.stringify({ at: "t", event: "job.claimed", task: job.id }),
          JSON.stringify({ at: "t", event: "job.harness", harness: "pi" }),
          `Session terminated, killing shell... ...killed. (attempt ${attempt})`,
        ].join("\n");
      }
      result = await reconcileMachines(deps);
    }
    expect(result?.failed).toEqual([job.id]);
    expect(fake.machines).toHaveLength(0);
    const thread = await team.thread(job.id, { limit: 20 });
    expect(thread.message.task?.state).toBe("failed");
    expect(thread.message.task?.reason).toBe(
      "its worker stopped mid-run 3 times; the last one said: Session terminated, killing shell... ...killed. (attempt 3)",
    );
    expect(thread.replies.filter((reply) => reply.text.includes("**Worker stopped mid-run**"))).toHaveLength(
      3,
    );
    expect(thread.replies.at(-1)?.text).toContain(
      "Session terminated, killing shell... ...killed. (attempt 3)",
    );
  });

  it("leaves a running job's machine alone", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await team.as("claude").tasks.claim(job.id, { lease: 300 });
    now += STARTUP_GRACE_MS * 3;
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([]);
    expect(fake.machines).toHaveLength(1);
  });
});

describe("a running job's machine and ring0's deadline", () => {
  const minutes = 60_000;
  const run = (180 + 30) * 60;
  const patches = () => fake.requests.filter((request) => request.method === "PATCH");

  it("is left running, and still counted, when ring0 refuses to move its deadline", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await team.as("claude").tasks.claim(job.id, { lease: 300 });
    now += 31 * minutes;
    const refusing = createRing0Client({
      apiKey: "ring0_test",
      retryAttempts: 1,
      fetch: async (input, init) =>
        init?.method === "PATCH"
          ? Response.json({ error: "node_unavailable", message: "no node" }, { status: 503 })
          : fake.fetch(input, init),
    });
    const queued = [];
    for (let i = 1; i < maxRunningJobs + 1; i++)
      queued.push(await postJob(team, { ...spec, title: `Snow ${i}` }));
    const result = await reconcileMachines({ ...deps, ring0: refusing });
    expect(result.deleted).toEqual([]);
    expect(result.launched).toHaveLength(maxRunningJobs - 1);
    expect(fake.machine("sbx-1")).toMatchObject({ state: "running", hard_ttl_secs: 30 * 60 + run });
    expect(events.find((e) => e.event === "machines.action_failed")?.fields).toMatchObject({
      machine: "sbx-1",
      act: "keep",
      error: expect.stringContaining("503 node_unavailable"),
    });
    expect(events.map((e) => e.event)).not.toContain("machines.deadline_extended");
  });

  it("moves to an hour past a run's life once the machine has less than a run's life left, and says so", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const created = now;
    await team.as("claude").tasks.claim(job.id, { lease: 300 });

    now += 30 * minutes;
    await reconcileMachines(deps);
    expect(patches()).toEqual([]);

    now += minutes;
    await reconcileMachines(deps);
    const life = 31 * 60 + run + 60 * 60;
    expect(fake.machine("sbx-1").hard_ttl_secs).toBe(life);
    expect(events.filter((e) => e.event === "machines.deadline_extended").map((e) => e.fields)).toEqual([
      { job: job.id, machine: "sbx-1", until: iso(created + life * 1000) },
    ]);

    now += 59 * minutes;
    await reconcileMachines(deps);
    expect(patches()).toHaveLength(1);
    now += 2 * minutes;
    await reconcileMachines(deps);
    expect(patches()).toHaveLength(2);
    expect(fake.machine("sbx-1").hard_ttl_secs).toBe(92 * 60 + run + 60 * 60);
  });

  it("stays where it is for a machine whose job isn't running on it", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    now += 100 * minutes;
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
      [ANSWER_WAIT_LABEL]: iso(now + 5 * minutes),
    });
    const result = await reconcileMachines(deps);
    expect(result).toMatchObject({ hibernated: [], deleted: [] });
    expect(fake.machine("sbx-1").state).toBe("running");
    expect(patches()).toEqual([]);
  });
});

describe("a machine ring0 lists and answers node_not_found for", () => {
  it("stays the job's, so no second machine is made for it, and each refusal is logged", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    fake.lost.add("sbx-1");
    const result = await reconcileMachines(deps);
    expect(result).toMatchObject({ launched: [], deleted: [] });
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-1"]);
    expect(
      fake.requests.filter((request) => request.method === "POST" && request.path === "/sandboxes"),
    ).toHaveLength(1);
    expect(events.find((e) => e.event === "machines.action_failed")?.fields).toMatchObject({
      machine: "sbx-1",
      act: "start",
      error: expect.stringContaining("404 node_not_found"),
    });
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBeUndefined();
  });

  it("is replaced once its start has taken too long, counted as a failed start", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    fake.lost.add("sbx-1");
    now += STARTUP_GRACE_MS + 1;
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([
      { machine: "sbx-1", job: job.id, why: "its worker never claimed the job" },
    ]);
    expect(result.launched).toEqual([job.id]);
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-2"]);
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBe("1");
  });
});

describe("a machine ring0 stopped, or that broke", () => {
  it("is deleted and counted as a failed start when its job never started, then replaced", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    fake.machine("sbx-1").state = "error";
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([{ machine: "sbx-1", job: job.id, why: "ring0 reports it as error" }]);
    expect(result.launched).toEqual([job.id]);
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBe("1");
  });

  it("is deleted without counting a failed start when its job was running on it", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await team.as("claude").tasks.claim(job.id, { lease: 300 });
    fake.machine("sbx-1").state = "stopped";
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([{ machine: "sbx-1", job: job.id, why: "ring0 reports it as stopped" }]);
    expect(result.launched).toEqual([]);
    expect(fake.machines).toHaveLength(0);
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBeUndefined();
  });

  it("takes a failed job's kept work with it, so a retry starts over", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.fail("boom"), { [RESUME_LABEL]: "ses-1" });
    expect((await reconcileMachines(deps)).hibernated).toHaveLength(1);
    fake.machine("sbx-1").state = "stopped";
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([{ machine: "sbx-1", job: job.id, why: "ring0 reports it as stopped" }]);
    const labels = (await message(job.id)).labels;
    expect(labels).not.toHaveProperty(RESUME_LABEL);
    expect(labels).not.toHaveProperty(KEPT_UNTIL_LABEL);
    expect(labels).not.toHaveProperty(FAILED_STARTS_LABEL);
  });

  it("clears a job's kept-work labels when ring0 says its machine is already gone", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.fail("boom"), { [RESUME_LABEL]: "ses-1" });
    await reconcileMachines(deps);
    fake.machine("sbx-1").state = "stopped";
    const vanishing: typeof fake.fetch = async (input, init) => {
      if (init?.method === "DELETE" && String(input).endsWith("/sandboxes/sbx-1"))
        fake.machines = fake.machines.filter((machine) => machine.id !== "sbx-1");
      return fake.fetch(input, init);
    };
    const gone = createRing0Client({ apiKey: "ring0_test", fetch: vanishing, retryAttempts: 1 });
    const result = await reconcileMachines({ ...deps, ring0: gone });
    expect(result.deleted).toEqual([{ machine: "sbx-1", job: job.id, why: "ring0 reports it as stopped" }]);
    expect(events.map((e) => e.event)).not.toContain("machines.action_failed");
    const labels = (await message(job.id)).labels;
    expect(labels).not.toHaveProperty(RESUME_LABEL);
    expect(labels).not.toHaveProperty(KEPT_UNTIL_LABEL);
  });
});

describe("a job labeled with kept work that no machine holds", () => {
  it("starts over on a fresh machine without the labels, which is left to finish its start", async () => {
    const job = await postJob(team, spec);
    await team.label(job.id, {
      set: {
        [RESUME_LABEL]: "ses-gone",
        [KEPT_UNTIL_LABEL]: iso(now + 60_000),
        [RESUMED_AT_LABEL]: iso(now - 60_000),
      },
    });
    const first = await reconcileMachines(deps);
    expect(first).toMatchObject({ launched: [job.id], resumed: [], hibernated: [] });
    const labels = (await message(job.id)).labels;
    for (const label of [RESUME_LABEL, KEPT_UNTIL_LABEL, RESUMED_AT_LABEL])
      expect(labels).not.toHaveProperty(label);
    expect(labels[LAUNCHES_LABEL]).toBe("1");

    now += 60_000;
    const next = await reconcileMachines(deps);
    expect(next).toMatchObject({ launched: [], resumed: [], hibernated: [], deleted: [] });
    expect(fake.machine("sbx-1")).toMatchObject({ state: "running", wakes: 0, starts: 1 });
  });
});

describe("a board that can't be asked about a machine's job", () => {
  const down = (board: Board): Board =>
    new Proxy(board, {
      get(target, prop, receiver) {
        if (prop === "thread")
          return async () => {
            throw new Error("fetch failed");
          };
        return Reflect.get(target, prop, receiver);
      },
    });

  it("leaves a failed job's kept machine and its labels alone, and says so", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.fail("boom"), { [RESUME_LABEL]: "ses-1" });
    await reconcileMachines(deps);
    expect(fake.machine("sbx-1").state).toBe("hibernated");

    const result = await reconcileMachines({ ...deps, team: down(team) });
    expect(result).toMatchObject({ deleted: [], hibernated: [], resumed: [], launched: [] });
    expect(fake.machine("sbx-1").state).toBe("hibernated");
    expect((await message(job.id)).labels[RESUME_LABEL]).toBe("ses-1");
    expect(events.find((e) => e.event === "machines.job_unreadable")?.fields).toMatchObject({
      machine: "sbx-1",
      job: job.id,
      error: expect.stringContaining("fetch failed"),
    });
  });

  it("deletes a machine whose job the board says it never had", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    fake.machine("sbx-1").name = "kiln-job-claude-msg_00000000-0000-4000-8000-000000000000_1";
    await runUntil(job.id, (claim) => claim.complete("done"));
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([
      { machine: "sbx-1", job: "msg_00000000-0000-4000-8000-000000000000_1", why: "its job is over" },
    ]);
  });
});

/** Runs a job on its machine until the worker settles it the way `settle` says, as a worker does. */
async function runUntil(
  jobId: string,
  settle: (claim: ClaimedTask) => Promise<unknown>,
  labels: Record<string, string> = {},
) {
  const claim = await team.as("claude").tasks.claim(jobId, { lease: 300 });
  if (Object.keys(labels).length) await team.label(jobId, { set: labels });
  await settle(claim);
}

describe("keeping a job's work on its hibernated machine", () => {
  it("keeps the machine of a job waiting for an answer running, holding its slot, until the wait runs out", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const machine = fake.machines[0];
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
      [ANSWER_WAIT_LABEL]: iso(now + 5 * 60_000),
    });
    const queued = [];
    for (let i = 1; i < maxRunningJobs + 1; i++)
      queued.push(await postJob(team, { ...spec, title: `Snow ${i}` }));

    const waiting = await reconcileMachines(deps);
    expect(waiting.hibernated).toEqual([]);
    expect(waiting.deleted).toEqual([]);
    expect(machine?.state).toBe("running");
    expect(waiting.launched).toHaveLength(maxRunningJobs - 1);

    now += 5 * 60_000 + 1;
    const over = await reconcileMachines(deps);
    expect(over.hibernated).toEqual([
      { machine: machine?.id, job: job.id, why: "its job is paused; its work is kept" },
    ]);
    expect(machine?.state).toBe("hibernated");
  });

  it("leaves a machine whose worker is taking back its answered job alone while the wait lasts", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
      [ANSWER_WAIT_LABEL]: iso(now + STARTUP_GRACE_MS + 60_000),
    });
    await team.tasks.unblock(job.id);
    now += STARTUP_GRACE_MS + 1;
    const result = await reconcileMachines(deps);
    expect(result).toMatchObject({ hibernated: [], deleted: [], launched: [], resumed: [] });
    expect(fake.machine("sbx-1").starts).toBe(1);
  });

  it("continues a job answered after its worker stopped waiting on the machine holding its work: never deleted, no second machine", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const machine = fake.machine("sbx-1");
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await team.tasks.unblock(job.id);
    now += STARTUP_GRACE_MS + 1;
    const ready = await reconcileMachines(deps);
    expect(ready.deleted).toEqual([]);
    expect(ready.launched).toEqual([]);
    expect(ready.hibernated).toEqual([
      { machine: "sbx-1", job: job.id, why: "its job is ready again; its work is kept to resume" },
    ]);
    expect(ready.resumed).toEqual([job.id]);
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-1"]);
    expect(machine).toMatchObject({ state: "running", wakes: 1, starts: 2 });
    expect([...machine.folders]).toEqual([`${START_MARKER}1`, `${START_MARKER}2`]);
    expect(events.map((e) => e.event)).not.toContain("machines.launch_failed");
    const labels = (await message(job.id)).labels;
    expect(labels).toMatchObject({ [LAUNCHES_LABEL]: "1", [RESUMED_AT_LABEL]: iso(now) });
    expect(labels[FAILED_STARTS_LABEL]).toBeUndefined();

    const next = await reconcileMachines(deps);
    expect(next).toMatchObject({ hibernated: [], deleted: [], launched: [], resumed: [] });
    expect(machine.starts).toBe(2);
  });

  it("leaves a hibernated machine and its work alone when ring0 has no room to wake it, launches nothing else that pass, and wakes it the next minute", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const machine = fake.machine("sbx-1");
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(deps);
    expect(machine.state).toBe("hibernated");

    await team.tasks.unblock(job.id);
    const queued = await postJob(team, { ...spec, title: "Snow again" });
    fake.refuseWake = { status: 429, error: "resource_exhausted" };
    const refused = await reconcileMachines(deps);
    expect(refused).toMatchObject({ resumed: [], launched: [], deleted: [], waiting: [job.id, queued.id] });
    expect(machine).toMatchObject({ state: "hibernated", wakes: 0, starts: 1 });
    expect(fake.machines).toHaveLength(1);
    expect((await message(job.id)).labels[RESUME_LABEL]).toBe("ses-1");
    expect(events.find((e) => e.event === "machines.capacity_refused")?.fields).toMatchObject({
      job: job.id,
      error: expect.stringContaining("429 resource_exhausted"),
    });
    expect(events.map((e) => e.event)).not.toContain("machines.resume_failed");

    const next = await reconcileMachines(deps);
    expect(next).toMatchObject({ resumed: [job.id], launched: [queued.id] });
    expect(machine).toMatchObject({ state: "running", wakes: 1, starts: 2 });
  });

  it("starts one worker when two passes wake the same machine at once", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const machine = fake.machine("sbx-1");
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(deps);
    expect(machine.state).toBe("hibernated");
    await team.tasks.unblock(job.id);

    const [first, second] = await Promise.all([
      reconcileMachines(deps),
      reconcileMachines({ ...deps, now: () => now + 7 }),
    ]);
    expect(first.resumed).toEqual([job.id]);
    expect(second.resumed).toEqual([job.id]);
    expect(machine).toMatchObject({ state: "running", wakes: 1, starts: 2 });
    expect([...machine.folders]).toEqual([`${START_MARKER}1`, `${START_MARKER}2`]);
    expect(events.filter((e) => e.event === "machines.worker_started")).toHaveLength(2);
  });

  it("starts the worker on a machine that woke by booting from its disk, which ring0 counts from 1 again", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const machine = fake.machine("sbx-1");
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(deps);
    expect([...machine.folders]).toEqual([`${START_MARKER}1`]);
    fake.bootsFromDisk.add("sbx-1");
    await team.tasks.unblock(job.id);

    expect((await reconcileMachines(deps)).resumed).toEqual([job.id]);
    expect(machine).toMatchObject({ state: "running", wakes: 0, starts: 2 });
    expect([...machine.folders]).toEqual([`${START_MARKER}1`]);
    expect(events.filter((e) => e.event === "machines.worker_started")).toHaveLength(2);
  });

  it("leaves a machine and its kept work alone when ring0 answers its wake with a conflict", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const machine = fake.machine("sbx-1");
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(deps);
    await team.tasks.unblock(job.id);

    fake.refuseWake = { status: 409, error: "failed_precondition" };
    const refused = await reconcileMachines(deps);
    expect(refused).toMatchObject({ resumed: [], deleted: [], waiting: [job.id] });
    expect(fake.machines.map((m) => m.id)).toEqual(["sbx-1"]);
    expect(machine.state).toBe("hibernated");
    expect((await message(job.id)).labels[RESUME_LABEL]).toBe("ses-1");
    expect(events.map((e) => e.event)).not.toContain("machines.resume_failed");
    expect(events.find((e) => e.event === "machines.launch_failed")?.fields).toMatchObject({
      job: job.id,
      error: expect.stringContaining("409 failed_precondition"),
    });

    expect((await reconcileMachines(deps)).resumed).toEqual([job.id]);
    expect(machine).toMatchObject({ state: "running", wakes: 1, starts: 2 });
  });

  it("hibernates the machine of a job paused with its work, and wakes it with a fresh deadline and a worker once answered", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const machine = fake.machine("sbx-1");
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });

    const paused = await reconcileMachines(deps);
    expect(paused.hibernated).toEqual([
      { machine: "sbx-1", job: job.id, why: "its job is paused; its work is kept" },
    ]);
    expect(paused.deleted).toEqual([]);
    expect(machine.state).toBe("hibernated");
    expect(await reconcileMachines(deps)).toMatchObject({
      hibernated: [],
      deleted: [],
      resumed: [],
      launched: [],
    });

    now += 60 * 60_000;
    await team.tasks.unblock(job.id);
    const resumed = await reconcileMachines(deps);
    expect(resumed.resumed).toEqual([job.id]);
    expect(resumed.launched).toEqual([]);
    expect(machine).toMatchObject({
      state: "running",
      wakes: 1,
      hard_ttl_secs: 60 * 60 + STARTUP_GRACE_MS / 1000 + (180 + 30) * 60,
    });
    const calls = fake.requests.map((r) => `${r.method} ${r.path}`);
    expect(calls).toContain("PATCH /sandboxes/sbx-1");
    expect(calls.indexOf("PATCH /sandboxes/sbx-1")).toBeLessThan(calls.indexOf("POST /sandboxes/sbx-1/wake"));
    expect((await message(job.id)).labels[RESUMED_AT_LABEL]).toBe(iso(now));
    expect(events).toContainEqual({
      event: "machines.resumed",
      fields: { job: job.id, machine: "sbx-1", continuing: "ses-1" },
    });

    await reconcileMachines(deps);
    await reconcileMachines(deps);
    const settings = settingsOn(machine);
    expect(settings).toHaveLength(2);
    expect(settings[1]).toMatchObject({ KILN_JOB_ID: job.id, GH_TOKEN: "ghp_push" });
    expect(machine.starts).toBe(2);
    expect([...machine.folders]).toEqual([`${START_MARKER}1`, `${START_MARKER}2`]);
    expect(machine.commands.some((command) => command.includes("ghp_push"))).toBe(false);
  });

  it("still resumes a machine whose worker couldn't be started after the wake, and starts it the next minute", async () => {
    const flaky = flakyWrites();
    const flakyDeps = { ...deps, ring0: flaky.ring0 };
    const job = await postJob(team, spec);
    await reconcileMachines(flakyDeps);
    const machine = fake.machine("sbx-1");
    await runUntil(job.id, (claim) => claim.block("which shade?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(flakyDeps);
    now += 60_000;
    await team.tasks.unblock(job.id);
    flaky.state.armed = true;
    const resumed = await reconcileMachines(flakyDeps);
    expect(resumed.resumed).toEqual([job.id]);
    expect(machine).toMatchObject({ state: "running", starts: 1 });
    expect(events.find((e) => e.event === "machines.start_deferred")?.fields).toMatchObject({
      job: job.id,
      machine: "sbx-1",
      error: expect.stringContaining("disk full"),
    });

    const next = await reconcileMachines(flakyDeps);
    expect(next).toMatchObject({ hibernated: [], deleted: [], launched: [], resumed: [] });
    expect(machine.starts).toBe(2);
  });

  it("sends a job its rules from the drive at launch and at each resume, as they are then", async () => {
    let rules = "Never touch production.";
    const asked: string[] = [];
    const withRules: MachineDeps = {
      ...deps,
      jobRules: async (project) => {
        asked.push(project);
        return rules;
      },
    };
    const job = await postJob(team, spec);
    await reconcileMachines(withRules);
    await runUntil(job.id, (claim) => claim.block("which shade?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(withRules);
    rules = "Never touch production. Write tests first.";
    now += 60 * 60_000;
    await team.tasks.unblock(job.id);
    await reconcileMachines(withRules);
    await reconcileMachines(withRules);

    expect(settingsOn(fake.machine("sbx-1")).map((settings) => settings.KILN_JOB_RULES)).toEqual([
      "Never touch production.",
      "Never touch production. Write tests first.",
    ]);
    expect(asked.every((project) => project === "web")).toBe(true);
  });

  it("gives a resumed machine a new trajectory path, so each start keeps its own", async () => {
    const issued: string[] = [];
    const withUploads: MachineDeps = {
      ...deps,
      trajectoryUrl: async (pathname) => {
        issued.push(pathname);
        return `https://blob.example/${issued.length}`;
      },
    };
    const job = await postJob(team, spec);
    await reconcileMachines(withUploads);
    await runUntil(job.id, (claim) => claim.block("which shade?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(withUploads);
    now += 60 * 60_000;
    await team.tasks.unblock(job.id);
    await reconcileMachines(withUploads);
    await reconcileMachines(withUploads);

    expect(issued).toHaveLength(2);
    expect(issued[0]).not.toBe(issued[1]);
    expect(settingsOn(fake.machine("sbx-1")).map((settings) => settings.KILN_TRAJECTORY_URL)).toEqual([
      "https://blob.example/1",
      "https://blob.example/2",
    ]);
  });

  it("gives a resumed machine its own startup grace, then replaces it with a fresh one", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.block("which shade?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(deps);
    now += STARTUP_GRACE_MS * 5;
    await team.tasks.unblock(job.id);
    await reconcileMachines(deps);
    expect((await reconcileMachines(deps)).deleted).toEqual([]);
    now += STARTUP_GRACE_MS + 1;
    const result = await reconcileMachines(deps);
    expect(result.deleted[0]?.why).toBe("its worker never claimed the job");
    expect(result.launched).toEqual([job.id]);
    expect((await message(job.id)).labels[RESUME_LABEL]).toBeUndefined();
  });

  it("keeps a failed job's work for the kept days, then deletes it", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.fail("claude timed out after 180m"), { [RESUME_LABEL]: "ses-1" });
    const failed = await reconcileMachines(deps);
    expect(failed.hibernated[0]?.why).toBe("its job failed; its work is kept for retry_job");
    const until = now + 3 * 24 * 60 * 60_000;
    expect((await message(job.id)).labels[KEPT_UNTIL_LABEL]).toBe(iso(until));

    now = until + 1;
    const expired = await reconcileMachines(deps);
    expect(expired.deleted[0]?.why).toBe("its job's kept work expired");
    expect(fake.machines).toHaveLength(0);
    expect((await message(job.id)).labels).not.toHaveProperty(RESUME_LABEL);
  });

  it("starts a job over on a fresh machine when ring0 can no longer wake the one holding its work", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.fail("boom"), { [RESUME_LABEL]: "ses-1" });
    await reconcileMachines(deps);
    fake.expired.add("sbx-1");
    await team.tasks.reopen(job.id);
    const gone = await reconcileMachines(deps);
    expect(gone.waiting).toEqual([job.id]);
    expect(gone.resumed).toEqual([]);
    expect(fake.machines).toHaveLength(0);
    expect(events.find((e) => e.event === "machines.resume_failed")?.fields).toMatchObject({
      job: job.id,
      machine: "sbx-1",
      error: expect.stringContaining("410"),
    });
    const labels = (await message(job.id)).labels;
    for (const label of [RESUME_LABEL, KEPT_UNTIL_LABEL, RESUMED_AT_LABEL])
      expect(labels).not.toHaveProperty(label);
    expect((await reconcileMachines(deps)).launched).toEqual([job.id]);
  });

  it("still clears a job's kept-work labels when the machine is gone by the time it is discarded", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.fail("boom"), { [RESUME_LABEL]: "ses-1" });
    await reconcileMachines(deps);
    const vanishing: typeof fake.fetch = async (input, init) => {
      if (init?.method === "DELETE") fake.machines = [];
      return fake.fetch(input, init);
    };
    const gone = createRing0Client({ apiKey: "ring0_test", fetch: vanishing, retryAttempts: 1 });
    expect(await discardKeptMachine({ ...deps, ring0: gone }, job.id)).toBe(true);
    const labels = (await message(job.id)).labels;
    expect(labels).not.toHaveProperty(RESUME_LABEL);
    expect(labels).not.toHaveProperty(KEPT_UNTIL_LABEL);
  });

  it("discards kept work on request, so a retry starts over", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.fail("boom"), { [RESUME_LABEL]: "ses-1" });
    await reconcileMachines(deps);
    expect(await discardKeptMachine(deps, job.id)).toBe(true);
    expect(fake.machines).toHaveLength(0);
    expect((await message(job.id)).labels).not.toHaveProperty(RESUME_LABEL);
  });
});

describe("holding the queue on the workers' token", () => {
  let refusal: string | null | Error;
  let checks: number;
  let said: { kind: string; to?: string; notice?: string }[];
  const asked: JobSpec = { ...spec, origin: { channelId: "C1", threadTs: "1.2", asker } };

  beforeEach(() => {
    refusal = "You don't have permission to list the messageboard.";
    checks = 0;
    said = [];
    const tokenNotices: TokenNotices = {
      held: async (who) => {
        said.push({ kind: "held", to: who.userId });
        return `D1:${said.length}`;
      },
      back: async (notice) => void said.push({ kind: "back", notice }),
    };
    deps = {
      ...deps,
      tokenNotices,
      workerToken: async () => {
        checks++;
        if (refusal instanceof Error) throw refusal;
        return refusal;
      },
    };
  });

  it("launches nothing while the board refuses the token, and tells each asker once", async () => {
    const first = await postJob(team, { ...asked, title: "first" });
    const second = await postJob(team, { ...asked, title: "second" });
    const held = await reconcileMachines(deps);
    expect(held.tokenHeld).toBe(true);
    expect(held.launched).toEqual([]);
    expect(held.waiting.sort()).toEqual([first.id, second.id].sort());
    expect(fake.machines).toHaveLength(0);
    expect(said).toEqual([{ kind: "held", to: "U1" }]);
    expect((await message(first.id)).labels[TOKEN_HELD_LABEL]).toBe("D1:1");
    expect((await message(second.id)).labels[TOKEN_HELD_LABEL]).toBe("D1:1");
    expect(events.filter((e) => e.event === "machines.token_refused")).toHaveLength(1);
    expect(events.find((e) => e.event === "machines.token_refused")?.fields).toMatchObject({
      error: "You don't have permission to list the messageboard.",
      fix: expect.stringContaining("All Projects"),
    });

    await reconcileMachines(deps);
    expect(fake.machines).toHaveLength(0);
    expect(said).toHaveLength(1);
    expect(events.filter((e) => e.event === "machines.token_refused")).toHaveLength(1);
    expect((await message(first.id)).labels[FAILED_STARTS_LABEL]).toBeUndefined();
  });

  it("tells a job queued later the same asker's notice, without a second message", async () => {
    await postJob(team, { ...asked, title: "first" });
    await reconcileMachines(deps);
    const later = await postJob(team, { ...asked, title: "later" });
    await reconcileMachines(deps);
    expect(said).toHaveLength(1);
    expect((await message(later.id)).labels[TOKEN_HELD_LABEL]).toBe("D1:1");
    expect(events.filter((e) => e.event === "machines.token_refused")).toHaveLength(2);
  });

  it("deletes an unclaimed machine at once, without counting a failed start against its job", async () => {
    refusal = null;
    const job = await postJob(team, asked);
    await reconcileMachines(deps);
    expect(fake.machines).toHaveLength(1);
    refusal = "Not authorized";
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([
      {
        machine: "sbx-1",
        job: job.id,
        why: "the board refuses the workers' token, so its worker can't claim the job",
      },
    ]);
    expect(fake.machines).toHaveLength(0);
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBeUndefined();
    expect((await message(job.id)).task?.state).toBe("ready");
  });

  it("neither wakes nor deletes a hibernated machine holding a job's kept work", async () => {
    refusal = null;
    const job = await postJob(team, asked);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.block("which shade?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(deps);
    expect(fake.machines[0]?.state).toBe("hibernated");
    await team.tasks.unblock(job.id);
    refusal = "Not authorized";
    const result = await reconcileMachines(deps);
    expect(result.resumed).toEqual([]);
    expect(result.deleted).toEqual([]);
    expect(fake.machines[0]?.state).toBe("hibernated");
  });

  it("starts the held jobs once the token works, and edits the notice", async () => {
    const job = await postJob(team, asked);
    await reconcileMachines(deps);
    refusal = null;
    const result = await reconcileMachines(deps);
    expect(result.tokenHeld).toBe(false);
    expect(result.launched).toEqual([job.id]);
    expect(said).toEqual([
      { kind: "held", to: "U1" },
      { kind: "back", notice: "D1:1" },
    ]);
    expect((await message(job.id)).labels[TOKEN_HELD_LABEL]).toBeUndefined();
    expect(events.map((e) => e.event)).toContain("machines.token_accepted");
  });

  it("holds nothing when the check itself fails, so an unreachable board can't stop the queue", async () => {
    refusal = new Error("fetch failed");
    const job = await postJob(team, asked);
    const result = await reconcileMachines(deps);
    expect(result.tokenHeld).toBe(false);
    expect(result.launched).toEqual([job.id]);
    expect(events).toContainEqual({
      event: "machines.token_check_failed",
      fields: { error: "Error: fetch failed" },
    });
  });

  it("checks nothing when no job is waiting to start", async () => {
    await reconcileMachines(deps);
    expect(checks).toBe(0);
  });
});

describe("waiting for inference", () => {
  let probes: string[];
  let answers: ProbeResult[];
  let said: { kind: string; to?: string; notice?: string; at?: number; jobs?: readonly string[] }[];

  beforeEach(() => {
    probes = [];
    answers = [];
    said = [];
    const notices: InferenceNotices = {
      paused: async (who, until) => {
        said.push({ kind: "paused", to: who.userId, at: until });
        return `D1:${said.length}`;
      },
      back: async (notice, since) => void said.push({ kind: "back", notice, at: since }),
      gaveUp: async (notice, jobs) => void said.push({ kind: "gaveUp", notice, jobs }),
    };
    deps = {
      ...deps,
      notices,
      probeModel: "claude-fable-5-2",
      probe: async (model) => {
        probes.push(model);
        return answers.shift() ?? { ok: true };
      },
    };
  });

  const asked: JobSpec = { ...spec, origin: { channelId: "C1", threadTs: "1.2", asker } };

  /** Launches jobs, then runs each until the endpoint refuses it, as the worker settles one. */
  async function rateLimited(titles: string[], resetMs: number) {
    const jobs = [];
    for (const title of titles) jobs.push(await postJob(team, { ...asked, title }));
    await reconcileMachines(deps);
    for (const [index, job] of jobs.entries()) await pause(job.id, `ses-${titles[index]}`, resetMs);
    return jobs;
  }

  async function pause(id: string, session: string, resetMs: number) {
    await runUntil(id, (claim) => claim.block("Waiting for inference", { kind: INFERENCE_KIND }), {
      [RESUME_LABEL]: session,
      [WAIT_UNTIL_LABEL]: iso(now + resetMs),
      [WAIT_SINCE_LABEL]: iso(now),
      [WAIT_MODEL_LABEL]: "claude-opus-5-5",
    });
  }

  it("holds every Claude job until the endpoint answers, tells the asker once, then continues paused work first", async () => {
    const [first, second] = await rateLimited(["first", "second"], 60 * 60_000);
    if (!first || !second) throw new Error("no jobs");
    const queued = await postJob(team, { ...asked, title: "queued" });

    const held = await reconcileMachines(deps);
    expect(held.inferenceHeld).toBe(true);
    expect(held.waiting).toEqual([queued.id]);
    expect(held.hibernated.map((s) => s.job).sort()).toEqual([first.id, second.id].sort());
    expect(probes).toEqual([]);
    expect(said).toEqual([{ kind: "paused", to: "U1", at: now + 60 * 60_000 }]);
    expect((await message(first.id)).labels[NOTICE_LABEL]).toBe("D1:1");
    expect((await message(second.id)).labels[NOTICE_LABEL]).toBe("D1:1");

    now += 60 * 60_000;
    answers.push({ ok: false, limit: { resetMs: 30 * 60_000 }, why: "429" });
    expect((await reconcileMachines(deps)).inferenceHeld).toBe(true);
    expect(probes).toEqual(["claude-opus-5-5"]);
    expect((await message(first.id)).labels[WAIT_UNTIL_LABEL]).toBe(iso(now + 30 * 60_000));
    expect(said).toHaveLength(1);

    now += 30 * 60_000;
    const back = await reconcileMachines(deps);
    expect(back.inferenceHeld).toBe(false);
    expect(back.resumed.sort()).toEqual([first.id, second.id].sort());
    expect(back.launched).toEqual([queued.id]);
    expect(said.at(-1)).toEqual({ kind: "back", notice: "D1:1", at: now - 90 * 60_000 });
    const labels = (await message(first.id)).labels;
    expect((await message(first.id)).task?.state).toBe("ready");
    for (const label of [WAIT_UNTIL_LABEL, WAIT_SINCE_LABEL, WAIT_MODEL_LABEL, NOTICE_LABEL]) {
      expect(labels).not.toHaveProperty(label);
    }
    expect(labels[RESUME_LABEL]).toBe("ses-first");
  });

  it("checks again in a while when the endpoint doesn't say when it resets", async () => {
    await rateLimited(["first"], 0);
    answers.push({ ok: false, limit: null, why: "503" });
    await reconcileMachines(deps);
    const [job] = (await team.tasks.list({ channel: "jobs", state: "open" })).tasks;
    expect(job?.message.labels[WAIT_UNTIL_LABEL]).toBe(iso(now + INFERENCE_RECHECK_MS));
  });

  it("gives up after a day, failing the job with its work kept, and says so in the same message", async () => {
    const [job] = await rateLimited(["first"], 60 * 60_000);
    if (!job) throw new Error("no job");
    await reconcileMachines(deps);
    now += MAX_INFERENCE_WAIT_MS + 1;
    answers.push({ ok: false, limit: null, why: "429" });
    const result = await reconcileMachines(deps);
    expect(result.inferenceHeld).toBe(false);
    const root = await message(job.id);
    expect(root.task?.state).toBe("failed");
    expect(root.task?.reason).toContain("inference stayed rate limited for a day");
    expect(root.labels).toMatchObject({ [REPORT_LABEL]: REPORT_PENDING, [RESUME_LABEL]: "ses-first" });
    expect(root.labels[KEPT_UNTIL_LABEL]).toBeDefined();
    expect(said.at(-1)).toEqual({
      kind: "gaveUp",
      notice: "D1:1",
      jobs: [`#${job.id.replace(/^msg_/, "").slice(0, 8)}`],
    });
  });

  it("leaves jobs on other harnesses alone", async () => {
    await rateLimited(["first"], 60 * 60_000);
    const gateway = await postJob(team, { ...asked, harness: "opencode", model: "openai/gpt-6-luna-fast" });
    expect((await reconcileMachines(deps)).launched).toEqual([gateway.id]);
  });
});

describe("startError", () => {
  it("finds the worker's last event with a fix or an error, skipping setup output", () => {
    const log = [
      JSON.stringify({ event: "job.unavailable", error: "older" }),
      "npm warn something",
      JSON.stringify({ event: "worker.crashed", error: "boom\n  at main" }),
      JSON.stringify({ event: "worker.done" }),
      "",
    ].join("\n");
    expect(startError(log)).toBe("worker.crashed: boom\n  at main");
    expect(startError(JSON.stringify({ event: "job.claim_refused", error: "no", fix: "do this" }))).toBe(
      "job.claim_refused: do this",
    );
    expect(startError("npm warn\n{}\n")).toBeUndefined();
    expect(
      rawDeathTail(
        [
          "npm warn setup",
          JSON.stringify({ event: "job.claimed" }),
          "Session terminated, killing shell... ...killed.",
        ].join("\n"),
      ),
    ).toBe("Session terminated, killing shell... ...killed.");
    expect(rawDeathTail("npm warn only\n")).toBeUndefined();
    expect(logShowsClaim(`${JSON.stringify({ event: "job.claimed" })}\n`)).toBe(true);
    expect(logShowsClaim(`${JSON.stringify({ event: "worker.ready" })}\n`)).toBe(false);
  });
});

describe("workerTokenCheck", () => {
  function vercelApi(status: number, body: unknown) {
    const seen: { url: string; auth: string | null }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push({ url: String(input), auth: new Headers(init.headers).get("authorization") });
      return Response.json(body, { status });
    }) as typeof fetch;
    return { seen, fetchFn };
  }

  it("returns the board's refusal of the workers' token, asked with that token", async () => {
    const api = vercelApi(403, {
      error: { code: "forbidden", message: "You don't have permission to list the messageboard." },
    });
    const check = workerTokenCheck({ BOARD_TOKEN: "vcp_worker", VERCEL_ORG_ID: "team_x" }, api.fetchFn);
    expect(await check()).toContain("You don't have permission to list the messageboard.");
    expect(api.seen.length).toBeGreaterThan(0);
    expect(api.seen.every((call) => call.auth === "Bearer vcp_worker")).toBe(true);
    expect(api.seen[0]?.url).toContain("teamId=team_x");
  });

  it("throws rather than call the token refused when Vercel's API itself fails", async () => {
    const api = vercelApi(500, { error: { code: "internal_server_error", message: "boom" } });
    await expect(workerTokenCheck({ BOARD_TOKEN: "vcp_worker" }, api.fetchFn)()).rejects.toThrow();
  });
});
