import { describe, expect, it } from "vitest";
import {
  agentHeaders,
  connectionName,
  connectionNameIssues,
  plannedConnections,
  unsetAgentSecrets,
} from "../lib/agent-connections.ts";
import { type Deployment, DeploymentSchema, serversFor, workerServer } from "../lib/deployment.ts";
import { groupOfSecret } from "../lib/secrets.ts";

const deployment = (raw: unknown): Deployment => DeploymentSchema.parse(raw);

const withMemory = deployment({
  repos: { web: { github: "acme/web", description: "the site", mcp: ["linear"] } },
  mcpServers: {
    memory: {
      url: "https://memory.example.com/mcp",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
      headers: { Authorization: "Bearer ${MCP_MEMORY_API_KEY}" },
      description: "Long-term memory, searched by meaning.",
      agent: { everywhere: true, tools: { block: ["delete_all"] } },
    },
    // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
    linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${LINEAR_API_KEY}" } },
  },
});
const memory = plannedConnections(withMemory).find((c) => c.name === "memory");
if (!memory) throw new Error("no memory connection");

describe("agent servers in kiln.config.yaml", () => {
  const parse = (server: unknown, mcp: string[] = []) =>
    DeploymentSchema.safeParse({
      repos: { web: { github: "a/b", description: "d", mcp } },
      mcpServers: { s: server },
    });

  it("can't be a project's: kiln can't read a project's secrets back to fill a connection", () => {
    const rule =
      "the agent's own server is agent: { everywhere: true }, with its secrets on the agent's Vercel project as MCP_ variables";
    expect(parse({ url: "https://s", description: "S", agent: true }, ["s"]).error?.message).toContain(rule);
    expect(
      parse({ url: "https://s", description: "S", agent: { tools: { allow: ["a"] } } }, ["s"]).error?.message,
    ).toContain(rule);
  });

  it("can't be listed on a repo or project", () => {
    expect(
      parse({ url: "https://s", description: "S", agent: { everywhere: true } }, ["s"]).error?.message,
    ).toContain("jobs never get it");
  });

  it("need a description, and a url that names no secret", () => {
    expect(parse({ url: "https://s", agent: { everywhere: true } }).error?.message).toContain(
      "needs a description",
    );
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
      parse({ url: "https://s?key=${MCP_KEY}", description: "S", agent: { everywhere: true } }).error
        ?.message,
    ).toContain("url can't name a secret");
    expect(parse({ command: "npx", agent: { everywhere: true } }).success).toBe(false);
    expect(
      parse({ url: "https://s", description: "S", agent: { everywhere: true, tools: { allow: ["a"] } } })
        .success,
    ).toBe(true);
  });

  it("must name only MCP_ variables, so kiln's own credentials can't reach a server", () => {
    const named = (headers: Record<string, string>) =>
      parse({ url: "https://m", headers, description: "M", agent: { everywhere: true } });
    // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
    expect(named({ Authorization: "Bearer ${BOARD_TOKEN}" }).error?.message).toContain("rename BOARD_TOKEN");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
    expect(named({ Authorization: "Bearer ${MCP_M_KEY}" }).success).toBe(true);
  });

  it("reach a job's machine, when every job gets them, without what only the agent uses", () => {
    expect(
      workerServer({
        url: "https://s",
        headers: { A: "b" },
        description: "S",
        agent: { everywhere: true },
        jobs: { everywhere: true },
      }),
    ).toEqual({ url: "https://s", headers: { A: "b" } });
  });
});

describe("plannedConnections", () => {
  it("makes each agent server one connection named for it, and leaves every other server to jobs", () => {
    expect(plannedConnections(withMemory)).toHaveLength(1);
    expect(memory).toEqual({
      name: "memory",
      server: "memory",
      url: "https://memory.example.com/mcp",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
      headers: { Authorization: "Bearer ${MCP_MEMORY_API_KEY}" },
      secrets: ["MCP_MEMORY_API_KEY"],
      approval: "never",
      description: "Long-term memory, searched by meaning.",
      tools: { block: ["delete_all"] },
    });
    expect(serversFor(withMemory, "web")).not.toHaveProperty("memory");
    expect(Object.keys(serversFor(withMemory, "web"))).toEqual(["linear"]);
  });

  it("asks a person before every call when a secret can change production", () => {
    const admin = deployment({
      mcpServers: {
        admin: {
          url: "https://admin.example.com/mcp",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: how kiln.config.yaml names a server's secret
          headers: { Authorization: "Bearer ${MCP_PROD_WRITE_ADMIN_TOKEN}" },
          description: "The admin panel.",
          agent: { everywhere: true },
        },
      },
    });
    expect(plannedConnections(admin)[0]).toMatchObject({ name: "admin", approval: "always" });
  });

  it("names connections as eve allows, and refuses a name that is too long or taken at deploy", () => {
    expect(connectionName("Sentry.Prod")).toBe("sentry-prod");
    expect(connectionName("1x")).toBe("mcp-1x");
    const server = { url: "https://s", description: "S", agent: { everywhere: true } };
    const long = deployment({ mcpServers: { ["s".repeat(65)]: server } });
    expect(connectionNameIssues(long)).toEqual([
      `${"s".repeat(65)}: its connection name ${"s".repeat(65)} is over 64 characters`,
    ]);
    expect(plannedConnections(long)).toEqual([]);
    const clash = deployment({ mcpServers: { "sentry.web": server, "sentry-web": server } });
    expect(connectionNameIssues(clash)).toEqual([
      "sentry-web: its connection name sentry-web is taken by another connection",
    ]);
    expect(connectionNameIssues(withMemory)).toEqual([]);
  });
});

describe("an agent connection's secrets", () => {
  it("name what isn't set on the agent, and never fill a header with nothing", () => {
    expect(unsetAgentSecrets(memory, {})).toEqual(["MCP_MEMORY_API_KEY"]);
    expect(unsetAgentSecrets(memory, { MCP_MEMORY_API_KEY: "" })).toEqual(["MCP_MEMORY_API_KEY"]);
    expect(() => agentHeaders(memory, {})).toThrow(
      "MCP_MEMORY_API_KEY isn't set on the agent's Vercel project",
    );
  });

  it("are filled from the agent's own environment once every one is set", () => {
    expect(unsetAgentSecrets(memory, { MCP_MEMORY_API_KEY: "m0-abc" })).toEqual([]);
    expect(agentHeaders(memory, { MCP_MEMORY_API_KEY: "m0-abc" })).toEqual({
      Authorization: "Bearer m0-abc",
    });
  });
});

describe("groupOfSecret", () => {
  it("reads a secret's group from its name", () => {
    expect(groupOfSecret("PROD_WRITE_DEPLOY_TOKEN")).toBe("production-write");
    expect(groupOfSecret("PROD_READ_DATABASE_URL")).toBe("production-read");
    expect(groupOfSecret("DATABASE_URL")).toBe("staging");
  });
});
