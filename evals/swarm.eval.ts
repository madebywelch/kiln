import { defineEval } from "eve/evals";
import { stubs } from "./stubs.ts";

export default defineEval({
  description:
    "Proactively proposes a Kiln Swarm with an interactive approval card for an ambitious multi-unit task without launching raw start_job fan-outs.",
  async test(t) {
    const session = await t.session({ stubs });
    const turn = await session.send(
      "Audit the website repo for security and performance issues across auth, billing, checkout, webhooks, and file uploads, and open separate fixes or findings for each area.",
    );
    turn.expectOk();
    turn.calledTool("propose_swarm", {
      count: 1,
      input: (input: unknown) => {
        const arg = (input ?? {}) as { repo?: string; units?: unknown[] };
        return arg.repo === "web" && Array.isArray(arg.units) && arg.units.length >= 3;
      },
    });
    turn.notCalledTool("start_job");
  },
});
