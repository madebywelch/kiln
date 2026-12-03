import { defineTool } from "eve/tools";
import { z } from "zod";
import { listWork } from "../../lib/work.ts";
import { team } from "../lib/board.ts";

export default defineTool({
  description:
    "List durable work items (efforts) on the board, most recently active last: what is active, waiting on " +
    "dependencies, blocked, completed, or canceled.",
  inputSchema: z.object({
    state: z
      .enum(["open", "all", "ready", "waiting", "blocked", "completed", "canceled"])
      .default("open")
      .describe("open means not finished: ready, waiting, or blocked."),
    repo: z.string().optional().describe("Filter to work items for one repo or project key."),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  label: { start: () => "List work items" },
  async execute({ state, repo, limit }) {
    const items = await listWork(team, { state, ...(repo ? { repo } : {}), limit });
    return {
      work: items.map((item) => ({
        work: `#${item.ref}`,
        state: item.state,
        title: item.title,
        ...(item.repo ? { repo: item.repo } : {}),
        ...(item.needs.length ? { dependsOn: item.needs.map((ref) => `#${ref}`) } : {}),
        ...(item.blockedReason ? { blocked: item.blockedReason } : {}),
        ...(item.next ? { next: item.next } : {}),
        ...(item.jobs.length ? { jobs: item.jobs.map((ref) => `#${ref}`) } : {}),
        ...(item.prs.length ? { prs: item.prs } : {}),
        ...(item.result ? { result: item.result } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
        createdAt: item.createdAt,
      })),
    };
  },
});
