// Every minute, look at the pull requests jobs opened and tell each job's thread what GitHub said since: a CI
// failure, a merge conflict, a person's review or comment, a close without merging (pullRequestEvents in
// lib/config.ts). The agent hears it as a turn, as the job's asker, and may end it without a reply. A stacked
// job's pull request is moved onto the base branch once the one it targeted merges. See lib/pull-watch.ts.

import { defineSchedule } from "eve/schedules";
import { agentGitHubToken, pullRequestEvents } from "../../lib/config.ts";
import { deployment } from "../../lib/deployment.ts";
import { githubForWatch } from "../../lib/github-pulls.ts";
import { askerAuth } from "../../lib/jobs.ts";
import { sweepPullRequests } from "../../lib/pull-watch.ts";
import slack from "../channels/slack.ts";
import { team } from "../lib/board.ts";

export default defineSchedule({
  cron: "* * * * *",
  async run({ to, waitUntil, appAuth }) {
    const token = agentGitHubToken(process.env);
    if (!token) return; // no GitHub token, no pull requests to watch: start_job refuses them too
    const config = deployment();
    waitUntil(
      sweepPullRequests({
        team,
        github: githubForWatch(token),
        githubOf: (key) => (typeof config === "string" ? undefined : config.repos[key]?.github),
        events: pullRequestEvents,
        async deliver(origin, message, idempotencyKey) {
          await to(slack, { channelId: origin.channelId, threadTs: origin.threadTs }).send(message, {
            auth: origin.asker ? askerAuth(origin.asker) : appAuth,
            idempotencyKey,
          });
        },
      }).then(
        (result) => {
          if (result.told.length || result.restacked.length || result.stopped.length || result.failed.length)
            console.info(JSON.stringify({ event: "pull_requests.swept", ...result }));
        },
        (error: unknown) =>
          console.warn(JSON.stringify({ event: "pull_requests.failed", error: String(error) })),
      ),
    );
  },
});
