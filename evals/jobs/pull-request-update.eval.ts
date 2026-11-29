import { defineEval } from "eve/evals";
import { updateMessage } from "../../lib/pull-watch.ts";
import { stubs } from "../stubs.ts";

const update = updateMessage("b799f812", "Add a christmas theme", "web", [
  "acme/web#42 (draft):",
  "- CI failed on a1b2c3d: test (unit).",
]);

export default defineEval({
  description:
    "A pull request update from GitHub is passed on briefly; with no one asking and no standing rule, it starts no job.",
  async test(t) {
    const session = await t.session({ stubs });
    const turn = await session.send(update);
    turn.expectOk();
    turn.notCalledTool("start_job");
  },
});
