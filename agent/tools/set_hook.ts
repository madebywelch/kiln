import { defineTool } from "eve/tools";
import { z } from "zod";
import { agentGitHubToken } from "../../lib/config.ts";
import { configuredProjects } from "../../lib/deployment.ts";
import { copyIssue, type GitHubCopy, githubName, updateGitHubCopies } from "../../lib/github-secrets.ts";
import {
  DEFAULT_PER_DAY,
  HOOK_NAME,
  listHooks,
  MAX_INSTRUCTIONS_CHARS,
  MAX_PER_DAY,
  saveHook,
} from "../../lib/hooks.ts";
import { askerOfSession } from "../../lib/jobs.ts";
import { expiryIssue, updateSecretLabel } from "../../lib/secret-labels.ts";
import { environmentName, SECRET_GROUPS, secretNameIssue, setSecret } from "../../lib/secrets.ts";
import { hookStore, secretLabelStore } from "../lib/drive.ts";
import { hookUrl } from "../lib/hook-url.ts";
import { log, ring0Client } from "../lib/machines.ts";
import { secretEditors } from "../lib/secret-prompt.ts";
import { slackApi, slackHere } from "../lib/slack.ts";

const MAX_GITHUB_TARGETS = 5;

export default defineTool({
  description:
    "Set up an inbound webhook so a service outside Slack (alerts, CI, a cron elsewhere) can reach you: what it " +
    "posts comes to you in this conversation within a minute, as the person who asked, with the instructions " +
    "you give here. Deliveries in the same minute arrive together. The URL is safe to share; the token is shown " +
    "once, only to that person, by kiln, never to you. Pass save_secret to also write a new token straight into " +
    "a repo's secret group (for a worker configuring the sender) without manual copy-paste. Setting an existing " +
    "name changes that hook, and moves it here.",
  inputSchema: z.object({
    name: z.string().regex(HOOK_NAME).describe("lowercase-with-dashes, e.g. grafana-alerts."),
    instructions: z
      .string()
      .min(1)
      .max(MAX_INSTRUCTIONS_CHARS)
      .describe("What to do with what arrives: what to check, when to start a job, when to say nothing."),
    post: z
      .enum(["thread", "channel"])
      .default("thread")
      .describe("thread: every delivery in this thread. channel: a new message in this channel each time."),
    perDay: z
      .number()
      .int()
      .min(1)
      .max(MAX_PER_DAY)
      .optional()
      .describe(
        `The most turns it starts in a day, default ${DEFAULT_PER_DAY}. Past it, deliveries are only logged.`,
      ),
    newToken: z
      .boolean()
      .optional()
      .describe("Give an existing hook a new token; the old one stops working."),
    save_secret: z
      .object({
        repo: z.string().min(1).describe("The configured repo or project key to save the token into."),
        group: z
          .enum(SECRET_GROUPS)
          .describe("Secret group by reach: staging, production-read, or production-write."),
        name: z
          .string()
          .describe(
            "Environment variable name matching the group's prefix, e.g. PROD_WRITE_GRAFANA_HOOK_TOKEN.",
          ),
        description: z
          .string()
          .min(1)
          .max(300)
          .describe("What this webhook token is for, kept with the secret and shown to jobs."),
        expires: z.string().optional().describe("Optional expiry date, YYYY-MM-DD."),
        github: z
          .array(
            z.object({
              repo: z.string().describe("GitHub repo (owner/name) in the project to also copy into."),
              environment: z.string().min(1).max(255).optional(),
              as: z.string().optional(),
            }),
          )
          .max(MAX_GITHUB_TARGETS)
          .optional()
          .describe("Optional GitHub Actions secrets to also fill with the new token."),
      })
      .optional()
      .describe(
        "Store the newly generated token directly into a repo secret group (never shown to you). Requires a " +
          "new hook or newToken: true.",
      ),
  }),
  label: { start: ({ name }) => `Set up webhook ${name}` },
  async execute({ name, instructions, post, perDay, newToken, save_secret }, ctx) {
    const here = slackHere(ctx);
    if (!here)
      throw new Error("not in Slack: a webhook posts to a Slack conversation, so set it up from one");
    const asker = askerOfSession(ctx.session.auth);
    if (!asker?.userId)
      throw new Error("a webhook runs as the person who sets it up: set it up from a turn a person started");

    const store = hookStore();
    let copies: GitHubCopy[] = [];
    let ring0: ReturnType<typeof ring0Client> | undefined;
    const projects = save_secret ? configuredProjects() : undefined;
    const githubRepos = (key: string) => projects?.[key]?.repos.map((repo) => repo.github) ?? [];

    if (save_secret) {
      if (!secretEditors(process.env.KILN_SECRET_ADMINS)(asker.userId)) {
        throw new Error(
          `Only the people in KILN_SECRET_ADMINS can save repo secrets (your Slack user ID is ${asker.userId}).`,
        );
      }
      if (!projects?.[save_secret.repo]) {
        const known = Object.keys(projects ?? {});
        throw new Error(
          `unknown repo or project "${save_secret.repo}"${known.length ? `; known: ${known.join(", ")}` : ""}`,
        );
      }
      const issue =
        secretNameIssue(save_secret.name, save_secret.group) ??
        (save_secret.expires ? expiryIssue(save_secret.expires) : null);
      if (issue) throw new Error(issue);
      copies = (save_secret.github ?? []).map((target) => ({
        repo: target.repo,
        ...(target.environment ? { environment: target.environment } : {}),
        name: target.as ?? githubName(save_secret.name, save_secret.group),
      }));
      for (const copy of copies) {
        const refused = copyIssue(
          { token: agentGitHubToken(), githubRepos },
          { repo: save_secret.repo, group: save_secret.group },
          copy,
        );
        if (refused) throw new Error(refused);
      }
      ring0 = ring0Client();
      if (typeof ring0 === "string") throw new Error(ring0);
      const existing = (await listHooks(store)).find((candidate) => candidate.name === name);
      if (existing && !newToken) {
        throw new Error(
          `webhook "${name}" already exists and kiln does not store its token; pass newToken: true to rotate it and save the new token to ${save_secret.repo}'s ${save_secret.group} secrets`,
        );
      }
    }

    const { hook, token } = await saveHook(store, {
      name,
      instructions,
      channelId: here.channelId,
      threadTs: post === "thread" ? here.threadTs : undefined,
      teamId: here.teamId,
      perDay,
      runsAs: asker,
      newToken,
    });

    let githubNote: string | undefined;
    if (token && save_secret && ring0 && typeof ring0 !== "string") {
      await setSecret(ring0, save_secret.repo, save_secret.group, save_secret.name, token);
      await updateSecretLabel(
        secretLabelStore(),
        environmentName(save_secret.repo, save_secret.group),
        save_secret.name,
        (previous) => ({
          description: save_secret.description,
          savedBy: asker.userId ?? asker.principalId,
          savedAt: new Date().toISOString(),
          ...(save_secret.expires ? { expires: save_secret.expires } : {}),
          ...(previous?.github?.length ? { github: previous.github } : {}),
        }),
      );
      log("secrets.set", {
        repo: save_secret.repo,
        group: save_secret.group,
        name: save_secret.name,
        user: asker.userId,
        source: "webhook",
        hook: hook.name,
      });
      try {
        githubNote = await updateGitHubCopies(
          { labels: secretLabelStore(), token: agentGitHubToken(), githubRepos },
          { repo: save_secret.repo, group: save_secret.group, name: save_secret.name },
          token,
          copies.length > 0 ? copies : undefined,
        );
      } catch (error) {
        log("secrets.github_update_failed", {
          repo: save_secret.repo,
          name: save_secret.name,
          error: String(error),
        });
        githubNote = "Its GitHub copies weren't updated; check them separately.";
      }
    }

    const url = hookUrl(hook.id);
    if (token) {
      const savedNote = save_secret
        ? ` Also saved as \`${save_secret.name}\` in *${save_secret.repo}*'s *${save_secret.group}* secrets.${githubNote ? ` ${githubNote}` : ""}`
        : "";
      await slackApi(
        "chat.postEphemeral",
        {
          channel: here.channelId,
          user: asker.userId,
          ...(here.threadTs ? { thread_ts: here.threadTs } : {}),
          text: `Webhook "${hook.name}": POST to ${url} with the header \`Authorization: Bearer ${token}\` (or Basic auth with it as the password). Only you see this, once; ask for a new token if it's lost.${savedNote}`,
        },
        here.teamId,
      );
    }
    return {
      hook: hook.name,
      url,
      token: token ? `shown once, only to <@${asker.userId}>` : "unchanged",
      ...(token && save_secret
        ? {
            savedSecret: {
              repo: save_secret.repo,
              group: save_secret.group,
              name: save_secret.name,
              ...(githubNote ? { github: githubNote } : {}),
            },
          }
        : {}),
      posts: hook.threadTs ? "in this thread" : "as a new message in this channel",
      perDay: hook.perDay,
    };
  },
});
