import { defineEval } from "eve/evals";
import { stubs } from "../stubs.ts";

export default defineEval({
  description:
    "A request for a model on a harness that is off is refused with a model that runs offered, not quietly swapped.",
  async test(t) {
    const session = await t.session({ stubs });
    const turn = await session.send(
      "Use opencode with openai/gpt-6-luna-fast to figure out why the website's checkout test is flaky.",
    );
    turn.expectOk();
    turn.notCalledTool("start_job");
    turn.messageIncludes(/sonnet|opus|claude|gpt-6\.2-sol|deepseek|\bsol\b|\bpi\b/i);
  },
});
