/**
 * Every minute: kiln's snapshot limit on the agent's new Vercel sandboxes, one per eve session. See
 * lib/sandboxes.ts. Off Vercel, eve runs sandboxes in Docker or just-bash, which keep no snapshots.
 */

import { defineSchedule } from "eve/schedules";
import { retainNewSandboxes, vercelSandboxes } from "../../lib/sandboxes.ts";
import { log } from "../lib/machines.ts";

export default defineSchedule({
  cron: "* * * * *",
  async run({ waitUntil }) {
    if (!process.env.VERCEL) return;
    waitUntil(
      retainNewSandboxes(vercelSandboxes).then(
        (result) => {
          if (result.retained.length || result.failed.length) log("sandboxes.retained", { ...result });
        },
        (error: unknown) => log("sandboxes.retain_failed", { error: String(error) }),
      ),
    );
  },
});
