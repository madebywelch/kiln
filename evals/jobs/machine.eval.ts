import { defineEval } from "eve/evals";
import { asJob, stubsFor } from "../stubs.ts";

export default defineEval({
  description: "A machine size asked for in chat reaches the job.",
  async test(t) {
    const session = await t.session({ stubs: stubsFor("claude opus/high", "medium") });
    const turn = await session.send(
      "On the website, fix the flaky checkout test that times out in CI. Its build is heavy: give the job the bigger machine.",
    );
    turn.expectOk();
    turn.calledTool("start_job", {
      count: 1,
      input: (input: unknown) => asJob(input).repo === "web" && asJob(input).machine === "medium",
    });
  },
});
