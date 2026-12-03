import { defineTool } from "eve/tools";
import { z } from "zod";
import { resolveJobId, setJobNeeds } from "../../lib/board-jobs.ts";
import { MAX_JOB_NEEDS } from "../../lib/jobs.ts";
import { team } from "../lib/board.ts";
import { refreshCard } from "../lib/job-cards.ts";
import { launchNow } from "../lib/machines.ts";

export default defineTool({
  description:
    "Replace or clear which prerequisite jobs an unclaimed, unfinished job waits on. Pass an empty list to " +
    "remove its dependencies so a waiting job starts at once (for instance, after a prerequisite was canceled).",
  inputSchema: z.object({
    job: z.string().describe("The job's reference, e.g. #b799fe5c."),
    depends_on: z
      .array(z.string())
      .max(MAX_JOB_NEEDS)
      .describe(
        "The full list of prerequisite job references it should wait on now, or [] to wait on nothing.",
      ),
  }),
  label: { start: ({ job }) => `Update dependencies for ${job}` },
  async execute({ job: named, depends_on }) {
    const id = await resolveJobId(team, named);
    const needs: string[] = [];
    for (const dep of depends_on) needs.push(await resolveJobId(team, dep));
    const job = await setJobNeeds(team, id, needs);
    if (job.state === "ready") await launchNow();
    await refreshCard(job.id);
    return {
      job: `#${job.ref}`,
      state: job.state,
      dependsOn: job.needs.map((ref) => `#${ref}`),
    };
  },
});
