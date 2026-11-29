import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { agentGitHubToken } from "../../lib/config.ts";
import { configuredProjects } from "../../lib/deployment.ts";
import { copyIssue, githubName } from "../../lib/github-secrets.ts";
import { SECRET_GROUPS, secretNames } from "../../lib/secrets.ts";
import { boatClient } from "../lib/machines.ts";
import { copyBlocks, type GitHubCopyRequest } from "../lib/secret-prompt.ts";
import { slackApi, slackHere } from "../lib/slack.ts";

const MAX_SECRETS = 10;
/** Copies behind one button; Slack's limit on the button's value (MAX_BUTTON_VALUE) may stop it sooner. */
const MAX_COPIES = 10;

export default defineDynamic(() => {
  const projects = configuredProjects();
  if (!projects) return null;
  const repoKeys = Object.keys(projects) as [string, ...string[]];
  const githubRepos = (key: string) => projects[key]?.repos.map((repo) => repo.github) ?? [];

  return defineTool({
    description: [
      "Offer to copy secrets from repos' or projects' groups into GitHub Actions secrets, such as the keys deploy",
      "workflows need. Put every copy the work needs in one call, across GitHub repos, environments, and groups: it",
      "posts one message listing them with one Copy button. The values go from boat to GitHub, sealed with each",
      "repo's key, only when a person clicks it and confirms, and you never see them. The message then shows what was",
      "copied, and the button is gone. Saving one of these secrets again in kiln updates its GitHub copies.",
      "In GitHub a secret takes its kiln name without the group's prefix (PROD_WRITE_FLY_API_TOKEN becomes",
      "FLY_API_TOKEN), since the GitHub environment says how far it reaches; pass `as` for another name.",
      "Production secrets go only into a GitHub environment. Set it up first with gh in your sandbox, with",
      "protection rules (deployment branches, required reviewers): gh api -X PUT repos/OWNER/REPO/environments/NAME.",
      "Do the rest of GitHub with gh too: workflows, listing and deleting GitHub secrets. Never gh secret set: a",
      "value would have to pass through you.",
    ].join("\n"),
    inputSchema: z.object({
      copies: z
        .array(
          z.object({
            repo: z.enum(repoKeys),
            group: z.enum(SECRET_GROUPS),
            github_repo: z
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
            secrets: z
              .array(
                z.object({
                  name: z.string().describe("The secret's kiln name, as list_secrets shows it."),
                  as: z
                    .string()
                    .optional()
                    .describe("Its name in GitHub, when not the kiln name without the prefix."),
                }),
              )
              .min(1)
              .max(MAX_SECRETS),
            for: z
              .string()
              .max(160)
              .optional()
              .describe("A few words on what this copy is for, shown beside it."),
          }),
        )
        .min(1)
        .max(MAX_COPIES)
        .describe(
          "Every copy the work needs, across repos and environments: one message, one button, one confirm.",
        ),
      why: z.string().max(300).describe("One sentence on what they're for, shown above the button."),
    }),
    label: {
      start: ({ copies }) =>
        `Offer to copy secrets to ${[...new Set(copies.map((copy) => copy.github_repo))].join(", ")}`,
    },
    async execute(input, ctx) {
      const here = slackHere(ctx);
      if (!here) throw new Error("not in Slack: secrets can only be copied from a Slack conversation");
      const requests: GitHubCopyRequest[] = input.copies.map((copy) => ({
        repo: copy.repo,
        group: copy.group,
        github: copy.github_repo,
        ...(copy.environment ? { environment: copy.environment } : {}),
        secrets: copy.secrets.map(({ name, as }) => ({ name, as: as ?? githubName(name, copy.group) })),
        ...(copy.for ? { for: copy.for } : {}),
      }));
      const boat = boatClient();
      if (typeof boat === "string") throw new Error(boat);
      const have = new Map<string, Promise<string[]>>();
      for (const request of requests) {
        const issue = copyIssue({ token: agentGitHubToken(), githubRepos }, request);
        if (issue) throw new Error(issue);
        const key = `${request.repo}/${request.group}`;
        if (!have.has(key)) have.set(key, secretNames(boat, request.repo, request.group));
        const names = (await have.get(key)) ?? [];
        const missing = request.secrets.map((s) => s.name).filter((name) => !names.includes(name));
        if (missing.length)
          throw new Error(
            `${missing.join(", ")} ${missing.length === 1 ? "isn't" : "aren't"} in ${request.repo}'s ${request.group} secrets (it has ${names.join(", ") || "none"})`,
          );
      }
      await slackApi(
        "chat.postMessage",
        {
          channel: here.channelId,
          ...(here.threadTs ? { thread_ts: here.threadTs } : {}),
          text: "Copy secrets to GitHub?",
          blocks: copyBlocks(requests, input.why),
        },
        here.teamId,
      );
      return {
        offered: requests.map((request) => ({
          secrets: request.secrets.map(({ name, as }) => (name === as ? name : `${name} as ${as}`)),
          to: `${request.github}${request.environment ? ` environment ${request.environment}` : ""}`,
        })),
      };
    },
  });
});
