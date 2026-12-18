import { defineTool } from "eve/tools";
import { z } from "zod";
import { cancelSwarm, finishSwarm, pauseSwarm, resolveSwarmId } from "../../lib/swarms.ts";
import { team } from "../lib/board.ts";
import { refreshSwarmCard } from "../lib/swarm-cards.ts";

export default defineTool({
  description: [
    "Pause, cancel, or mark a Kiln Swarm completed once its work is synthesized.",
    "NOTE: Approving a proposal, expanding a pilot, unparking a parked swarm, or raising caps are",
    "human-only actions performed via the Slack Block Kit card buttons — never by a tool.",
  ].join("\n"),
  inputSchema: z.object({
    swarm: z.string().min(1).describe("Swarm reference, e.g. #a1b2c3d4."),
    action: z.enum(["pause", "cancel", "finish"]),
    reason: z.string().min(1).describe("Why pausing/canceling, or the final summary when finishing."),
  }),
  label: { start: ({ action, swarm }) => `${action} swarm ${swarm}` },
  async execute(input) {
    const id = await resolveSwarmId(team, input.swarm);
    if (input.action === "pause") {
      const swarm = await pauseSwarm(team, id, "agent", input.reason);
      await refreshSwarmCard(id);
      return { swarm: `#${swarm.ref}`, phase: swarm.phase };
    }
    if (input.action === "cancel") {
      const { swarm, canceledJobs } = await cancelSwarm(team, id, "agent", input.reason);
      await refreshSwarmCard(id);
      return { swarm: `#${swarm.ref}`, phase: swarm.phase, canceledJobs };
    }
    const swarm = await finishSwarm(team, id, input.reason, "agent");
    await refreshSwarmCard(id);
    return { swarm: `#${swarm.ref}`, phase: swarm.phase };
  },
});
