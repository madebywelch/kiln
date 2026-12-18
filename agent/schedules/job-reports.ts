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
import { buildSwarmDigest, readSwarmLedger, recordSwarmJobSettled } from "../../lib/swarms.ts";
import slack from "../channels/slack.ts";
import { team } from "../lib/board.ts";
import { drive } from "../lib/drive.ts";
import { launchNow } from "../lib/machines.ts";
import { reportAuth } from "../lib/people.ts";
import { refreshSwarmCard } from "../lib/swarm-cards.ts";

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
        Date.now(),
        async ({ message, job, spec, usage, artifacts, now }) => {
          const d = await drive();
          const swarmDrive = {
            read: (path: string) => d.read(path),
            write: (path: string, body: Uint8Array) => writeFile(d, path, body),
          };
          const outcome = await recordSwarmJobSettled(team, swarmDrive, {
            job: message,
            spec,
            state: job.state,
            result: job.result,
            reason: job.reason,
            epoch: message.task?.epoch ?? 0,
            ...(usage ? { usage } : {}),
            artifacts,
            now,
          });
          if (!outcome) return undefined;
          await refreshSwarmCard(outcome.swarm.id);
          if (!outcome.digestReason) return {};
          const ledger = await readSwarmLedger(swarmDrive, outcome.swarm.id);
          return {
            digest: {
              message: buildSwarmDigest(outcome.swarm, outcome.digestReason, ledger),
              key: `swarm:${outcome.swarm.id}:${outcome.digestReason}:${message.id}:${message.task?.epoch ?? 0}`,
            },
          };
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
