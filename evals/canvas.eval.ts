import { defineEval } from "eve/evals";
import { stubs } from "./stubs.ts";

export default defineEval({
  description:
    "Asked for a living document, the agent makes a canvas here, then changes that canvas when asked.",
  async test(t) {
    const session = await t.session({ stubs });
    const first = await session.send(
      "Can you start a canvas in here for the holiday theme launch? Goals, owners, and open questions. We'll keep updating it.",
    );
    first.expectOk();
    first.calledTool("canvas_create", { count: 1 });
    first.notCalledTool("start_job");

    const second = await session.send(
      "Add a risk to the canvas: the snow animation may hurt performance on old phones.",
    );
    second.expectOk();
    second.calledTool("canvas_edit", {
      input: (input: unknown) => (input as { canvas?: string }).canvas?.includes("F0CANVAS01") === true,
    });
    second.notCalledTool("canvas_create");
  },
});
