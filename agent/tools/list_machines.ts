import { defineTool } from "eve/tools";
import { z } from "zod";
import { jobRef } from "../../lib/jobs.ts";
import { machineViews } from "../../lib/machine-logs.ts";
import { team } from "../lib/board.ts";
import { ring0Client } from "../lib/machines.ts";

export default defineTool({
  description:
    "List the job machines on ring0.run, kiln's compute: one microVM per job, each with its job, harness, " +
    "size, state, and age. For diagnosing jobs that sit ready, never start, or stall. A hibernated machine holds a " +
    "job's kept work; a stopped or error one is over and is deleted within a minute. Read a running one's " +
    "worker log with machine_log: a machine's first two minutes are its setup, and the log says how far it is.",
  inputSchema: z.object({}),
  label: { start: () => "List job machines" },
  async execute() {
    const ring0 = ring0Client();
    if (typeof ring0 === "string") throw new Error(ring0);
    const machines = await machineViews(ring0);
    return {
      machines: await Promise.all(
        machines.map(async ({ job, ...machine }) => ({
          ...machine,
          job: `#${jobRef(job)}`,
          jobState: await team.thread(job, { limit: 1 }).then(
            ({ message }) => message.task?.state ?? "unknown",
            () => "gone",
          ),
        })),
      ),
    };
  },
});
