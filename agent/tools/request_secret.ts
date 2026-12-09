import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { resolveJobId, viewJob } from "../../lib/board-jobs.ts";
import { agentGitHubToken } from "../../lib/config.ts";
import { configuredProjects } from "../../lib/deployment.ts";
import { copyIssue, describeCopy, type GitHubCopy, githubName } from "../../lib/github-secrets.ts";
import { expiryIssue } from "../../lib/secret-labels.ts";
import { GROUP_MEANING, SECRET_GROUPS, secretNameIssue } from "../../lib/secrets.ts";
import { team } from "../lib/board.ts";
import { requestBlocks } from "../lib/secret-prompt.ts";
import { slackApi, slackHere, slackTarget } from "../lib/slack.ts";

/** GitHub targets one save fills: Slack's limit on the button's value (MAX_BUTTON_VALUE) may stop it sooner. */
const MAX_GITHUB_TARGETS = 5;

export function buildRequestSecret() {
  const projects = configuredProjects();
  if (!projects) return null;
  const repoKeys = Object.keys(projects) as [string, ...string[]];
  const githubRepos = (key: string) => projects[key]?.repos.map((repo) => repo.github) ?? [];

  return defineTool({
    description: [
      "Ask for a secret a repo's or project's jobs need, such as an API key for an MCP server or a database URL.",
      "Posts a button in this thread by default (or to channel_id / thread_ts, e.g. from a scheduled turn); whoever clicks it types the value into a private Slack form that saves it to",
      "the group's secrets. You never see the value. Never ask anyone to paste a secret in a message.",
      "Each secret belongs to one group, by how far it reaches, and only jobs started with that group get it:",
      ...SECRET_GROUPS.map((group) => `- ${group}: ${GROUP_MEANING[group]}.`),
      "Its name says what it is, behind its group's prefix: staging names are plain (DATABASE_URL), production-read",
      "names start PROD_READ_ (PROD_READ_DATABASE_URL), production-write names PROD_WRITE_. No other environment",
      "words: not STAGING_DATABASE_URL or DATABASE_URL_PROD. Only the person who made a credential knows how far it",
      "reaches: when it isn't clear, ask them which group before asking for it.",
      "Use it when a job is paused for a secret (pass its job, and saving the last one it needs starts it again on a",
      "new machine that has it), or when someone wants one set. Then say what it's for and stop; the thread hears",
      "when it's saved.",
      "For a secret GitHub Actions needs too, such as a key a deploy workflow reads, pass github: the same save seals",
      "it into each target, and saving it again later updates them. That save is the only moment a copy can be made:",
      "a saved secret can't be read back, so to copy one already saved, ask for it again with github. In GitHub it",
      "takes its name without the group's prefix (PROD_WRITE_FLY_API_TOKEN becomes FLY_API_TOKEN), since the GitHub",
      "environment says how far it reaches; pass `as` for another name. Production secrets go only into a GitHub",
      "environment: set it up first with gh in your sandbox, with protection rules (deployment branches, required",
      "reviewers): gh api -X PUT repos/OWNER/REPO/environments/NAME. Do the rest of GitHub with gh too: workflows,",
      "listing and deleting GitHub secrets. Never gh secret set: a value would have to pass through you.",
    ].join("\n"),
    inputSchema: z.object({
      repo: z.enum(repoKeys),
      group: z.enum(SECRET_GROUPS),
      name: z.string().describe("The environment variable, in capitals: LINEAR_API_KEY."),
      description: z
        .string()
        .min(1)
        .max(300)
        .describe(
          'What it is and what it reaches, kept with the secret and shown to jobs: "Stripe live key, read only".',
        ),
      expires: z
        .string()
        .optional()
        .describe(
          "The day it stops working, YYYY-MM-DD, when it has one, such as a token issued for a week.",
        ),
      job: z
        .string()
        .optional()
        .describe(
          "The job paused for this secret, e.g. #b799fe5c. Saving the last one it needs starts it again.",
        ),
      github: z
        .array(
          z.object({
            repo: z
              .string()
              .describe("The GitHub repo to copy into, owner/name: one of the project's repos."),
            environment: z
              .string()
              .min(1)
              .max(255)
              .optional()
              .describe(
                "A GitHub environment, such as production. Without one, repository secrets: staging only.",
              ),
            as: z
              .string()
              .optional()
              .describe("Its name in GitHub, when not its name here without the group's prefix."),
          }),
        )
        .max(MAX_GITHUB_TARGETS)
        .optional()
        .describe("GitHub Actions secrets the same save also fills, for workflows that need this secret."),
      channel_id: z
        .string()
        .optional()
        .describe("Defaults to the current conversation's channel. Pass to post into another channel."),
      thread_ts: z
        .string()
        .optional()
        .describe("Defaults to the current thread. Pass another thread's ts, or empty string for top-level."),
    }),
    label: { start: ({ repo, group, name }) => `Ask for ${name} in ${repo}'s ${group} secrets` },
    async execute({ repo, group, name, description, expires, job, github = [], channel_id, thread_ts }, ctx) {
      const issue = secretNameIssue(name, group) ?? (expires ? expiryIssue(expires) : null);
      if (issue) throw new Error(issue);
      const copies: GitHubCopy[] = github.map((target) => ({
        repo: target.repo,
        ...(target.environment ? { environment: target.environment } : {}),
        name: target.as ?? githubName(name, group),
      }));
      for (const copy of copies) {
        const refused = copyIssue({ token: agentGitHubToken(), githubRepos }, { repo, group }, copy);
        if (refused) throw new Error(refused);
      }
      const here = slackHere(ctx);
      const { channel, thread } = slackTarget({ channel_id, thread_ts }, here);
      const jobId = job ? await resolveJobId(team, job) : undefined;
      if (jobId) {
        const paused = viewJob((await team.thread(jobId, { limit: 1 })).message);
        if (paused.secrets !== group)
          throw new Error(
            paused.secrets === "none"
              ? `#${paused.ref} runs with no secrets, so saving one can't resume it: ask for it without job, then start the job again with secrets ${group}`
              : `#${paused.ref} runs with its ${paused.secrets} secrets; ask for it in that group, or without job`,
          );
      }
      const posted = await slackApi(
        "chat.postMessage",
        {
          channel,
          ...(thread ? { thread_ts: thread } : {}),
          text: `${repo} needs ${name}`,
          blocks: requestBlocks({
            repo,
            group,
            name,
            description,
            ...(expires ? { expires } : {}),
            ...(jobId ? { job: jobId } : {}),
            ...(copies.length > 0 ? { github: copies } : {}),
          }),
        },
        here?.teamId,
      );
      return {
        asked: name,
        repo,
        group,
        channel,
        ...(thread ? { thread_ts: thread } : {}),
        ...(typeof posted.ts === "string" ? { ts: posted.ts } : {}),
        ...(job ? { restarts: job } : {}),
        ...(copies.length > 0 ? { alsoCopiesTo: copies.map(describeCopy) } : {}),
      };
    },
  });
}

export default defineDynamic(buildRequestSecret);
