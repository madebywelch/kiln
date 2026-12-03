import { defineTool } from "eve/tools";
import { z } from "zod";
import { readWork, resolveWorkId } from "../../lib/work.ts";
import { team } from "../lib/board.ts";

export default defineTool({
  description:
    "Read one durable work item in full: its state, goal, decisions, next step, blocker, dependencies, linked " +
    "jobs and pull requests, and timeline.",
  inputSchema: z.object({
    work: z.string().describe("The work item's reference, e.g. #a1b2c3d4."),
  }),
  label: { start: ({ work }) => `Read work item ${work}` },
  async execute({ work: named }) {
    const { work, log } = await readWork(team, await resolveWorkId(team, named));
    return {
      work: `#${work.ref}`,
      state: work.state,
      title: work.title,
      ...(work.repo ? { repo: work.repo } : {}),
      goal: work.goal,
      ...(work.needs.length ? { dependsOn: work.needs.map((ref) => `#${ref}`) } : {}),
      ...(work.blockedReason
        ? { blocked: work.blockedReason, ...(work.blockedKind ? { blockedKind: work.blockedKind } : {}) }
        : {}),
      ...(work.result ? { result: work.result } : {}),
      ...(work.reason ? { reason: work.reason } : {}),
      decisions: work.decisions,
      next: work.next,
      jobs: work.jobs.map((ref) => `#${ref}`),
      prs: work.prs,
      createdAt: work.createdAt,
      log,
    };
  },
});
