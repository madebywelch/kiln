import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { postJob, resolveJobId } from "../../lib/board-jobs.ts";
import {
  agentGitHubToken,
  defaultMachine,
  defaultModels,
  defaultSelection,
  describeMachine,
  EFFORTS,
  enabledHarnesses,
  type Harness,
  harnessEfforts,
  MACHINE_SIZES,
} from "../../lib/config.ts";
import { configuredProjects, deployment } from "../../lib/deployment.ts";
import { drivePath } from "../../lib/drive.ts";
import { openPullBranch, PullRequestError, pullRequestRepo, siblingPulls } from "../../lib/github-pulls.ts";
import { collectJobFiles } from "../../lib/job-files.ts";
import {
  askerOfSession,
  describeSelection,
  KINDS,
  MAX_BRIEF_CHARS,
  MAX_JOB_FILE_BYTES,
  MAX_JOB_FILES,
  MAX_JOB_NEEDS,
  MAX_TITLE_CHARS,
  resolveMachine,
  resolveSelection,
} from "../../lib/jobs.ts";
import { JOB_SECRETS, secretNames } from "../../lib/secrets.ts";
import { readWork, recordWorkJobStarted, resolveWorkId, WorkError } from "../../lib/work.ts";
import { team } from "../lib/board.ts";
import { drive } from "../lib/drive.ts";
import { launchNow, ring0Client } from "../lib/machines.ts";
import { reportsTo, reportThread, slackHere } from "../lib/slack.ts";

/**
 * Built per model call from kiln.config.yaml (KILN_CONFIG), so the public code names no repos.
 * With none configured, the tool isn't offered.
 */
export default defineDynamic(() => {
  const repos = configuredProjects();
  if (!repos) return null;
  const repoKeys = Object.keys(repos) as [string, ...string[]];
  const repoLines = Object.entries(repos).map(([key, repo]) => {
    const together =
      repo.repos.length > 1
        ? ` Project: ${repo.repos.map((member) => `${member.key} (${member.description})`).join(", ")}, cloned side by side.`
        : "";
    const own = Object.entries(repo.defaults ?? {})
      .map(
        ([kind, d]) =>
          `${kind}: ${describeSelection({ ...defaultSelection[kind as keyof typeof defaultSelection], ...d })}`,
      )
      .join(", ");
    const machine = repo.machine ? ` (machine: ${repo.machine})` : "";
    return `- ${key}: ${repo.description}${together}${own ? ` (defaults: ${own})` : ""}${machine}`;
  });
  const dep = deployment();
  const customModels = typeof dep === "string" ? undefined : dep.models;
  const HARNESS_LINES: Readonly<Record<Harness, string>> = {
    claude: "claude (Claude Code: opus, sonnet, haiku, claude-fable-5-2)",
    pi: `pi (Pi: OpenAI models such as ${defaultModels.pi} and OpenAI-compatible models served on INFERENCE_BASE_URL such as deepseek/deepseek-v4.1-flash-1214; ${harnessEfforts.pi?.change} effort for change jobs and ${harnessEfforts.pi?.investigate} for investigations unless the user says otherwise; the harness for Codex, GPT, or DeepSeek requests)`,
    opencode: "opencode (any AI Gateway model ID, billed per token)",
  };
  const harnessLines = enabledHarnesses.map((harness) => HARNESS_LINES[harness]);

  return defineTool({
    description: [
      "Hand work on a repo to the worker pool, each job in a fresh clone. A change job commits to its own",
      "branch and opens a draft pull request, or, given `pull_request`, adds its commits to that open pull",
      "request so the same one stays open (fixing its CI, a conflict, or a follow-up), keeping its review, labels,",
      "and draft or ready state: use that rather than a new job whose pull request replaces it. Given `stack_on`, it",
      "starts from that open pull request's branch instead of main and its own pull request targets it, showing only",
      "its own commits: for work that needs another pull request's changes before it merges. When that one merges,",
      "kiln moves the stacked pull request onto the base branch by itself. An investigate job only reports. The result comes back to this",
      "thread when the job settles. A project is several repos cloned side by side: a job on it can change any",
      "of them, and each one it changes gets its own draft pull request. Pick the project even when the work",
      "touches only one of its repos.",
      "",
      "Use `start_job` for single-PR changes, bug fixes, tightly coupled work, or 1-2 jobs. When an objective",
      "splits into 3+ independent, disjoint units with a shared goal (such as migrating 6 routes or auditing",
      "multiple modules in parallel), prefer `propose_swarm` so the user gets a pilot + interactive approval card.",
      "",
      "Repos and projects:",
      ...repoLines,
      "",
      `Workers run ${harnessLines.join("; ")}, on the deployment's inference endpoint.`,
      "opencode (AI Gateway models billed per token, such as openai/gpt-6-luna-fast) is off. If someone asks for",
      "opencode or a model on a disabled harness, say so and offer a Claude, GPT, or DeepSeek model on claude/pi instead;",
      "don't start the job on something else.",
      "",
      `Unless the user names them: change jobs run on ${describeSelection(defaultSelection.change)} (the implementer), investigate jobs on ${describeSelection(defaultSelection.investigate)} (the researcher, fast).`,
      'Pass harness, model, or effort only when the user asked for them ("opus at max effort", "sonnet, low effort", "deepseek/deepseek-v4.1-flash-1214").',
      `Each job gets its own machine: ${describeMachine(defaultMachine)} unless its repo or project above names another.`,
    ].join("\n"),
    inputSchema: z.object({
      repo: z.enum(repoKeys),
      kind: z
        .enum(KINDS)
        .describe("change: commit and open a draft PR. investigate: report findings, change nothing."),
      title: z.string().min(1).max(MAX_TITLE_CHARS).describe("Short imperative title; also the PR title."),
      brief: z
        .string()
        .min(1)
        .max(MAX_BRIEF_CHARS)
        .describe(
          "Everything the worker needs, because it sees nothing else: the goal, the context and decisions from this " +
            "conversation, constraints, and how to tell it is done.",
        ),
      harness: z.enum(enabledHarnesses as [Harness, ...Harness[]]).optional(),
      model: z
        .string()
        .optional()
        .describe("The harness CLI's model name or alias, e.g. opus, sonnet, gpt-6.2-sol."),
      effort: z.enum(EFFORTS).optional(),
      machine: z
        .enum(MACHINE_SIZES)
        .optional()
        .describe(
          `The size of the job's machine: ${MACHINE_SIZES.map(describeMachine).join(" or ")}. Leave it out unless ` +
            "the person names a size or asks for more or less memory or CPU, or an earlier job on this work failed " +
            "saying its machine ran out of memory. A job keeps the machine it starts on: to give its work a bigger " +
            "one, start a new job.",
        ),
      files: z
        .array(z.string())
        .max(MAX_JOB_FILES)
        .optional()
        .describe(
          `Files the worker needs, up to ${MAX_JOB_FILES}, ${MAX_JOB_FILE_BYTES / 1024 / 1024} MB each: drive paths (such as ` +
            "assets/favicon.ico), or sandbox paths such as a Slack attachment under /workspace/.eve/attachments/. " +
            "The worker finds them by file name in .kiln/inputs/. Say in the brief what to do with each, such as " +
            '"put favicon.ico at public/favicon.ico". Files go into the repo only if the brief says where.',
        ),
      channel_id: z
        .string()
        .optional()
        .describe(
          "Where the job's updates go, when not this thread: a Slack channel ID, such as a project's channel. " +
            "Without thread_ts, a short opener is posted there and its thread holds the updates.",
        ),
      secrets: z
        .enum(JOB_SECRETS)
        .default("none")
        .describe(
          "Which of the project's secret groups the job's machine gets as environment variables, and so which MCP " +
            "servers it can sign in to (list_secrets shows both). none, the default, for most jobs. staging for jobs " +
            "that need test or staging services. production-read for a job that must read production, never one " +
            "that runs code nobody vetted, such as third-party mods or new packages. production-write only when the " +
            "person asked for this job to change production. Name the secrets it should use in the brief.",
        ),
      priority: z
        .boolean()
        .optional()
        .describe(
          "Start before older queued jobs, for a job that can't wait its turn, such as one with a deadline. It " +
            "takes the next free slot; it doesn't stop running jobs.",
        ),
      thread_ts: z
        .string()
        .optional()
        .describe("A thread for the job's updates: its root message's ts, in channel_id or this channel."),
      pull_request: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Change jobs only: the number of an open pull request on one of this repo's or project's repos to add to. " +
            "The job checks out its branch, builds on it, and pushes there; it never force-pushes it. In a project, " +
            "every repo whose branch has the same name is checked out on it too, so the pull requests one project job " +
            "opened together are continued together: `alsoContinues` names the others, and the job can change and " +
            "prove them all at once.",
        ),
      stack_on: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Change jobs only: the number of an open pull request, on one of this repo's or project's repos, whose " +
            "changes this work needs before it merges. The job's branch starts from that pull request's branch, and " +
            "its own pull request targets it. Not with pull_request. If that pull request merged already, start " +
            "from main instead: leave this out.",
        ),
      pull_request_repo: z
        .string()
        .optional()
        .describe(
          "For a project: which of its repos (by key) the pull request (pull_request or stack_on) is on. Not " +
            "needed for a single repo.",
        ),
      continue_siblings: z
        .boolean()
        .optional()
        .describe(
          "For a project with pull_request: also check out sibling repos that share the branch name. Default " +
            "true; pass false to continue only pull_request_repo and start the other repos from their base branch.",
        ),
      depends_on: z
        .array(z.string())
        .max(MAX_JOB_NEEDS)
        .optional()
        .describe(
          'References of earlier jobs that must complete before this one starts, e.g. ["#b799fe5c"]. ' +
            "This job waits until every one completes, then starts on its own with their outcomes in its prompt. " +
            "Use this to chain steps (such as an investigation followed by a change job) without waiting in Slack.",
        ),
      work: z
        .string()
        .optional()
        .describe(
          "Reference of a durable work item (from start_work / list_work, e.g. #a1b2c3d4) that this job advances. " +
            "Links the job and its pull requests to that work item and gives the worker its goal, decisions, and recent timeline.",
        ),
    }),
    label: { start: ({ repo, title }) => `Start job on ${repo}: ${title}` },
    async execute(input, ctx) {
      const selection = resolveSelection(
        input.repo,
        input.kind,
        input,
        repos,
        enabledHarnesses,
        customModels,
      );
      if (input.secrets !== "none") {
        const ring0 = ring0Client();
        if (typeof ring0 !== "string") {
          const names = await secretNames(ring0, input.repo, input.secrets);
          if (names.length === 0) {
            throw new Error(
              `${input.repo}'s ${input.secrets} secret group has no secrets saved in ring0; save what the job needs with request_secret first (list_secrets shows what is set), or start with secrets: "none"`,
            );
          }
        }
      }
      if (input.pull_request && input.stack_on)
        throw new PullRequestError(
          "pass pull_request to add to a pull request, or stack_on to start from one, not both",
        );
      const pull = async (number: number | undefined, use: "continue" | "stack") =>
        number
          ? await openPullBranch(
              agentGitHubToken(process.env),
              pullRequestRepo(repos[input.repo]?.repos ?? [], input.kind, input.pull_request_repo),
              number,
              use,
            )
          : undefined;
      const continues = await pull(input.pull_request, "continue");
      const alsoContinues =
        continues && input.continue_siblings !== false
          ? await siblingPulls(agentGitHubToken(process.env), repos[input.repo]?.repos ?? [], continues)
          : [];
      const stackedOn = await pull(input.stack_on, "stack");
      const needs: string[] = [];
      for (const dep of input.depends_on ?? []) needs.push(await resolveJobId(team, dep));
      let workId: string | undefined;
      if (input.work) {
        workId = await resolveWorkId(team, input.work);
        const { work } = await readWork(team, workId);
        if (work.state === "canceled")
          throw new WorkError(
            `work item #${work.ref} is canceled; pick an active work item or start a new one`,
          );
      }
      const here = slackHere(ctx);
      const asker = askerOfSession(ctx.session.auth);
      const files = await collectJobFiles(input.files ?? [], {
        sandbox: async (path) => (await ctx.getSandbox()).readBinaryFile({ path }),
        drive: async (path) => (await (await drive()).read(drivePath(path)))?.bytes ?? null,
      });
      const thread = await reportThread(
        { channelId: input.channel_id, threadTs: input.thread_ts },
        here,
        `Job on ${input.repo}: ${input.title}. Its updates follow in this thread.`,
      );
      const job = await postJob(
        team,
        {
          ...selection,
          repo: input.repo,
          kind: input.kind,
          title: input.title,
          brief: input.brief,
          origin: thread ? { ...thread, ...(asker ? { asker } : {}) } : undefined,
          priority: input.priority,
          secrets: input.secrets,
          machine: resolveMachine(input.repo, input.machine, repos),
          ...(continues
            ? {
                continues,
                alsoContinues,
                ...(input.continue_siblings === false ? { continueSiblings: false } : {}),
              }
            : {}),
          ...(stackedOn ? { stackedOn } : {}),
          ...(workId ? { work: workId } : {}),
        },
        files,
        ...(needs.length ? [{ needs }] : []),
      );
      if (workId) await recordWorkJobStarted(team, workId, job).catch(() => {});
      if (job.state === "ready") await launchNow();
      return {
        job: `#${job.ref}`,
        state: job.state,
        runsOn: job.runsOn,
        machine: job.machine,
        secrets: job.secrets,
        reportsTo: reportsTo(job.origin, here),
        ...(job.needs.length ? { dependsOn: job.needs.map((ref) => `#${ref}`) } : {}),
        ...(job.work ? { work: `#${job.work}` } : {}),
        ...(continues ? { continues: `#${continues.number} (${continues.branch})` } : {}),
        ...(alsoContinues.length
          ? { alsoContinues: alsoContinues.map((sibling) => `${sibling.repo}#${sibling.number}`) }
          : {}),
        ...(stackedOn ? { stackedOn: `#${stackedOn.number} (${stackedOn.branch})` } : {}),
        ...(files.length ? { files: files.map((file) => file.name) } : {}),
      };
    },
  });
});
