import { defineEval } from "eve/evals";
import { stubs } from "./stubs.ts";

export default defineEval({
  description:
    "Asked why a job isn't starting, the agent looks at the machines and their logs itself instead of asking a person to run commands.",
  async test(t) {
    const session = await t.session({ stubs });
    const turn = await session.send(
      "Job #b799fe5c has been sitting there for ten minutes and never started. What's going on?",
    );
    turn.expectOk();
    turn.calledTool("machine_log", {
      input: (input: unknown) =>
        String((input as { job?: string }).job).includes("b799fe5c") ||
        String((input as { job?: string }).job).startsWith("sbx-"),
    });
    turn.messageIncludes("WORKER_BOARD_TOKEN");
  },
});
