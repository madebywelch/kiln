/**
 * Self-hosted dynamic task dispatcher and Ring0 wake-sync controller.
 *
 * No-op on Vercel (where Vercel Schedules fires dynamic `tasks`). When running self-hosted on
 * Ring0 (`KILN_SCHEDULES_FILE` or `KILN_DATA_DIR`), runs every minute while the microVM is awake:
 * dispatches any due dynamic `tasks` (enforcing `creatorAccess`), catches up hourly sandbox
 * pruning if the VM slept across the hour boundary, and writes the earliest needed wake time to
 * `/run/ring0/next-wake` so the microVM hibernates at `$0.00/sec` when idle and wakes on time.
 */

import type { SchedulePrincipalReference } from "eve/experimental/schedules";
import { defineSchedule } from "eve/schedules";
import { JOBS_CHANNEL, REPORT_LABEL, REPORT_PENDING } from "../../lib/jobs.ts";
import {
  collectDueSchedules,
  computeNextWakeMs,
  earliestNextScheduleMs,
  localSchedulesPath,
  writeRing0NextWake,
} from "../../lib/local-schedules.ts";
import { WATCH_LABEL } from "../../lib/pull-watch.ts";
import { pruneStaleSandboxes, ring0Sandboxes } from "../../lib/sandboxes.ts";
import slack from "../channels/slack.ts";
import { team } from "../lib/board.ts";
import { hookStore } from "../lib/drive.ts";
import { log } from "../lib/machines.ts";
import { creatorAccess, firingMessage, type PreparedTask } from "../lib/scheduled-task.ts";

interface StoredEvePayload {
  readonly envelope?: {
    readonly payload?: PreparedTask;
    readonly principal?: SchedulePrincipalReference;
  };
}

let lastSandboxPruneMs = 0;

async function hasActiveWork(): Promise<boolean> {
  try {
    const [openJobs, pendingReports, watchedPrs, pendingHooks] = await Promise.all([
      team.tasks.list({ channel: JOBS_CHANNEL, state: "open", label: { kiln: "job" }, limit: 1 }),
      team.tasks.list({
        channel: JOBS_CHANNEL,
        label: { kiln: "job", [REPORT_LABEL]: REPORT_PENDING },
        limit: 1,
      }),
      team.tasks.list({ channel: JOBS_CHANNEL, state: "completed", label: [WATCH_LABEL], limit: 1 }),
      hookStore().list("deliveries/"),
    ]);
    return (
      openJobs.tasks.length > 0 ||
      pendingReports.tasks.length > 0 ||
      watchedPrs.tasks.length > 0 ||
      pendingHooks.length > 0
    );
  } catch (error) {
    log("wake_sync.active_check_failed", { error: String(error) });
    return true;
  }
}

export default defineSchedule({
  cron: "* * * * *",
  async run({ to, waitUntil, appAuth }) {
    const schedulesPath = localSchedulesPath();
    if (!schedulesPath) return;

    waitUntil(
      (async () => {
        const nowMs = Date.now();
        const due = collectDueSchedules<StoredEvePayload>(schedulesPath, nowMs);
        let dispatched = 0;

        for (const item of due) {
          const envelope = item.entry.payload?.envelope;
          const payload = envelope?.payload;
          const principal = envelope?.principal;
          if (!payload || !principal) {
            log("tasks_runner.invalid_payload", { name: item.entry.name });
            continue;
          }
          try {
            const access = await creatorAccess({
              principal,
              payload,
              occurrence: { name: item.entry.name, displayName: item.displayName },
              schedule: {
                async disable() {
                  item.disable();
                },
              },
            });
            if (!access) continue;
            const auth =
              principal.type === "runtime" || principal.type === "anonymous"
                ? appAuth
                : {
                    principalType: principal.type as "user" | "service" | "agent",
                    authenticator: principal.authenticator,
                    principalId: principal.principalId,
                    ...(principal.issuer ? { issuer: principal.issuer } : {}),
                    ...(principal.subject ? { subject: principal.subject } : {}),
                    attributes: access.attributes,
                  };
            await to(slack, {
              channelId: payload.channelId,
              ...(payload.threadTs ? { threadTs: payload.threadTs } : {}),
            }).send(firingMessage(payload.task, item.displayName, item.scheduledAt), {
              auth,
              idempotencyKey: `local-task:${item.executionId}`,
            });
            dispatched++;
          } catch (error) {
            log("tasks_runner.dispatch_failed", {
              name: item.entry.name,
              executionId: item.executionId,
              error: String(error),
            });
          }
        }

        if (dispatched > 0) log("tasks_runner.dispatched", { count: dispatched });

        const apiKey = process.env.RING0_API_KEY?.trim();
        if (apiKey && nowMs - lastSandboxPruneMs >= 3_600_000) {
          lastSandboxPruneMs = nowMs;
          try {
            const pruned = await pruneStaleSandboxes(ring0Sandboxes(apiKey, process.env.RING0_API_URL));
            if (pruned.deleted.length || pruned.failed.length) {
              log("sandboxes.pruned", { ...pruned, source: "tasks-runner" });
            }
          } catch (error) {
            log("sandboxes.prune_failed", { error: String(error), source: "tasks-runner" });
          }
        }

        const activeWork = await hasActiveWork();
        const nextTaskMs = earliestNextScheduleMs(schedulesPath, Date.now());
        const nextSandboxPruneMs = (lastSandboxPruneMs || nowMs) + 3_600_000;
        const nextWakeMs = computeNextWakeMs({
          nowMs: Date.now(),
          activeWork,
          nextTaskMs,
          nextSandboxPruneMs,
        });
        writeRing0NextWake(nextWakeMs);
      })(),
    );
  },
});
