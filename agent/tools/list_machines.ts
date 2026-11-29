import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { jobRef } from "../../lib/jobs.ts";
import { jobMachines } from "../../lib/machine-logs.ts";
import { team } from "../lib/board.ts";
import { boatClient } from "../lib/machines.ts";

// Offered only when boat is configured (BOAT_API_KEY): without it there are no machines to see.
export default defineDynamic(() => {
  const boat = boatClient();
  if (typeof boat === "string") return null;
  return defineTool({
    description:
      "List the job machines on boat.dev, kiln's compute: one per job, each with its job, harness, state, setup " +
      "progress or error, and age. For diagnosing jobs that sit ready, never start, or stall. A stopped machine " +
      "holds a job's kept work. Read a running one's worker log with machine_log.",
    inputSchema: z.object({}),
    label: { start: () => "List job machines" },
    async execute() {
      const machines = await jobMachines(boat);
      return {
        machines: await Promise.all(
          machines.map(async ({ job, ...machine }) => ({
            ...machine,
            job: job ? `#${jobRef(job)}` : null,
            jobState: job
              ? await team.thread(job, { limit: 1 }).then(
                  ({ message }) => message.task?.state ?? "unknown",
                  () => "gone",
                )
              : null,
          })),
        ),
      };
    },
  });
});
