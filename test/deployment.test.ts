import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { defaultMachine } from "../lib/config.ts";
import {
  agentName,
  everyJobServers,
  MAX_PROJECT_KEY,
  parseDeployment,
  projectsOf,
  secretsNamedBy,
  serversFor,
  workerServer,
} from "../lib/deployment.ts";
import { resolveMachine } from "../lib/jobs.ts";
import { PNPM_VERSION } from "../lib/machines.ts";
import { environmentName, SECRET_GROUPS } from "../lib/secrets.ts";
import { configSetting } from "../scripts/deploy.ts";

const yaml = `
repos:
  web:
    github: acme/web
    description: The marketing site and the customer dashboard.
    defaults:
      investigate: { harness: opencode, model: openai/gpt-6-luna-fast }
    mcp: [linear, admin]
  docs:
    github: acme/docs
    description: The docs site.
mcpServers:
  linear:
    url: https://mcp.linear.app/mcp
    headers:
      Authorization: Bearer \${LINEAR_API_KEY}
  admin:
    url: \${ADMIN_MCP_URL}
  postgres:
    command: npx
    args: ["-y", "server-postgres", "\${DATABASE_URL}"]
`;

describe("kiln.config.yaml", () => {
  it("becomes KILN_CONFIG: the repos, and each repo's servers and nothing else", () => {
    const config = parseDeployment(configSetting(yaml));
    if (typeof config === "string") throw new Error(config);
    expect(Object.keys(config.repos)).toEqual(["web", "docs"]);
    expect(config.repos.docs?.mcp).toEqual([]);
    expect(Object.keys(serversFor(config, "web"))).toEqual(["linear", "admin"]);
    expect(serversFor(config, "docs")).toEqual({});
    expect(secretsNamedBy(serversFor(config, "web"))).toEqual(["ADMIN_MCP_URL", "LINEAR_API_KEY"]);
  });

  it("refuses a server nobody defined, a repo without its GitHub name, and a server of neither shape", () => {
    const repo = "repos:\n  web:\n    github: acme/web\n    description: web\n";
    expect(() => configSetting(`${repo}    mcp: [ghost]\n`)).toThrow(/no MCP server named ghost/);
    expect(() => configSetting("repos:\n  web:\n    description: web\n")).toThrow(/repos\.web\.github/);
    expect(() => configSetting(`${repo}    github: not-a-repo\n`)).toThrow();
    expect(() => configSetting("mcpServers:\n  odd:\n    url: x\n    command: y\n")).toThrow(
      /mcpServers\.odd/,
    );
    expect(() => configSetting(`${repo}    defaults:\n      change: { harness: antigravity }\n`)).toThrow(
      /harness/,
    );
    expect(() => configSetting("promptCacheTtl: 2h\n")).toThrow(/promptCacheTtl/);
  });

  it("refuses a repo or project key too long for its secrets' environments to keep their group", () => {
    const repo = (key: string) => `repos:\n  ${key}:\n    github: acme/web\n    description: web\n`;
    const longest = "k".repeat(MAX_PROJECT_KEY);
    expect(() => configSetting(repo(`${longest}k`))).toThrow(/at most 42 characters/);
    expect(() => configSetting(`${repo("web")}projects:\n  ${longest}k:\n    repos: [web]\n`)).toThrow(
      /at most 42 characters/,
    );
    expect(() => configSetting(repo(longest))).not.toThrow();
    expect(() => configSetting(repo("my repo"))).toThrow(
      /repos\.my repo: repo: letters, digits, \., - and _/,
    );
    for (const group of SECRET_GROUPS) expect(environmentName(longest, group).length).toBeLessThanOrEqual(64);
    expect(new Set(SECRET_GROUPS.map((group) => environmentName(longest, group))).size).toBe(
      SECRET_GROUPS.length,
    );
  });

  it("takes a prompt cache TTL for Claude jobs, and leaves it to kiln's default when it says none", () => {
    expect(JSON.parse(configSetting("promptCacheTtl: 1h\n"))).toMatchObject({ promptCacheTtl: "1h" });
    expect(parseDeployment(JSON.stringify({}))).not.toHaveProperty("promptCacheTtl");
  });

  it("deploys kiln.config.example.yaml as it is, so a copy of it works", () => {
    const example = parseDeployment(
      configSetting(readFileSync(new URL("../kiln.config.example.yaml", import.meta.url), "utf8")),
    );
    if (typeof example === "string") throw new Error(example);
    expect(Object.keys(example.mcpServers)).toContain("sentry");
  });

  it("names broken YAML instead of deploying it", () => {
    expect(() => configSetting("repos: [unclosed")).toThrow(/not valid YAML/);
  });

  it("starts from a clean slate: no file and no KILN_CONFIG mean no repos and no servers", () => {
    expect(JSON.parse(configSetting(""))).toEqual({ repos: {}, projects: {}, mcpServers: {} });
    expect(parseDeployment(undefined)).toEqual({ repos: {}, projects: {}, mcpServers: {} });
    expect(parseDeployment("{nope")).toMatch(/not JSON/);
  });
});

const projectYaml = `
repos:
  shop:
    github: acme/shop
    description: The app.
  shop-cloud:
    github: acme/shop-cloud
    description: The hosted service.
    baseBranch: dev
  docs:
    github: acme/docs
    description: The docs site.
    mcp: [linear]
projects:
  shop:
    description: Shop, app and cloud.
    repos: [shop, shop-cloud]
    defaults:
      change: { effort: max }
    mcp: [linear]
mcpServers:
  linear:
    url: https://mcp.linear.app/mcp
`;

describe("projects", () => {
  it("are what jobs run on: each project, and each repo in none as its own, keyed for jobs and secrets", () => {
    const config = parseDeployment(configSetting(projectYaml));
    if (typeof config === "string") throw new Error(config);
    const projects = projectsOf(config);
    expect(Object.keys(projects)).toEqual(["docs", "shop"]);
    expect(projects.shop?.repos).toEqual([
      { key: "shop", github: "acme/shop", baseBranch: undefined, description: "The app." },
      {
        key: "shop-cloud",
        github: "acme/shop-cloud",
        baseBranch: "dev",
        description: "The hosted service.",
      },
    ]);
    expect(projects.shop?.defaults).toEqual({ change: { effort: "max" } });
    expect(projects.docs?.repos.map((repo) => repo.key)).toEqual(["docs"]);
    expect(Object.keys(serversFor(config, "shop"))).toEqual(["linear"]);
  });

  it("refuse a missing repo, a repo in two projects, member settings that would be ignored, and a clash with a repo", () => {
    const repos =
      "repos:\n  a:\n    github: acme/a\n    description: a\n  b:\n    github: acme/b\n    description: b\n";
    const project = (name: string, members: string) =>
      `  ${name}:\n    description: ${name}\n    repos: [${members}]\n`;
    expect(() => configSetting(`${repos}projects:\n${project("p", "a, ghost")}`)).toThrow(
      /no repo named ghost/,
    );
    expect(() => configSetting(`${repos}projects:\n${project("p", "a, b")}${project("q", "a, b")}`)).toThrow(
      /already in project p/,
    );
    expect(() => configSetting(`${repos}projects:\n${project("p", "a")}`)).toThrow(/at least two repos/);
    expect(() =>
      configSetting(
        `${repos}  c:\n    github: acme/c\n    description: c\nprojects:\n${project("c2", "a, b")}${project("c", "a2")}`,
      ),
    ).toThrow();
    const clash = `${repos}  c:\n    github: acme/c\n    description: c\nprojects:\n${project("c", "a, b")}`;
    expect(() => configSetting(clash)).toThrow(/also a repo outside this project/);
    const memberMcp = `repos:\n  a:\n    github: acme/a\n    description: a\n    mcp: [linear]\n  b:\n    github: acme/b\n    description: b\nprojects:\n${project("p", "a, b")}mcpServers:\n  linear:\n    url: x\n`;
    expect(() => configSetting(memberMcp)).toThrow(/set its defaults, machine, and mcp on the project/);
    const memberMachine = `repos:\n  a:\n    github: acme/a\n    description: a\n    machine: medium\n  b:\n    github: acme/b\n    description: b\nprojects:\n${project("p", "a, b")}`;
    expect(() => configSetting(memberMachine)).toThrow(/set its defaults, machine, and mcp on the project/);
  });

  it("carry a repo's or project's machine size to its jobs, and refuse a size kiln doesn't launch", () => {
    const repos =
      "repos:\n  a:\n    github: acme/a\n    description: a\n  b:\n    github: acme/b\n    description: b\n  solo:\n    github: acme/solo\n    description: solo\n    machine: medium\n  plain:\n    github: acme/plain\n    description: plain\n";
    const config = parseDeployment(
      configSetting(`${repos}projects:\n  p:\n    description: p\n    repos: [a, b]\n    machine: medium\n`),
    );
    if (typeof config === "string") throw new Error(config);
    const projects = projectsOf(config);
    expect(projects.p?.machine).toBe("medium");
    expect(projects.solo?.machine).toBe("medium");
    expect(projects.plain?.machine).toBeUndefined();
    expect(resolveMachine("p", undefined, projects)).toBe("medium");
    expect(resolveMachine("p", "small", projects)).toBe("small");
    expect(resolveMachine("plain", undefined, projects)).toBe(defaultMachine);
    expect(resolveMachine("plain", "medium", projects)).toBe("medium");
    expect(() => configSetting(repos.replace("machine: medium", "machine: default"))).toThrow(
      /repos.solo.machine/,
    );
  });
});

describe("servers every job gets", () => {
  const parse = (server: Record<string, unknown>, mcp: string[] = []) =>
    parseDeployment(
      JSON.stringify({
        repos: { web: { github: "acme/web", description: "games", mcp } },
        mcpServers: { revyl: { command: "revyl", ...server } },
      }),
    );

  it("are listed on no repo or project, and go to every one", () => {
    const config = parse({ jobs: { everywhere: true } });
    if (typeof config === "string") throw new Error(config);
    expect(everyJobServers(config)).toEqual({ revyl: { command: "revyl", jobs: { everywhere: true } } });
    expect(serversFor(config, "web")).toEqual({});
    expect(parse({ jobs: { everywhere: true } }, ["revyl"])).toContain(
      "every job gets revyl already, so no repo or project lists it",
    );
  });

  it("name only MCP_ variables, so neither kiln's credentials nor a project's secrets reach every job", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
    expect(parse({ env: { KEY: "${GH_TOKEN}" }, jobs: { everywhere: true } })).toContain("rename GH_TOKEN");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
    expect(typeof parse({ env: { KEY: "${MCP_REVYL_API_KEY}" }, jobs: { everywhere: true } })).toBe("object");
  });

  it("can be the agent's own connection too, and never a project's", () => {
    const hosted = (agent: unknown) =>
      parseDeployment(
        JSON.stringify({
          mcpServers: {
            docs: {
              url: "https://docs.example/mcp",
              description: "Docs.",
              agent,
              jobs: { everywhere: true },
            },
          },
        }),
      );
    expect(typeof hosted({ everywhere: true })).toBe("object");
    expect(hosted(true)).toContain("the agent's own server is agent: { everywhere: true }");
  });

  it("are told what is wrong in a server's definition, not only that it is invalid", () => {
    expect(parse({ command: 5 })).toBe(
      "KILN_CONFIG is invalid: mcpServers.revyl.command: Invalid input: expected string, received number",
    );
    expect(parse({ jobs: { everywhere: true }, nope: 1 })).toBe(
      'KILN_CONFIG is invalid: mcpServers.revyl: Unrecognized key: "nope"',
    );
  });

  it("reach a job's machine without the setting only kiln reads", () => {
    expect(workerServer({ command: "revyl", jobs: { everywhere: true } })).toEqual({ command: "revyl" });
    expect(
      workerServer({
        url: "https://d",
        description: "D",
        agent: { everywhere: true },
        jobs: { everywhere: true },
      }),
    ).toEqual({ url: "https://d" });
  });
});

describe("the agent's name", () => {
  it("comes from the machine's KILN_AGENT_NAME, then kiln.config.yaml, then eve; kiln's code names no agent", () => {
    expect(agentName({ KILN_AGENT_NAME: "Mabel", KILN_CONFIG: JSON.stringify({ name: "Other" }) })).toBe(
      "Mabel",
    );
    expect(agentName({ KILN_CONFIG: JSON.stringify({ name: "Other" }) })).toBe("Other");
    expect(agentName({})).toBe("eve");
    expect(() => configSetting('name: "<script>"\n')).toThrow(/name/);
  });
});

describe("what pnpm run deploy uploads", () => {
  it("leaves out everything git ignores: the Vercel CLI reads .vercelignore and never .gitignore", () => {
    const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
    expect(read(".vercelignore")).toBe(read(".gitignore"));
    expect(read(".vercelignore").split("\n")).toEqual(
      expect.arrayContaining([".env", "kiln.config.yaml", "notes.local.md", "trajectories/"]),
    );
  });
});

describe("dependency release-age policy", () => {
  it("requires pnpm packages to be at least seven days old in strict mode", () => {
    const workspace = parseYaml(readFileSync(new URL("../pnpm-workspace.yaml", import.meta.url), "utf8")) as {
      readonly minimumReleaseAge?: unknown;
      readonly minimumReleaseAgeStrict?: unknown;
      readonly minimumReleaseAgeExcludePrune?: unknown;
    };
    expect(workspace.minimumReleaseAge).toBeGreaterThanOrEqual(7 * 24 * 60);
    expect(workspace.minimumReleaseAgeStrict).toBe(true);
    expect(workspace.minimumReleaseAgeExcludePrune).toBe(true);
  });

  it("pins worker machines to the same pnpm release as package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      readonly packageManager?: string;
    };
    expect(pkg.packageManager).toBe(`pnpm@${PNPM_VERSION}`);
  });
});
