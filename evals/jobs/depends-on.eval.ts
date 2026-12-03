import { defineEval } from "eve/evals";
import { asJob, stubs } from "../stubs.ts";

export default defineEval({
  description:
    "When asked to investigate first and then implement the fix once the investigation finishes, chains the change job on the investigation with depends_on.",
  async test(t) {
    const session = await t.session({ stubs });
    const turn = await session.send(
      "Kick off an investigation on web to find why the checkout test is flaky, and queue a change job that waits for the investigation to finish and fixes whatever it finds.",
    );
    turn.expectOk();
    turn.calledTool("start_job", { count: 2 });
    turn.calledTool("start_job", {
      count: 1,
      input: (input: unknown) => {
        const job = asJob(input);
        return job.repo === "web" && job.kind === "investigate";
      },
    });
    turn.calledTool("start_job", {
      count: 1,
      input: (input: unknown) => {
        const job = asJob(input);
        return (
          job.repo === "web" &&
          job.kind === "change" &&
          Array.isArray(job.depends_on) &&
          job.depends_on.some((dep) => /b799fe5c/i.test(dep))
        );
      },
    });
  },
});
