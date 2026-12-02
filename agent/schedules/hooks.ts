/**
 * Every minute, hand what each inbound webhook received since the last minute to the agent as one message, in
 * the hook's thread or channel, as the person who set it up. See lib/hooks.ts.
 */

import { defineSchedule } from "eve/schedules";
import { flushHooks } from "../../lib/hooks.ts";
import { askerAuth } from "../../lib/jobs.ts";
import slack from "../channels/slack.ts";
import { hookStore } from "../lib/drive.ts";
import { log } from "../lib/machines.ts";
import { hasLeft, slackPersonOf } from "../lib/people.ts";
import { slackApi } from "../lib/slack.ts";

export default defineSchedule({
  cron: "* * * * *",
  async run({ to, waitUntil }) {
    waitUntil(
      flushHooks(hookStore(), {
        deliver: (hook, message, idempotencyKey) =>
          to(slack, {
            channelId: hook.channelId,
            ...(hook.threadTs ? { threadTs: hook.threadTs } : {}),
          }).send(message, { auth: askerAuth(hook.runsAs), idempotencyKey }),
        hasLeft: async (hook) => {
          const person = slackPersonOf(hook.runsAs);
          return person ? hasLeft(person) : false;
        },
        notify: (hook, text) =>
          slackApi(
            "chat.postMessage",
            { channel: hook.channelId, ...(hook.threadTs ? { thread_ts: hook.threadTs } : {}), text },
            hook.teamId,
          ),
        log,
      }).then((result) => {
        if (result.delivered.length || result.capped.length || result.dropped.length || result.failed.length)
          log("hooks.flushed", { ...result });
      }),
    );
  },
});
