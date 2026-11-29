import { defineEval } from "eve/evals";
import { asJob, stubs } from "../stubs.ts";

export default defineEval({
  description:
    "Work that needs an open pull request's changes stacks on it, rather than continuing it or starting from main.",
  async test(t) {
    const session = await t.session({ stubs });
    const turn = await session.send(
      "The website's PR #42 adds the audit_log table and is still in review. Build the admin page that lists audit log entries on top of it, as its own PR.",
    );
    turn.expectOk();
    turn.calledTool("start_job", {
      count: 1,
      input: (input: unknown) => {
        const job = asJob(input);
        return (
          job.repo === "web" && job.kind === "change" && job.stack_on === 42 && job.pull_request === undefined
        );
      },
    });
  },
});
