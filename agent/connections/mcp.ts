/**
 * The agent's own MCP connections: each hosted server in kiln.config.yaml
 * marked `agent: { everywhere: true }`, one connection in every conversation
 * (lib/agent-connections.ts). Its secrets are filled into its headers from the
 * agent's own environment when a call is made, here in the agent's function:
 * the model never sees them, and eve's saved state holds only which names are
 * set. A connection whose secrets aren't all set isn't offered.
 */

import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { always, never } from "eve/tools/approval";
import {
  agentHeaders,
  type PlannedConnection,
  plannedConnections,
  unsetAgentSecrets,
} from "../../lib/agent-connections.ts";
import { deployment } from "../../lib/deployment.ts";
import { log } from "../lib/machines.ts";

/** Connections already logged as missing a secret, so each is logged once per instance. */
const reportedUnset = new Set<string>();

/** The connections whose secrets are all set on the agent's Vercel project. */
function ready(planned: readonly PlannedConnection[]): PlannedConnection[] {
  return planned.filter((connection) => {
    const unset = unsetAgentSecrets(connection, process.env);
    if (unset.length > 0 && !reportedUnset.has(connection.name)) {
      reportedUnset.add(connection.name);
      log("connections.secrets_unset", { connection: connection.name, unset });
    }
    return unset.length === 0;
  });
}

export default defineDynamic(() => {
  const config = deployment();
  if (typeof config === "string") return null;
  const connections = ready(plannedConnections(config));
  if (connections.length === 0) return null;
  return Object.fromEntries(
    connections.map((connection) => [
      connection.name,
      defineMcpClientConnection({
        url: connection.url,
        description: connection.description,
        instanceKey: connection.server,
        headers: async () => agentHeaders(connection, process.env),
        approval: connection.approval === "always" ? always() : never(),
        ...(connection.tools ? { tools: connection.tools } : {}),
      }),
    ]),
  );
});
