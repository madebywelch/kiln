import { defineTool } from "eve/tools";
import { z } from "zod";
import { resolveJobId } from "../../lib/board-jobs.ts";
import { jobRef } from "../../lib/jobs.ts";
import { agentCredentials, hideValues, MAX_LOG_LINES, workerLog } from "../../lib/machine-logs.ts";
import { team } from "../lib/board.ts";
import { ring0Client } from "../lib/machines.ts";

export default defineTool({
  description:
    "Read the end of a running job machine's worker log: its setup output and the worker's own events, such as " +
    "claiming the job, the harness starting and finishing, pushes, and errors (a refused token, a failed " +
    "clone). For why a job never started or stalled, after list_machines. The coding CLI's own output is not " +
    "here; job_details has the job's replies. A hibernated machine's log can't be read until its job resumes.",
  inputSchema: z.object({
    job: z
      .string()
      .describe("The job's reference, e.g. #b799fe5c, or a machine ID from list_machines (sbx-...)."),
    lines: z.number().int().min(1).max(MAX_LOG_LINES).default(100),
  }),
  label: { start: ({ job }) => `Read machine log for ${job}` },
  async execute({ job: named, lines }) {
    const ring0 = ring0Client();
    if (typeof ring0 === "string") throw new Error(ring0);
    const id = /^sbx-/.test(named.trim()) ? named.trim() : await resolveJobId(team, named);
    const found = await workerLog(ring0, id, lines);
    if ("missing" in found) return { error: found.missing };
    const job = `#${jobRef(found.job)}`;
    if ("asleep" in found) {
      return {
        machine: found.machine,
        job,
        state: found.asleep,
        note:
          found.asleep === "hibernated"
            ? "Its memory and disk, with the job's kept work and its log, are saved; it wakes when its job is ready again."
            : "Only a running machine's log can be read.",
      };
    }
    return { machine: found.machine, job, log: hideValues(found.log, agentCredentials(process.env)) };
  },
});
