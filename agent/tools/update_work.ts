import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  MAX_WORK_GOAL_CHARS,
  MAX_WORK_NEEDS,
  MAX_WORK_TITLE_CHARS,
  resolveWorkId,
  updateWork,
  type WorkAction,
  WorkError,
} from "../../lib/work.ts";
import { team } from "../lib/board.ts";

export default defineTool({
  description:
    "Update a durable work item: edit its goal, decisions, next step, linked PRs/jobs, or dependencies; append " +
    "a timeline note; or change its state (block, unblock, complete, cancel).",
  inputSchema: z.object({
    work: z.string().describe("The work item's reference, e.g. #a1b2c3d4."),
    title: z.string().min(1).max(MAX_WORK_TITLE_CHARS).optional(),
    goal: z.string().min(1).max(MAX_WORK_GOAL_CHARS).optional(),
    decisions: z.array(z.string().min(1)).optional().describe("Replaces the full decisions list."),
    add_decisions: z.array(z.string().min(1)).optional().describe("Appends decisions to the existing list."),
    next: z.string().nullable().optional().describe("Updates the next step, or null to clear it."),
    add_prs: z
      .array(z.string().min(1))
      .optional()
      .describe("Pull requests to link (URL or owner/repo#number)."),
    remove_prs: z.array(z.string().min(1)).optional().describe("Pull requests to unlink."),
    add_jobs: z.array(z.string().min(1)).optional().describe("Job references to link (e.g. #b799fe5c)."),
    depends_on: z
      .array(z.string())
      .max(MAX_WORK_NEEDS)
      .optional()
      .describe("Replaces the prerequisite work items this item waits on ([] clears all dependencies)."),
    note: z
      .string()
      .min(1)
      .optional()
      .describe("Appends a progress, decision, or handoff note to the timeline."),
    action: z
      .enum(["block", "unblock", "complete", "cancel"])
      .optional()
      .describe("Changes the work item's state."),
    reason: z
      .string()
      .min(1)
      .optional()
      .describe("Required for action=block (what blocks it) and action=cancel (why)."),
    block_kind: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional short blocker category for action=block, e.g. awaiting_review, needs_decision, external.",
      ),
    result: z
      .string()
      .min(1)
      .optional()
      .describe("Required for action=complete: concise summary of what shipped."),
  }),
  label: {
    start: ({ work, action }) => (action ? `${action} work item ${work}` : `Update work item ${work}`),
  },
  async execute(input) {
    const id = await resolveWorkId(team, input.work);
    let dependsOn: string[] | undefined;
    if (input.depends_on !== undefined) {
      dependsOn = [];
      for (const dep of input.depends_on) dependsOn.push(await resolveWorkId(team, dep));
    }
    let action: WorkAction | undefined;
    if (input.action === "block") {
      if (!input.reason) throw new WorkError("action=block requires reason");
      action = { kind: "block", reason: input.reason, blockKind: input.block_kind };
    } else if (input.action === "unblock") {
      action = { kind: "unblock" };
    } else if (input.action === "complete") {
      if (!input.result) throw new WorkError("action=complete requires result");
      action = { kind: "complete", result: input.result };
    } else if (input.action === "cancel") {
      if (!input.reason) throw new WorkError("action=cancel requires reason");
      action = { kind: "cancel", reason: input.reason };
    }
    const { work, dependents } = await updateWork(team, id, {
      title: input.title,
      goal: input.goal,
      decisions: input.decisions,
      addDecisions: input.add_decisions,
      next: input.next,
      addPrs: input.add_prs,
      removePrs: input.remove_prs,
      addJobs: input.add_jobs,
      dependsOn,
      note: input.note,
      action,
    });
    return {
      work: `#${work.ref}`,
      state: work.state,
      title: work.title,
      ...(work.needs.length ? { dependsOn: work.needs.map((ref) => `#${ref}`) } : {}),
      ...(work.blockedReason ? { blocked: work.blockedReason } : {}),
      ...(work.next ? { next: work.next } : {}),
      ...(work.jobs.length ? { jobs: work.jobs.map((ref) => `#${ref}`) } : {}),
      ...(work.prs.length ? { prs: work.prs } : {}),
      ...(work.result ? { result: work.result } : {}),
      ...(work.reason ? { reason: work.reason } : {}),
      ...(dependents?.length ? { dependentsWaiting: dependents.map((ref) => `#${ref}`) } : {}),
    };
  },
});
