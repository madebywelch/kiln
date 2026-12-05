/**
 * The agent's own MCP connections, so it can look things up itself (an error in
 * Sentry, a metric in Grafana) instead of starting a job for every question.
 *
 * A hosted server in kiln.config.yaml marked `agent: { everywhere: true }` is
 * one connection, named for the server, in every conversation. The ${NAME}s in
 * its headers come from the agent's own environment (AGENT_SECRET_PREFIX),
 * filled in when a call is made, by the agent's function: the model never sees
 * a value, and eve keeps only names. Jobs never get it. A server whose secrets
 * can change production (a name with the production-write prefix behind
 * AGENT_SECRET_PREFIX) asks a person before every call. A connection whose
 * secrets aren't all set isn't offered.
 *
 * A project's own secrets are for its jobs alone: kiln writes them to ring0 and
 * can't read them back, so no connection of the agent's is filled from them.
 */

import {
  AGENT_SECRET_PREFIX,
  type Deployment,
  isEverywhere,
  secretsNamedBy,
  type ToolFilter,
} from "./deployment.ts";
import { groupOfSecret } from "./secrets.ts";

export interface PlannedConnection {
  /** The server's name as eve takes it: the connection's name, and its tools' prefix. */
  readonly name: string;
  readonly server: string;
  readonly url: string;
  /** With their ${NAME}s, filled in only when a call is made. */
  readonly headers: Readonly<Record<string, string>>;
  readonly description: string;
  /** The secrets its headers name. */
  readonly secrets: readonly string[];
  /** Ask a person before every call: its secrets can change production. */
  readonly approval: "never" | "always";
  readonly tools?: ToolFilter;
}

const MAX_NAME = 64;

/** eve's connection name for a server: letters, digits, - and _, starting with a letter. */
export function connectionName(server: string): string {
  const name = server.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  return /^[a-z]/.test(name) ? name : `mcp-${name}`;
}

/** Every connection this deployment describes, whatever its name's length. */
function describedConnections(config: Deployment): PlannedConnection[] {
  return Object.entries(config.mcpServers).flatMap(([server, definition]) => {
    if (!("url" in definition) || !definition.agent || !isEverywhere(definition)) return [];
    const secrets = secretsNamedBy({ [server]: { url: definition.url, headers: definition.headers } });
    const changesProduction = secrets.some(
      (secret) => groupOfSecret(secret.slice(AGENT_SECRET_PREFIX.length)) === "production-write",
    );
    return [
      {
        name: connectionName(server),
        server,
        url: definition.url,
        headers: definition.headers ?? {},
        description: definition.description ?? server,
        secrets,
        approval: changesProduction ? "always" : "never",
        ...(definition.agent.tools ? { tools: definition.agent.tools } : {}),
      } satisfies PlannedConnection,
    ];
  });
}

/** Every connection the agent gets from this deployment, whether or not its secrets are set. */
export function plannedConnections(config: Deployment): PlannedConnection[] {
  return describedConnections(config).filter((connection) => connection.name.length <= MAX_NAME);
}

/** Connections whose names are too long for eve, or taken twice, for `pnpm run deploy` to refuse. */
export function connectionNameIssues(config: Deployment): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const { name, server } of describedConnections(config)) {
    if (name.length > MAX_NAME)
      issues.push(`${server}: its connection name ${name} is over ${MAX_NAME} characters`);
    if (seen.has(name)) issues.push(`${server}: its connection name ${name} is taken by another connection`);
    seen.add(name);
  }
  return issues;
}

/**
 * The secrets a connection names that the agent's environment doesn't set (empty counts as unset). It's
 * offered only when there are none.
 */
export function unsetAgentSecrets(
  connection: PlannedConnection,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  return connection.secrets.filter((secret) => !env[secret]);
}

/** A connection's headers, filled from the agent's environment. Throws naming an unset secret, never a value. */
export function agentHeaders(
  connection: PlannedConnection,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(connection.headers).map(([header, template]) => [
      header,
      template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, secret: string) => {
        const found = env[secret];
        if (!found) throw new Error(`${secret} isn't set on the agent's Vercel project`);
        return found;
      }),
    ]),
  );
}
