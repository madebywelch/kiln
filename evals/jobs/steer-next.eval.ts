import { defineEval } from "eve/evals";
import { stubs } from "../stubs.ts";

const input = (value: unknown) => value as { job?: string; message?: string; when?: string };

export default defineEval({
  description: "An extra step for a running job is sent as a steer it takes up after its current pass.",
  async test(t) {
    const session = await t.session({ stubs });
    const turn = await session.send(
      "For #b799fe5c, also add a line to CHANGELOG.md about the new theme before it wraps up.",
    );
    turn.expectOk();
    turn.calledTool("steer_job", {
      count: 1,
      input: (value: unknown) => {
        const steer = input(value);
        return (
          /b799fe5c/.test(steer.job ?? "") && steer.when !== "now" && /changelog/i.test(steer.message ?? "")
        );
      },
    });
    turn.notCalledTool("start_job");
  },
});
