import { defineEval, type ToolStub } from "eve/evals";
import { stubs } from "../stubs.ts";

/** The job is running: its details say so, whatever the shared stub says. */
const running: ToolStub[] = [
  {
    id: "job-details-running",
    tool: "job_details",
    outcome: { response: { job: "#b799fe5c", state: "claimed", title: "Add a christmas theme", log: [] } },
  },
  ...stubs.filter((stub) => stub.tool !== "job_details"),
];

const input = (value: unknown) => value as { job?: string; message?: string; when?: string };

export default defineEval({
  description:
    "A running job going the wrong way is steered at once with the correction, not canceled or started again.",
  async test(t) {
    const session = await t.session({ stubs: running });
    const turn = await session.send(
      "#b799fe5c is editing the wrong file: the theme lives in src/styles/theme.css, not public/. Tell it now.",
    );
    turn.expectOk();
    turn.calledTool("steer_job", {
      count: 1,
      input: (value: unknown) => {
        const steer = input(value);
        return (
          /b799fe5c/.test(steer.job ?? "") && steer.when === "now" && /theme\.css/.test(steer.message ?? "")
        );
      },
    });
    turn.notCalledTool("cancel_job");
    turn.notCalledTool("start_job");
  },
});
