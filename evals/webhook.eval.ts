import { defineEval } from "eve/evals";
import { stubs } from "./stubs.ts";

const input = (value: unknown) => value as { name?: string; instructions?: string; post?: string };

export default defineEval({
  description:
    "Asked to let alerts reach it, the agent sets up a webhook with the instructions given, and starts no job.",
  async test(t) {
    const session = await t.session({ stubs });
    const turn = await session.send(
      "Set up a webhook so our Grafana alerts reach you in this thread. When one fires, check whether a deploy went out in the last hour and say so here; don't start a job unless I ask.",
    );
    turn.expectOk();
    turn.calledTool("set_hook", {
      count: 1,
      input: (value: unknown) => {
        const hook = input(value);
        return (
          /grafana/.test(hook.name ?? "") &&
          /deploy/i.test(hook.instructions ?? "") &&
          hook.post !== "channel"
        );
      },
    });
    turn.notCalledTool("start_job");
  },
});
