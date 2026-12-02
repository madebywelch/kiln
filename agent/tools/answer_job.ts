import { defineTool } from "eve/tools";
import { z } from "zod";
import { answerJob, resolveJobId } from "../../lib/board-jobs.ts";
import { team } from "../lib/board.ts";
import { refreshCard } from "../lib/job-cards.ts";

export default defineTool({
  description:
    "Pass a person's answer to a job that stopped with a question. A job that asked in the last few " +
    "minutes is still waiting on its machine and continues at once; an older one resumes on its machine, " +
    "with its work and session, when a slot is free.",
  inputSchema: z.object({
    job: z.string().describe("The job's reference, e.g. #b799fe5c."),
    answer: z.string().min(1).describe("The answer, with any decision or context the worker needs."),
  }),
  label: { start: ({ job }) => `Answer job ${job}` },
  async execute({ job: named, answer }) {
    const job = await answerJob(team, await resolveJobId(team, named), answer);
    await refreshCard(job.id);
    return { job: `#${job.ref}`, state: job.state };
  },
});
