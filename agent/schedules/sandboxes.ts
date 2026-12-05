/**
 * Every hour: deletes stale ring0 session sandboxes (stopped, errored, or hibernated longer than
 * `sandboxSnapshotDays`). Never touches running sandboxes, template builders, or non-kiln VMs.
 * See lib/sandboxes.ts.
 */

import { defineSchedule } from "eve/schedules";
import { pruneStaleSandboxes, ring0Sandboxes } from "../../lib/sandboxes.ts";
import { log } from "../lib/machines.ts";

export default defineSchedule({
  cron: "0 * * * *",
  async run({ waitUntil }) {
    const apiKey = process.env.RING0_API_KEY?.trim();
    if (!apiKey) return;
    waitUntil(
      pruneStaleSandboxes(ring0Sandboxes(apiKey, process.env.RING0_API_URL)).then(
        (result) => {
          if (result.deleted.length || result.failed.length) log("sandboxes.pruned", { ...result });
        },
        (error: unknown) => log("sandboxes.prune_failed", { error: String(error) }),
      ),
    );
  },
});
