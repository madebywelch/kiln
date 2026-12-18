/**
 * Slack's interactivity webhook. Set the Slack app's Interactivity Request URL
 * to https://<your agent>/slack/interactivity. kiln's secret button and modal
 * (agent/lib/secret-prompt.ts) and its job cards' buttons and answer form
 * (agent/lib/job-card-actions.ts) are handled here; every other payload goes
 * on, unchanged and still signed, to eve's Slack route.
 */

import { defineChannel, POST } from "eve/channels";
import { resumeAfterSecrets } from "../../lib/board-jobs.ts";
import { agentGitHubToken } from "../../lib/config.ts";
import { configuredProjects, deployment } from "../../lib/deployment.ts";
import { writeFile } from "../../lib/drive.ts";
import { describeCopy, updateGitHubCopies } from "../../lib/github-secrets.ts";
import { inferenceFrom, probeModel } from "../../lib/inference.ts";
import { readSecretLabels, updateSecretLabel } from "../../lib/secret-labels.ts";
import { deleteSecret, environmentName, secretNames, setSecret } from "../../lib/secrets.ts";
import { team } from "../lib/board.ts";
import { drive, secretLabelStore } from "../lib/drive.ts";
import { handleJobAction } from "../lib/job-card-actions.ts";
import { refreshCard } from "../lib/job-cards.ts";
import { launchNow, log, ring0Client } from "../lib/machines.ts";
import { handleInteractivity, secretEditors } from "../lib/secret-prompt.ts";
import { slackApi } from "../lib/slack.ts";
import { handleSwarmAction } from "../lib/swarm-actions.ts";
import { refreshSwarmCard } from "../lib/swarm-cards.ts";

/** ring0, or a refusal the form shows the person who clicked. */
function secretStore() {
  const ring0 = ring0Client();
  if (typeof ring0 === "string") throw new Error(ring0);
  return ring0;
}

const githubToken = () => agentGitHubToken();
const githubRepos = (key: string) => configuredProjects()?.[key]?.repos.map((repo) => repo.github) ?? [];

const FORWARDED_HEADERS = [
  "content-type",
  "x-slack-signature",
  "x-slack-request-timestamp",
  "x-slack-retry-num",
  "x-slack-retry-reason",
];

export default defineChannel({
  routes: [
    POST("/slack/interactivity", (request, { waitUntil }) =>
      handleInteractivity(request, {
        signingSecret: process.env.SLACK_SIGNING_SECRET,
        isRepo: (repo) => Boolean(configuredProjects()?.[repo]),
        mayEdit: secretEditors(process.env.KILN_SECRET_ADMINS),
        openView: (triggerId, view) => slackApi("views.open", { trigger_id: triggerId, view }),
        setSecret: async (request, value, savedBy) => {
          await setSecret(secretStore(), request.repo, request.group, request.name, value);
          await updateSecretLabel(
            secretLabelStore(),
            environmentName(request.repo, request.group),
            request.name,
            (previous) => ({
              description: request.description,
              savedBy,
              savedAt: new Date().toISOString(),
              ...(request.expires ? { expires: request.expires } : {}),
              ...(previous?.github?.length ? { github: previous.github } : {}),
            }),
          );
        },
        updateGitHubCopies: (request, value) =>
          updateGitHubCopies(
            { labels: secretLabelStore(), token: githubToken(), githubRepos },
            request,
            value,
            request.github,
          ),
        deleteSecret: async ({ repo, group, name }) => {
          const store = secretLabelStore();
          const github = (await readSecretLabels(store))[environmentName(repo, group)]?.[name]?.github ?? [];
          const deleted = await deleteSecret(secretStore(), repo, group, name);
          await updateSecretLabel(store, environmentName(repo, group), name, () => null);
          return { deleted, github: github.map(describeCopy) };
        },
        resumeJob: async (job, repo, group) => {
          const outcome = await resumeAfterSecrets(team, job, await secretNames(secretStore(), repo, group));
          if (!outcome) return undefined;
          if (!outcome.resumed) return `Job #${job} still needs ${outcome.missing.join(", ")}.`;
          await launchNow();
          await refreshCard(job);
          return `Job #${job} is starting again on a new machine, which has it.`;
        },
        postMessage: (channel, thread, text) =>
          slackApi("chat.postMessage", { channel, text, ...(thread ? { thread_ts: thread } : {}) }),
        updateMessage: (channel, ts, text, blocks) =>
          slackApi("chat.update", { channel, ts, text, blocks: JSON.stringify(blocks) }),
        forward: async (body, headers) => {
          const dep = deployment();
          const customModels = typeof dep === "string" ? undefined : dep.models;
          const inference = inferenceFrom(process.env);
          const swarmHandled = await handleSwarmAction(body, headers, {
            signingSecret: process.env.SLACK_SIGNING_SECRET,
            team,
            drive: async () => {
              const d = await drive();
              return {
                read: (path: string) => d.read(path),
                write: (path: string, content: Uint8Array) => writeFile(d, path, content),
              };
            },
            openView: (triggerId, view) => slackApi("views.open", { trigger_id: triggerId, view }),
            updateView: (viewId, view) => slackApi("views.update", { view_id: viewId, view }),
            postMessage: (channel, thread, text) =>
              slackApi("chat.postMessage", { channel, text, ...(thread ? { thread_ts: thread } : {}) }),
            postEphemeral: (channel, user, thread, text) =>
              slackApi("chat.postEphemeral", {
                channel,
                user,
                text,
                ...(thread ? { thread_ts: thread } : {}),
              }),
            refreshCard: refreshSwarmCard,
            launchNow,
            ...(inference && typeof inference !== "string"
              ? { probeModel: (selection) => probeModel(inference, selection, customModels) }
              : {}),
            ...(customModels ? { customModels } : {}),
            waitUntil,
            log,
          });
          if (swarmHandled) return swarmHandled;
          const handled = await handleJobAction(body, headers, {
            signingSecret: process.env.SLACK_SIGNING_SECRET,
            team,
            openView: (triggerId, view) => slackApi("views.open", { trigger_id: triggerId, view }),
            postMessage: (channel, thread, text) =>
              slackApi("chat.postMessage", { channel, text, ...(thread ? { thread_ts: thread } : {}) }),
            postEphemeral: (channel, user, thread, text) =>
              slackApi("chat.postEphemeral", {
                channel,
                user,
                text,
                ...(thread ? { thread_ts: thread } : {}),
              }),
            refreshCard,
            launchNow,
            waitUntil,
            log,
          });
          if (handled) return handled;
          const forwarded = new Headers();
          for (const name of FORWARDED_HEADERS) {
            const value = headers.get(name);
            if (value) forwarded.set(name, value);
          }
          const response = await fetch(new URL("/eve/v1/slack", request.url), {
            method: "POST",
            headers: forwarded,
            body,
          });
          return new Response(await response.arrayBuffer(), {
            status: response.status,
            headers: { "content-type": response.headers.get("content-type") ?? "text/plain" },
          });
        },
        waitUntil,
        log,
      }),
    ),
  ],
});
