import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  createWork,
  MAX_WORK_GOAL_CHARS,
  MAX_WORK_NEEDS,
  MAX_WORK_TITLE_CHARS,
  resolveWorkId,
} from "../../lib/work.ts";
import { team } from "../lib/board.ts";
import { slackHere } from "../lib/slack.ts";

export default defineTool({
  description:
    "Create a durable work item (an effort or initiative) on the board's `work` channel for multi-step or " +
    "multi-PR work that outlives a single job or Slack thread. Holds the goal, key decisions, next step, " +
    "blockers, dependencies on other work items, and linked jobs and pull requests. Pass its reference to " +
    "start_job's `work` parameter so every job in the effort shares its context and records its outcome here.",
  inputSchema: z.object({
    title: z.string().min(1).max(MAX_WORK_TITLE_CHARS).describe("Short, clear title for the effort."),
    goal: z
      .string()
      .min(1)
      .max(MAX_WORK_GOAL_CHARS)
      .describe("What we are trying to ship, acceptance criteria, and essential context."),
    repo: z
      .string()
      .optional()
      .describe(
        "Repo or project key (from start_job) when the effort belongs to one; omit for cross-project work.",
      ),
    depends_on: z
      .array(z.string())
      .max(MAX_WORK_NEEDS)
      .optional()
      .describe(
        'References of other work items that must complete before this one is ready, e.g. ["#a1b2c3d4"].',
      ),
    decisions: z.array(z.string().min(1)).optional().describe("Standing architectural or product decisions."),
    next: z.string().optional().describe("Short note on the immediate next step or handoff state."),
    prs: z
      .array(z.string().min(1))
      .optional()
      .describe("Existing pull requests to link (URL or owner/repo#number)."),
  }),
  label: { start: ({ title }) => `Start work item: ${title}` },
  async execute(input, ctx) {
    const needs: string[] = [];
    for (const dep of input.depends_on ?? []) needs.push(await resolveWorkId(team, dep));
    const here = slackHere(ctx);
    const work = await createWork(
      team,
      {
        title: input.title,
        goal: input.goal,
        ...(input.repo ? { repo: input.repo } : {}),
        ...(input.decisions ? { decisions: input.decisions } : {}),
        ...(input.next ? { next: input.next } : {}),
        ...(input.prs ? { prs: input.prs } : {}),
        ...(here ? { slack: here } : {}),
      },
      ...(needs.length ? [{ needs }] : []),
    );
    return {
      work: `#${work.ref}`,
      state: work.state,
      title: work.title,
      ...(work.repo ? { repo: work.repo } : {}),
      ...(work.needs.length ? { dependsOn: work.needs.map((ref) => `#${ref}`) } : {}),
      ...(work.next ? { next: work.next } : {}),
    };
  },
});
