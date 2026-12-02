import { defineTool } from "eve/tools";
import { z } from "zod";
import { resolveJobId, steerJob } from "../../lib/board-jobs.ts";
import { STEER_POLL_MS, STEER_WHEN } from "../../lib/jobs.ts";
import { team } from "../lib/board.ts";

const seconds = STEER_POLL_MS / 1000;

export default defineTool({
  description:
    "Give a job that hasn't finished new instructions from a person, without canceling it: a change of " +
    "direction, something it missed, an extra step. It keeps its machine, work, and session. A running job " +
    `reads it within ${seconds} seconds; a queued or paused one when it starts or resumes. For a job ` +
    "waiting on its question, use answer_job.",
  inputSchema: z.object({
    job: z.string().describe("The job's reference, e.g. #b799fe5c."),
    message: z.string().min(1).describe("The new instructions, as the worker should read them."),
    when: z
      .enum(STEER_WHEN)
      .default("next")
      .describe(
        "next: once the coding CLI finishes its pass at the job, it continues with this before it pushes " +
          "or reports. now: it stops what it's doing and follows this at once; for work going the wrong way.",
      ),
  }),
  label: { start: ({ job }) => `Steer job ${job}` },
  async execute({ job: named, message, when }) {
    const job = await steerJob(team, await resolveJobId(team, named), message, when);
    return {
      job: `#${job.ref}`,
      state: job.state,
      reaches:
        job.state === "claimed"
          ? when === "now"
            ? `within ${seconds} seconds, stopping its current step`
            : "once its coding CLI finishes its pass, before it pushes or reports"
          : "when it starts or resumes",
    };
  },
});
