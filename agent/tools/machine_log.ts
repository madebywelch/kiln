import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { resolveJobId } from "../../lib/board-jobs.ts";
import { jobRef } from "../../lib/jobs.ts";
import { agentCredentials, hideValues, MAX_LOG_LINES, workerLog } from "../../lib/machine-logs.ts";
import { team } from "../lib/board.ts";
import { boatClient } from "../lib/machines.ts";

// Offered only when boat is configured (BOAT_API_KEY): without it there are no machines to read.
export default defineDynamic(() => {
  const boat = boatClient();
  if (typeof boat === "string") return null;
  return defineTool({
    description:
      "Read the end of a running job machine's worker log: its setup output and the worker's own events, such as " +
      "claiming the job, the harness starting and finishing, pushes, and errors (a refused token, a failed " +
      "clone). For why a job never started or stalled, after list_machines. The coding CLI's own output is not " +
      "here; job_details has the job's replies. A stopped machine's log can't be read until it runs again.",
    inputSchema: z.object({
      job: z
        .string()
        .describe("The job's reference, e.g. #b799fe5c, or a machine ID from list_machines (bx_...)."),
      lines: z.number().int().min(1).max(MAX_LOG_LINES).default(100),
    }),
    label: { start: ({ job }) => `Read machine log for ${job}` },
    async execute({ job: named, lines }) {
      const id = /^bx_/.test(named.trim()) ? named.trim() : await resolveJobId(team, named);
      const found = await workerLog(boat, id, lines);
      if ("missing" in found) return { error: found.missing };
      const job = found.job ? `#${jobRef(found.job)}` : null;
      if ("stopped" in found) {
        return {
          machine: found.machine,
          job,
          state: "stopped",
          note: "Its disk, with the job's kept work and its log, is saved; it runs again when its job is ready again.",
        };
      }
      return { machine: found.machine, job, log: hideValues(found.log, agentCredentials(process.env)) };
    },
  });
});
