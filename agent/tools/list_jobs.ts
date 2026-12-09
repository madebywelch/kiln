import { defineTool } from "eve/tools";
import { z } from "zod";
import { listJobs, readyQueuePositions } from "../../lib/board-jobs.ts";
import { team } from "../lib/board.ts";

export default defineTool({
  description:
    "List jobs in the worker pool, most recently active last: what is waiting, queued (with queuePosition: 1 is " +
    "next in line), running, blocked, or done.",
  inputSchema: z.object({
    state: z
      .enum(["open", "all", "waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"])
      .default("open")
      .describe("open means not finished: waiting, ready, claimed, or blocked."),
    limit: z.number().int().min(1).max(50).default(15),
  }),
  label: { start: () => "List jobs" },
  async execute({ state, limit }) {
    const jobs = await listJobs(team, { state, limit });
    const positions = jobs.some((job) => job.state === "ready") ? await readyQueuePositions(team) : undefined;
    return {
      jobs: jobs.map(({ origin: _origin, id, ref, needs, work, ...job }) => {
        const position = job.state === "ready" ? positions?.get(id) : undefined;
        return {
          job: `#${ref}`,
          ...job,
          ...(position !== undefined ? { queuePosition: position } : {}),
          ...(needs.length ? { dependsOn: needs.map((dep) => `#${dep}`) } : {}),
          ...(work ? { work: `#${work}` } : {}),
        };
      }),
    };
  },
});
