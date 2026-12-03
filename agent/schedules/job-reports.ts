/**
 * Every minute, hand each job a worker settled back to the Slack thread that
 * asked for it. The agent then tells the thread in its own words. Files the
 * worker returned are saved in the agent's drive under jobs/<ref>/, so it can
 * keep working on them or hand them to the next job. They are not posted: each
 * post notifies people, so the agent shares one (drive_share) only when someone
 * needs to see it.
 */

import { defineSchedule } from "eve/schedules";
import { jobFilesFolder, retryReport, sweepReports } from "../../lib/board-jobs.ts";
import { driveName, writeFile } from "../../lib/drive.ts";
import { artifactPath } from "../../lib/jobs.ts";
import slack from "../channels/slack.ts";
import { team } from "../lib/board.ts";
import { drive } from "../lib/drive.ts";
import { launchNow } from "../lib/machines.ts";
import { reportAuth } from "../lib/people.ts";

export default defineSchedule({
  cron: "* * * * *",
  async run({ to, waitUntil, appAuth }) {
    waitUntil(
      sweepReports(
        team,
        async (origin, message, idempotencyKey, jobId) => {
          /*
           * As the person who asked, when there was one: eve lets a person, not the app, set the
           * check-back a report so often calls for.
           */
          const delivery = await to(slack, { channelId: origin.channelId, threadTs: origin.threadTs }).send(
            message,
            { auth: await reportAuth(origin.asker, appAuth, jobId), idempotencyKey },
          );
          /*
           * A failed turn, such as one with inference down, posts nothing (agent/channels/slack.ts), so the
           * report would be lost: put it back for a later sweep.
           */
          waitUntil(
            delivery.result().then(async ({ outcome }) => {
              if (outcome !== "failed") return;
              const retry = await retryReport(team, jobId);
              console.warn(JSON.stringify({ event: "job_reports.turn_failed", job: jobId, retry }));
            }),
          );
        },
        async (job, file) => {
          const path = artifactPath(file.name).split("/").map(driveName).join("/");
          await writeFile(await drive(), `${jobFilesFolder(job.id)}${path}`, file.bytes);
        },
      ).then(async (result) => {
        if (result.delivered.length || result.failed.length) {
          console.info(JSON.stringify({ event: "job_reports.swept", ...result }));
        }
        if (result.delivered.length) await launchNow();
      }),
    );
  },
});
