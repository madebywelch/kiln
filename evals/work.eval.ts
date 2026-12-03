import { defineEval } from "eve/evals";
import { asJob, stubs } from "./stubs.ts";

export default defineEval({
  description:
    "When asked to track a multi-PR initiative as a work item and kick off its first job, creates the work item and links start_job with work.",
  async test(t) {
    const session = await t.session({ stubs });
    const turn = await session.send(
      "Let's track the holiday theme rollout for web as a work item (goal: ship falling snow and a seasonal toggle across a couple of PRs, decision: respect prefers-reduced-motion), and start the first change job on web to add falling snow on the landing page.",
    );
    turn.expectOk();
    turn.calledTool("start_work", {
      count: 1,
      input: (input: unknown) => {
        const work = (input ?? {}) as { title?: string; goal?: string; repo?: string };
        return work.repo === "web" && Boolean(work.title) && /snow|holiday|seasonal/i.test(work.goal ?? "");
      },
    });
    turn.calledTool("start_job", {
      count: 1,
      input: (input: unknown) => {
        const job = asJob(input);
        return (
          job.repo === "web" &&
          job.kind === "change" &&
          /a1b2c3d4/i.test(job.work ?? "") &&
          /snow/i.test(job.brief ?? "")
        );
      },
    });
  },
});
