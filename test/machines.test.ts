import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Board, ClaimedTask } from "@vercel/board";
import { beforeEach, describe, expect, it } from "vitest";
import { postJob, prioritizeJob } from "../lib/board-jobs.ts";
import { Boat } from "../lib/boat.ts";
import { maxRunningJobs, PI_PACKAGE, PI_PREFIX, PI_VERSION } from "../lib/config.ts";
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
  discardKeptMachine,
  failedStartsOf,
  harnessIssue,
  INFERENCE_RECHECK_MS,
  type InferenceNotices,
  LAUNCHES_LABEL,
  type LaunchConfig,
  launchConfig,
  launchMachine,
  MAX_FAILED_STARTS,
  MAX_INFERENCE_WAIT_MS,
  type MachineDeps,
  reconcileMachines,
  STARTUP_GRACE_MS,
  serversWithSecrets,
  setupScript,
  startError,
  TOKEN_HELD_LABEL,
  type TokenNotices,
  unsetEveryJobSecrets,
  WORKER_SETTINGS_PATH,
  workerCode,
  workerSettings,
  workerTokenCheck,
} from "../lib/machines.ts";
import { setSecret } from "../lib/secrets.ts";
import { testBoard } from "./fixtures/board.ts";
import { FakeBoat } from "./fixtures/fake-boat.ts";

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
let fake: FakeBoat;
let deps: MachineDeps;
let now: number;
const events: { event: string; fields?: Record<string, unknown> }[] = [];

beforeEach(() => {
  team = testBoard();
  fake = new FakeBoat();
  now = Date.now();
  fake.now = () => new Date(now).toISOString();
  events.length = 0;
  deps = {
    team,
    boat: new Boat("key", fake.fetch),
    config: everyHarness,
    log: (event, fields) => events.push({ event, ...(fields ? { fields } : {}) }),
    now: () => now,
  };
});

const message = async (id: string) => (await team.thread(id, { limit: 1 })).message;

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

  it("sends a job's machine its servers without what only the agent uses", () => {
    const withAgent = launchConfig({
      ...env,
      KILN_CONFIG: JSON.stringify({
        repos: { web: { github: "acme/web", description: "games", mcp: ["sentry"] } },
        mcpServers: { sentry: { url: "https://mcp.sentry.dev/mcp", description: "Sentry", agent: true } },
      }),
    }) as LaunchConfig;
    expect(JSON.parse(workerSettings("msg_1", "claude", withAgent, "web").KILN_MCP_SERVERS ?? "{}")).toEqual({
      sentry: { url: "https://mcp.sentry.dev/mcp" },
    });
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

describe("setupScript", () => {
  it("downloads the pinned commit, locks down the settings file, and starts the worker in the background", () => {
    const script = setupScript("https://codeload.github.com/acme/kiln/tar.gz/abc'123", "claude");
    expect(script).toContain("curl -fsSL 'https://codeload.github.com/acme/kiln/tar.gz/abc'\\''123'");
    expect(script).toContain(`chmod 600 ~/${WORKER_SETTINGS_PATH}`);
    expect(script.trim().endsWith("nohup node worker/main.ts < /dev/null &")).toBe(true);
  });

  it("gets the pinned Pi on a Pi machine, before the worker starts, and only there", () => {
    const pi = setupScript("https://example.com/kiln.tgz", "pi").split("\n");
    const line = pi.findIndex((text) => text.includes(PI_PACKAGE));
    expect(line).toBeGreaterThan(0);
    expect(line).toBeLessThan(pi.findIndex((text) => text.startsWith("nohup node worker/main.ts")));
    expect(setupScript("https://example.com/kiln.tgz", "claude")).not.toContain(PI_PACKAGE);
  });

  describe("Pi's line", () => {
    const line =
      setupScript("https://example.com/kiln.tgz", "pi")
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
  it("starts a job with no secrets in the empty environment, with the job's settings in a file", async () => {
    const job = await postJob(team, spec);
    const { machine } = await launchMachine(deps, job.message);
    expect(machine?.id).toBe("bx_2");

    const [launched] = fake.machines;
    expect(launched?.environment).toBe("kiln-none");
    expect(launched?.labels).toEqual({ kiln: "worker", job: job.id, harness: "claude" });
    expect(launched?.snapshots).toBe(true);
    expect(launched?.ttlSeconds).toBe((180 + 30) * 60);
    const settings = JSON.parse(launched?.files[0]?.content ?? "{}");
    expect(settings).toMatchObject({
      KILN_JOB_ID: job.id,
      GH_TOKEN: "ghp_push",
      INFERENCE_API_KEY: "sk-endpoint",
    });
    expect(settings.UNRELATED).toBeUndefined();

    const [environment] = fake.environments;
    expect(environment).toMatchObject({
      passGithub: false,
      passSecrets: true,
      passSandboxCredentials: false,
      passAgentsCredentials: false,
    });
    expect((await message(job.id)).labels).toMatchObject({ [LAUNCHES_LABEL]: "1" });
  });

  it("starts a job in its group's environment and tells the worker that group's secrets and what they are", async () => {
    const boat = new Boat("key", fake.fetch);
    await setSecret(boat, "web", "production-read", "PROD_READ_DATABASE_URL", "postgres://reader:pw@db/app");
    await setSecret(boat, "web", "production-write", "PROD_WRITE_DEPLOY_TOKEN", "never-this-one");
    const job = await postJob(team, { ...spec, secrets: "production-read" });
    const labels = {
      "kiln-web-production-read": {
        PROD_READ_DATABASE_URL: { description: "read only", savedBy: "U", savedAt: "t" },
      },
    };
    await launchMachine({ ...deps, secretLabels: async () => labels }, job.message);
    const [launched] = fake.machines;
    expect(launched?.environment).toBe("kiln-web-production-read");
    const settings = JSON.parse(launched?.files[0]?.content ?? "{}");
    expect(JSON.parse(settings.KILN_SECRETS)).toEqual({
      group: "production-read",
      secrets: { PROD_READ_DATABASE_URL: "read only" },
    });
    expect(launched?.files[0]?.content).not.toContain("postgres://");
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
        validUntil: now + (180 + 30) * 60_000,
      },
    ]);
    const settings = JSON.parse(fake.machines[0]?.files[0]?.content ?? "{}");
    expect(settings.KILN_TRAJECTORY_URL).toBe(`https://blob.example/put?pathname=${issued[0]?.pathname}`);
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
    expect(JSON.parse(fake.machines[0]?.files[0]?.content ?? "{}").KILN_TRAJECTORY_URL).toBeUndefined();
    expect(events).toContainEqual({
      event: "machines.trajectory_url_failed",
      fields: { job: job.id, error: "Error: Vercel Blob: forbidden" },
    });
  });

  it("gives two launches of the same job one machine", async () => {
    const job = await postJob(team, spec);
    await Promise.all([launchMachine(deps, job.message), launchMachine(deps, job.message)]);
    expect(fake.machines).toHaveLength(1);
  });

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
  });
});

describe("reconcileMachines", () => {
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
    const done = fake.machines.find((machine) => machine.labels.job === urgent.id);
    if (done) fake.machines.splice(fake.machines.indexOf(done), 1);
    const claim = await team.tasks.claim(urgent.id, { lease: 60 });
    await claim.complete("done");
    const second = await reconcileMachines(deps);
    expect(second.launched).toEqual([moved?.id]);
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

    const again = await reconcileMachines(deps);
    expect(again.launched).toEqual([]);
    expect(fake.machines).toHaveLength(maxRunningJobs);
  });

  it("launches nothing for a job waiting on prerequisites until those prerequisites complete", async () => {
    const first = await postJob(team, { ...spec, kind: "investigate", title: "Investigate" });
    const second = await postJob(team, { ...spec, title: "Fix" }, [], { needs: [first.id] });
    const before = await reconcileMachines(deps);
    expect(before.launched).toEqual([first.id]);
    expect(fake.machines.map((m) => m.labels.job)).toEqual([first.id]);

    const claim = await team.as("claude").tasks.claim(first.id, { lease: 60 });
    await claim.complete("Found root cause");

    const after = await reconcileMachines(deps);
    expect(after.launched).toEqual([second.id]);
    expect(fake.machines.map((m) => m.labels.job)).toEqual([second.id]);
  });

  it("launches nothing for a job someone other than the agent posted", async () => {
    await postJob(team.as("intruder"), spec);
    const result = await reconcileMachines(deps);
    expect(result).toEqual({
      launched: [],
      resumed: [],
      stopped: [],
      deleted: [],
      failed: [],
      waiting: [],
      inferenceHeld: false,
      tokenHeld: false,
    });
    expect(fake.machines).toHaveLength(0);
  });

  it("deletes the machine once its job is over, and starts the next job", async () => {
    const first = await postJob(team, spec);
    for (let i = 1; i < maxRunningJobs; i++) await postJob(team, { ...spec, title: `Snow ${i}` });
    const next = await postJob(team, { ...spec, title: "Most snow" });
    await reconcileMachines(deps);
    const machine = fake.machines.find((m) => m.labels.job === first.id)?.id;
    const claim = await team.as("claude").tasks.claim(first.id, { lease: 60 });
    await claim.complete("done");

    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([{ machine, job: first.id, why: "its job is over" }]);
    expect(result.launched).toEqual([next.id]);
    expect(fake.machines.map((m) => m.labels.job)).not.toContain(first.id);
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

  it("replaces a machine whose worker never claimed the job, counting the failed start", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    now += STARTUP_GRACE_MS + 1;
    const result = await reconcileMachines(deps);
    expect(result.deleted).toEqual([
      { machine: "bx_2", job: job.id, why: "its worker never claimed the job" },
    ]);
    expect(result.launched).toEqual([job.id]);
    expect(fake.machines.map((m) => m.id)).toEqual(["bx_3"]);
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
      if (machine) {
        machine.state = "idle";
        machine.log = JSON.stringify({ at: "t", event: "job.claim_refused", fix: `replace it ${start}` });
      }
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
    const [machine] = fake.machines;
    if (machine) machine.state = "idle";
    if (machine)
      machine.log = [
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
      fields: { job: job.id, machine: "bx_2", error: "job.claim_refused: replace WORKER_BOARD_TOKEN" },
    });
  });

  it("replaces a machine whose setup failed", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const [machine] = fake.machines;
    if (machine) Object.assign(machine, { setupStatus: "failed", setupError: "curl: (22) 404" });
    const result = await reconcileMachines(deps);
    expect(result.deleted[0]?.why).toBe("setup failed: curl: (22) 404");
    expect(result.launched).toEqual([job.id]);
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

const iso = (ms: number) => new Date(ms).toISOString();
const asker = {
  authenticator: "slack-webhook",
  principalType: "user",
  principalId: "slack:T1:U1",
  issuer: "slack:T1",
  userId: "U1",
} as const;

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

describe("keeping a job's work on its stopped machine", () => {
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
    expect(waiting.stopped).toEqual([]);
    expect(waiting.deleted).toEqual([]);
    expect(machine?.state).not.toBe("archived");
    expect(waiting.launched).toHaveLength(maxRunningJobs - 1);

    now += 5 * 60_000 + 1;
    const over = await reconcileMachines(deps);
    expect(over.stopped).toEqual([
      { machine: machine?.id, job: job.id, why: "its job is paused; its work is kept" },
    ]);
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
    expect(result).toMatchObject({ stopped: [], deleted: [], launched: [], resumed: [] });
  });

  it("stops, never deletes, a running machine holding the work of a job answered after its worker stopped waiting", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const machine = fake.machines[0];
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await team.tasks.unblock(job.id);
    now += STARTUP_GRACE_MS + 1;
    const ready = await reconcileMachines(deps);
    expect(ready.deleted).toEqual([]);
    expect(ready.stopped).toEqual([
      { machine: machine?.id, job: job.id, why: "its job is ready again; its work is kept to resume" },
    ]);
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBeUndefined();
    const next = await reconcileMachines(deps);
    expect(next.resumed).toEqual([job.id]);
  });

  it("stops the machine of a job paused with its work, and resumes it, worker and all, once answered", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    const machine = fake.machines[0];
    await runUntil(job.id, (claim) => claim.block("which shade of white?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });

    const paused = await reconcileMachines(deps);
    expect(paused.stopped).toEqual([
      { machine: machine?.id, job: job.id, why: "its job is paused; its work is kept" },
    ]);
    expect(paused.deleted).toEqual([]);
    expect(machine?.state).toBe("archived");
    expect(await reconcileMachines(deps)).toMatchObject({
      stopped: [],
      deleted: [],
      resumed: [],
      launched: [],
    });

    now += 60 * 60_000;
    await team.tasks.unblock(job.id);
    const resumed = await reconcileMachines(deps);
    expect(resumed.resumed).toEqual([job.id]);
    expect(resumed.launched).toEqual([]);
    expect(machine).toMatchObject({ state: "provisioning", resumes: 1, ttlSeconds: (180 + 30) * 60 });
    expect(fake.upgrades).toEqual([{ environment: expect.any(String), machine: machine?.id }]);
    expect((await message(job.id)).labels[RESUMED_AT_LABEL]).toBe(iso(now));

    if (machine) machine.state = "ready";
    await reconcileMachines(deps);
    await reconcileMachines(deps);
    const settings = machine?.files.filter((file) => file.path === WORKER_SETTINGS_PATH) ?? [];
    expect(settings).toHaveLength(2);
    expect(JSON.parse(settings[1]?.content ?? "{}")).toMatchObject({
      KILN_JOB_ID: job.id,
      GH_TOKEN: "ghp_push",
    });
    const started = machine?.commands.filter((command) => command.detached) ?? [];
    expect(started).toHaveLength(1);
    expect(started[0]?.command).toContain("nohup node worker/main.ts");
    expect(machine?.commands.some((command) => command.command.includes("ghp_push"))).toBe(false);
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
    const machine = fake.machines[0];
    await runUntil(job.id, (claim) => claim.block("which shade?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(withRules);
    rules = "Never touch production. Write tests first.";
    now += 60 * 60_000;
    await team.tasks.unblock(job.id);
    await reconcileMachines(withRules);
    if (machine) machine.state = "ready";
    await reconcileMachines(withRules);

    const settings = machine?.files.filter((file) => file.path === WORKER_SETTINGS_PATH) ?? [];
    expect(settings.map((file) => JSON.parse(file.content).KILN_JOB_RULES)).toEqual([
      "Never touch production.",
      "Never touch production. Write tests first.",
    ]);
    expect(asked.every((project) => project === "web")).toBe(true);
  });

  it("sends no rules setting when the drive has none", async () => {
    const job = await postJob(team, spec);
    await launchMachine({ ...deps, jobRules: async () => "" }, job.message);
    expect(JSON.parse(fake.machines[0]?.files[0]?.content ?? "{}")).not.toHaveProperty("KILN_JOB_RULES");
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
    const machine = fake.machines[0];
    await runUntil(job.id, (claim) => claim.block("which shade?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(withUploads);
    now += 60 * 60_000;
    await team.tasks.unblock(job.id);
    await reconcileMachines(withUploads);
    if (machine) machine.state = "ready";
    await reconcileMachines(withUploads);

    expect(issued).toHaveLength(2);
    expect(issued[0]).not.toBe(issued[1]);
    const settings = machine?.files.filter((file) => file.path === WORKER_SETTINGS_PATH) ?? [];
    expect(settings.map((file) => JSON.parse(file.content).KILN_TRAJECTORY_URL)).toEqual([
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
    expect((await message(job.id)).labels[RESUME_LABEL]).toBeUndefined();
  });

  it("deletes a paused job's machine when nothing ran on it, as before", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.block("Set LINEAR_API_KEY for web.", { kind: "needs_secret" }));
    expect((await reconcileMachines(deps)).deleted[0]?.why).toBe("its job is waiting for an answer");
  });

  it("keeps a failed job's work for the kept days, then deletes it", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.fail("claude timed out after 180m"), { [RESUME_LABEL]: "ses-1" });
    const failed = await reconcileMachines(deps);
    expect(failed.stopped[0]?.why).toBe("its job failed; its work is kept for retry_job");
    const until = now + 3 * 24 * 60 * 60_000;
    expect((await message(job.id)).labels[KEPT_UNTIL_LABEL]).toBe(iso(until));

    now = until + 1;
    const expired = await reconcileMachines(deps);
    expect(expired.deleted[0]?.why).toBe("its job's kept work expired");
    expect(fake.machines).toHaveLength(0);
    expect((await message(job.id)).labels).not.toHaveProperty(RESUME_LABEL);
  });

  it("starts a job over on a fresh machine when its saved disk is gone", async () => {
    const job = await postJob(team, spec);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.fail("boom"), { [RESUME_LABEL]: "ses-1" });
    await reconcileMachines(deps);
    const kept = fake.machines[0];
    if (kept) fake.expired.add(kept.id);
    await team.tasks.reopen(job.id);
    const gone = await reconcileMachines(deps);
    expect(gone.waiting).toEqual([job.id]);
    expect(fake.machines).toHaveLength(0);
    expect((await message(job.id)).labels).not.toHaveProperty(RESUME_LABEL);
    expect((await reconcileMachines(deps)).launched).toEqual([job.id]);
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

describe("an account with snapshots off", () => {
  it("still runs jobs, on machines without snapshots, and deletes rather than stops them", async () => {
    fake.snapshotsOff = true;
    const job = await postJob(team, spec);
    expect((await reconcileMachines(deps)).launched).toEqual([job.id]);
    expect(fake.machines[0]).toMatchObject({ snapshots: false, labels: { snapshots: "off" } });
    expect(events.map((e) => e.event)).toContain("machines.snapshots_off");

    await runUntil(job.id, (claim) => claim.block("which shade?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    const result = await reconcileMachines(deps);
    expect(result.stopped).toEqual([]);
    expect(result.deleted[0]?.why).toBe("its job is waiting for an answer");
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
        machine: "bx_2",
        job: job.id,
        why: "the board refuses the workers' token, so its worker can't claim the job",
      },
    ]);
    expect(fake.machines).toHaveLength(0);
    expect((await message(job.id)).labels[FAILED_STARTS_LABEL]).toBeUndefined();
    expect((await message(job.id)).task?.state).toBe("ready");
  });

  it("neither resumes nor deletes a stopped machine holding a job's kept work", async () => {
    refusal = null;
    const job = await postJob(team, asked);
    await reconcileMachines(deps);
    await runUntil(job.id, (claim) => claim.block("which shade?", { kind: "needs_input" }), {
      [RESUME_LABEL]: "ses-1",
    });
    await reconcileMachines(deps);
    expect(fake.machines[0]?.state).toBe("archived");
    await team.tasks.unblock(job.id);
    refusal = "Not authorized";
    const result = await reconcileMachines(deps);
    expect(result.resumed).toEqual([]);
    expect(result.deleted).toEqual([]);
    expect(fake.machines[0]?.state).toBe("archived");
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
    expect(held.stopped.map((s) => s.job).sort()).toEqual([first.id, second.id].sort());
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
