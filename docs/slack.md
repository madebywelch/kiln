# Slack

The agent receives Slack's Events API at `https://<deployment>/eve/v1/slack` and interactivity (buttons and forms) at `https://<deployment>/slack/interactivity`. The interactivity route handles kiln's repo-secret forms, swarm cards and modals (`agent/lib/swarm-actions.ts`), and legacy job-card actions (`agent/lib/job-card-actions.ts`) itself, because eve ignores forms it didn't create, and forwards every other payload unchanged to `/eve/v1/slack`. Slack signs each request; both routes verify it with the signing secret.

## Create the app

1. Deploy the agent once (`pnpm run deploy`) and note its production URL.
2. At <https://api.slack.com/apps>, choose **Create New App**, then **From a manifest**. Paste this, with your URL in both places:

   ```yaml
   display_information:
     name: eve
     description: AI teammate
   features:
     app_home:
       home_tab_enabled: false
       messages_tab_enabled: true
       messages_tab_read_only_enabled: false
     bot_user:
       display_name: eve
       always_online: true
   oauth_config:
     scopes:
       bot:
         - app_mentions:read
         - canvases:read
         - canvases:write
         - channels:history
         - channels:read
         - chat:write
         - files:read
         - files:write
         - groups:history
         - groups:read
         - im:history
         - im:read
         - im:write
         - mpim:history
         - mpim:read
         - reactions:read
         - reactions:write
         - users:read
   settings:
     event_subscriptions:
       request_url: https://YOUR-AGENT.vercel.app/eve/v1/slack
       bot_events:
         - app_mention
         - message.channels
         - message.groups
         - message.im
         - message.mpim
     interactivity:
       is_enabled: true
       request_url: https://YOUR-AGENT.vercel.app/slack/interactivity
     org_deploy_enabled: false
     socket_mode_enabled: false
     token_rotation_enabled: false
   ```

3. **Install App** to the workspace. Copy the **Bot User OAuth Token** (`xoxb-...`) and, from **Basic Information**, the **Signing Secret**.
4. Set both on the project and redeploy:

   ```sh
   vercel env add SLACK_BOT_TOKEN --environment production
   vercel env add SLACK_SIGNING_SECRET --environment production
   pnpm run deploy
   ```

5. DM the agent. Invite it to channels with `/invite @eve` (your agent's name).

An app made before the secret form existed has its interactivity at `/eve/v1/slack`. Change it under **Interactivity & Shortcuts**, **Request URL**, to `https://<deployment>/slack/interactivity`.

To let Vercel Connect hold the token instead, create a Slack connector with triggers at `/eve/v1/slack`, give it the scopes and events above, and set `SLACK_CONNECTOR` to its UID in place of the two variables. The secret form still needs `SLACK_SIGNING_SECRET` to verify its requests; without it, the interactivity route forwards everything to eve and the form doesn't open.

After changing scopes or events, reinstall the app from **Install App**.

## How the agent decides to speak

| Message | The agent |
|---|---|
| A DM, an @mention | Always answers. A top-level one starts a thread, and the agent gets the channel's last 15 messages as context. |
| A reply in a thread the agent is part of | Sees it, answers only if it is meant for it, else stays silent. |
| A reply in a thread the agent is not part of | Doesn't see it, unless mentioned. `slack_history` can read the thread later. |
| A top-level message in a channel the agent is in | A decision model screens it (fails open). If it passes, the agent sees it with the channel's recent messages and takes part only if it has something useful to add. Its name in the text, or an audio attachment, skips the screen. |
| A message that starts with `aside:` or `!aside`, after any mentions | Never sees it as a turn, wherever it is: people talking among themselves in a thread the agent follows cost nothing and get no reply. It can still read it later in the thread's history. "Aside from that, ..." is an ordinary message. |
| A mention typed into a canvas's text | Answered. Slack sends only "was mentioned in a canvas", from a conversation no one sees and the app can't post in, so kiln tells the agent which canvas it was (the conversation's ID with `F` for `C`): it reads the canvas, does what the line mentioning it asks, takes its mention out of that line so the mentions left are the ones not yet answered, and answers the sender in a DM. A failed turn stays quiet, since there is nowhere to say so. |
| A message from a bot or app, such as an alert a monitoring tool posts | Ignored, including in channels the agent is in. A service reaches the agent through a webhook instead (below). |

Every message that reaches the agent, except a canvas mention, carries the conversation's name, such as "#guaca" or "a direct message", looked up once per channel with `conversations.info` (`channels:read`, `groups:read`). eve itself passes only the channel's ID, and a channel named after a project tells the agent which project a message is about.

A silent turn leaves no trace in Slack: no status, no reply. Screening decisions are logged as `ambient.screen` with the probability and outcome, never the text.

Every top-level message in a busy channel costs one screening call, and the ones that pass cost a turn. Remove the agent from channels where that isn't worth it.

## Where replies go

- A reply goes in the thread of the message it answers.
- `slack_post` posts top-level in the channel, in another thread, or in another channel, with Markdown or Block Kit.
- Long replies (over 12,000 characters) are uploaded as a snippet.
- `slack_upload` shares a file: text the agent writes, or a file from its sandbox.
- `slack_react` adds an emoji reaction.
- `slack_edit` changes or deletes a message the agent posted.
- Two of the agent's turns can run at the same time in one thread, such as a scheduled check and a job's report on the same news ([open-questions.md](open-questions.md)). A `slack_post` with a `once` key posts that news once: the first turn claims the key (an atomic create-if-absent write in Blob, under `kiln/once/`) and any later post with it is skipped and told the first one's `ts` (`lib/once.ts`). A post that fails releases its key.
- A turn that fails, such as when inference is down or out of credit, posts eve's error notice only where a person spoke to the agent: a mention, a DM, or a reply in a thread it is part of. A message it overheard, an edit, or a turn a schedule started (a job's report, a check-back) fails quietly, logged as `turn.failed_quietly`, so an outage doesn't post an error in every thread (`agent/channels/slack.ts`). A job report whose turn failed goes back in the outbox and is handed over again with backoff (`job_reports.turn_failed`).
- What GitHub says about a job's pull request afterwards (failed CI, a conflict, a person's review or comment, a close without merging) reaches the agent as a "[pull request update from GitHub]" turn in the job's thread, as the job's asker.
- A run acts as a person only while they are in the workspace. Before a job's report or pull request update runs as its asker, and before a scheduled task fires as the person who set it, kiln asks Slack (`users.info`): deactivated, or not found, is gone. A report or update then runs as the app (`reports.asker_left`), which can't set a check-back. A task is disabled and its thread or channel told once (`tasks.creator_left`). A lookup that fails retries the run, so an outage never reads as a departure. The agent posts only when someone needs to hear it, and ends the turn silently otherwise ([workers.md](workers.md#pull-request-updates)).

## Webhooks

A service outside Slack (alerts, CI, a cron somewhere else) reaches the agent through an inbound webhook (`lib/hooks.ts`). Someone asks the agent to set one up in a thread or channel, with instructions for what to do with what arrives; `set_hook` makes it there, running as that person.

- The agent answers with the hook's URL, `https://<agent>/eve/v1/webhooks/hk_<id>`, which is safe to share. kiln shows the token once, as an ephemeral message only that person sees; the agent never sees it, and kiln keeps only its hash. Passing `save_secret` on a new hook (or with `newToken: true`) also writes the new token straight into a repo secret group (subject to `KILN_SECRET_ADMINS`), so a worker can configure the sender without manual copy-paste. A lost token is replaced with `set_hook` and `newToken`.
- The sender POSTs any body up to 100 KB with `Authorization: Bearer <token>`, or Basic auth with the token as the password (Grafana's and Alertmanager's webhook settings both take one). Never in the URL: Vercel logs every request's path. An `Idempotency-Key` header makes a retry harmless. A wrong token and an unknown hook both get 404.
- Within a minute, the `hooks` schedule hands everything a hook received since the last minute to the agent as one message, in its thread or channel, as its person, with its instructions; JSON is shown pretty-printed. The agent answers there, or calls `no_reply`.
- Each hook starts at most `perDay` turns a day (UTC; default 50). Past that, deliveries are logged (`hooks.capped`) and the conversation is told once that day.
- Before each hand-over, kiln checks that the hook's person is still in the workspace (`users.info`). Once they've left, the hook is turned off and its conversation told; its URL then answers 410.
- `list_hooks` shows them; `delete_hook` removes one and its URL stops working.

```sh
curl -X POST https://<agent>/eve/v1/webhooks/hk_0123456789ab \
  -H "Authorization: Bearer $HOOK_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: deploy-4812" -d '{"alert":"error rate over 5%","service":"api"}'
```

## Job cards

kiln no longer posts job cards. From 2026-12-01, for a few hours, `start_job` posted one in each job's thread: Slack's `plan` block, drawn by code from the job's board task and edited in place as the job queued, worked, and settled, with a row per pull request for its CI (`lib/job-card.ts`). In Slack it read as a second sign that the agent itself was busy, beside the thread status above the composer, not as the job's own state. Its replacement is a job shown as a Slack Work Object, a task card that opens Slack's side panel; it isn't built yet.

- The cards already posted keep being redrawn until their jobs finish: the `job-cards` schedule redraws each job labeled `card-live` once a minute, and kiln's job tools redraw at once. A redraw edits the message only when what it shows changed, so an edit notifies nobody.
- Their buttons still work: **Answer** opens a form whose answer goes to the job as `answer_job` sends one, quoted in the thread, and **Retry** reruns a failed job. They go through `/slack/interactivity` (`agent/lib/job-card-actions.ts`). There is no Cancel: people ask the agent to cancel, and a click on an older card's Cancel does nothing.
- The job's labels hold the state: `card` is where the card is and a digest of what it shows, and `card-live` marks a card that can still change. Once a redraw finds a finished job's card already drawn, both labels go, so a retried job's card stays as it was. A card someone deletes is forgotten (`job_card.gone`).

## Swarm cards

`propose_swarm` posts an interactive Slack Block Kit card (`lib/swarm-card.ts`) built from standard `header`, `section`/`fields`, `context`, `divider`, and `actions` blocks (never the retired `plan` block), edited in place as the swarm progresses and redrawn every minute by the `job-cards` schedule.

- **Human-only gates:** Proposal cards offer **Run pilot**, **Approve all**, **Customize**, and **Decline** (confirmed). After a pilot completes (`review`), the card offers **Expand** and **Details**. Running, paused, and parked cards offer **Pause** / **Resume**, **Raise cap** (or **Raise cap & Resume**), **Details**, and **Cancel** (confirmed). Every approval, expansion, and cap increase flows exclusively through verified `/slack/interactivity` payloads checked against the swarm's `controlRevision` and `planHash`.
- **Pre-flight model probe:** Clicking **Run pilot**, **Approve all**, or **Expand** probes the selected worker (and blind verifier) model with one token on `INFERENCE_BASE_URL` before launching any Ring0 microVMs. If a provider route fails, Slack opens a notice modal with the error and points straight to **Customize** to pick another model.
- **Live Ring0 capacity status:** When Ring0 returns `429` capacity or plan-limit refusals, affected swarm cards display a hold notice with the next retry window and clear it automatically once launches resume.

## Canvases

The agent keeps Slack canvases: documents that open as tabs at the top of a channel or DM, which people and the agent keep editing. It makes one for something people will come back to and change, such as a plan, a spec, or a status board, and not for a reply.

- `canvas_create` makes one as a tab in a conversation (this one by default) and returns its ID and link. `canvas_list` lists a conversation's canvases: its tabs and those shared in it. `canvas_read` reads one as Markdown, up to 60,000 characters at a time, with optional `offset` (negative counts from the end) and `limit` pagination mirroring `drive_read`. `canvas_edit` rewrites one whole, adds to its start or end, inserts, replaces, or deletes one section (a heading, paragraph, single list item, or table, found by text it contains—with Markdown syntax stripped for Slack's plain-text section lookup—and optional 1-based `section.index` for duplicates), edits a single table row safely (`table_row_replace`, `table_row_insert_after`, `table_row_delete` via fresh read-modify-write), guards `replace`/`delete`/row edits with compare-and-swap (`expected`), or renames it.
- They need the `canvases:read` and `canvases:write` scopes, in the manifest above; an app made before canvases needs them added and a reinstall. Without them each tool says so instead of failing silently. Reading also uses `files:read`.
- Slack has no method that returns a canvas's content. `canvas_read` downloads the canvas's file, which is HTML, with the bot token (only ever to a `slack.com` host), and turns it back into the Markdown the tools write (`lib/canvas.ts`), a mention of a person included. Formatting that Markdown can't hold is read as plain text.
- Typing a mention of the app into a canvas asks it for something; see the table above. A mention in a comment on a canvas is unchecked.
- The app can change a canvas only where it may write: one it made, a channel's canvas in a channel it is in, or one shared with it for editing.
- On Slack's free plan, each channel has one canvas tab and there are no standalone canvases.

## Files

Files attached to a message reach the agent; a mention without files also gets files posted in the thread since its last mention. They land in the agent's sandbox under `/workspace/.eve/attachments`, so it can read, convert, or analyze them; the sandbox has ImageMagick, zip and unzip, `file`, Python 3, and jq (`agent/sandbox/sandbox.ts`). The agent can also expose a web server running inside its ring0.run sandbox (`0.0.0.0:<port>`) with `sandbox_preview`, which mints a signed `https://<sandbox>-<port>.on.ring0.run/?_token=...` preview URL (valid up to 24 hours; automatically wakes a hibernated interactive thread sandbox on HTTP). The sandbox doesn't last, so the agent saves files worth keeping to its drive.

To put a file in a repo, the agent passes it to `start_job` (`files`). It travels as an attachment on the job's Board task, and the worker downloads it into `.kiln/inputs/` before the CLI starts; the brief says where it goes. Files a job returns are saved in the agent's drive under `jobs/<ref>/`, not posted; the agent shares one (`drive_share`, to this thread by default or to a target `channel_id`/`thread_ts`) when someone needs to see it. Up to 10 files, 25 MB each, either way.

Voice clips and other audio reach the model as a file label, not sound. The agent transcribes them with `transcribe_audio` (AI Gateway, `KILN_TRANSCRIPTION_MODEL`) before deciding whether to answer, then treats the transcript as what was said. The screen never drops a message with audio, because it reads text only. Each clip costs one transcription call, about $0.003 a minute on the default model. Transcriptions are logged as `audio.transcribed` with size, duration, and character count, never the words; failures as `audio.transcribe_failed`.

## Watching a conversation

Every turn is traced to Vercel Agent Runs: in the Vercel dashboard, open the project, then **Observability → Agent Runs**. Each Slack thread is a session; open one to see each turn's model calls, the instructions and context the model saw, its reasoning and replies, and every tool call with its input and result. Traces are kept 30 days.

Tracing needs a sampling rule on the project, set once: `vercel traces config set 100 --environment production`. Content is recorded in every conversation, DMs and private channels included (`agent/instrumentation/otel.ts`); narrow that policy if the workspace is shared with people who shouldn't have their DMs in traces. From the terminal, `vercel traces search --project <project>` lists recent spans and `vercel traces inspect <id>` shows one trace.

The routing decisions before a turn (`slack.route`, `ambient.screen`) are in the function logs, not the traces: `vercel logs --environment production`.
