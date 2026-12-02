/**
 * Every minute, redraw each job card whose job changed since it was drawn: a worker claimed it, asked a
 * question, settled, or its pull request's CI finished. See lib/job-card.ts.
 */

import { defineSchedule } from "eve/schedules";
import { sweepJobCards } from "../../lib/job-card.ts";
import { cardDeps } from "../lib/job-cards.ts";
import { log } from "../lib/machines.ts";

export default defineSchedule({
  cron: "* * * * *",
  async run({ waitUntil }) {
    waitUntil(
      sweepJobCards(cardDeps).then(
        (result) => {
          if (result.updated.length || result.settled.length || result.gone.length || result.failed.length)
            log("job_cards.swept", { ...result });
        },
        (error: unknown) => log("job_cards.sweep_failed", { error: String(error) }),
      ),
    );
  },
});
