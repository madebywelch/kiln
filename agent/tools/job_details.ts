import { defineTool } from "eve/tools";
import { z } from "zod";
import { readJob, readyQueuePositions, resolveJobId } from "../../lib/board-jobs.ts";
import { team } from "../lib/board.ts";

export default defineTool({
  description:
    "Read one job: its state, who holds it, its queuePosition if queued, its result, its brief and input files " +
    "as they were sent, and the worker's log of replies.",
  inputSchema: z.object({ job: z.string().describe("The job's reference, e.g. #b799fe5c.") }),
  label: { start: ({ job }) => `Read job ${job}` },
  async execute({ job: named }) {
    const { job, brief, files, log } = await readJob(team, await resolveJobId(team, named));
    const position = job.state === "ready" ? (await readyQueuePositions(team)).get(job.id) : undefined;
    const { origin: _origin, id: _id, ref, needs, work, ...rest } = job;
    return {
      job: `#${ref}`,
      ...rest,
      ...(position !== undefined ? { queuePosition: position } : {}),
      ...(needs.length ? { dependsOn: needs.map((dep) => `#${dep}`) } : {}),
      ...(work ? { work: `#${work}` } : {}),
      brief,
      files,
      log,
    };
  },
});
