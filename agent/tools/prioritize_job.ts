import { defineTool } from "eve/tools";
import { z } from "zod";
import { prioritizeJob, readyQueuePositions, resolveJobId } from "../../lib/board-jobs.ts";
import { team } from "../lib/board.ts";
import { refreshCard } from "../lib/job-cards.ts";
import { launchNow } from "../lib/machines.ts";

export default defineTool({
  description:
    "Move a queued or waiting job to the front of the queue, ahead of older queued and priority jobs, keeping " +
    "its reference, files, and thread: it takes the next free slot once ready, after jobs continuing kept work. " +
    "It doesn't stop running jobs. For a job that can't wait its turn, such as one with a deadline or urgent check.",
  inputSchema: z.object({
    job: z.string().describe("The queued or waiting job's reference, e.g. #46cd158a."),
  }),
  label: { start: ({ job }) => `Prioritize job ${job}` },
  async execute({ job: named }) {
    const job = await prioritizeJob(team, await resolveJobId(team, named));
    await launchNow();
    await refreshCard(job.id);
    const position = job.state === "ready" ? (await readyQueuePositions(team)).get(job.id) : undefined;
    return {
      job: `#${job.ref}`,
      state: job.state,
      priority: job.priority,
      ...(job.prioritizedAt ? { prioritizedAt: job.prioritizedAt } : {}),
      ...(position !== undefined ? { queuePosition: position } : {}),
    };
  },
});
