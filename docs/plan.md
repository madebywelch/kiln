# Plan

Work decided and not yet built, in build order. When an item ships, its reasoning moves into [decisions.md](decisions.md) and it is deleted here. Several shapes come from Capy (capy.ai), another platform for background coding agents; what kiln took from it, and what it left, is in decisions.md.

## 1. Re-check who a run acts as

Job reports, pull request updates, and the agent's own scheduled tasks run as the person behind the turn that started them. Nothing checks that the person is still in the workspace, so a deactivated person's schedules keep firing as them, every day, indefinitely.

- Before a run acts as a Slack person, kiln asks Slack (`users.info`). Gone means `deleted`, or `user_not_found`; a lookup that fails for another reason fails the run, to be retried, so an outage never reads as a departure.
- A scheduled task whose creator is gone is disabled through eve's creator check (the schedule's `auth`, which eve runs before every firing and kiln today answers yes without looking), and its channel is told once.
- A job's report or pull request update whose asker is gone runs as the app instead: the thread still needs it, but it can't set a check-back, which eve allows only a person.

## 2. Steering a running job

A person reaches a running job only by canceling it; `answer_job` reaches a job only once it blocks on a question. A job going the wrong way runs to the end.

- `steer_job` sends a message to a running job. It is a reply on the job's thread, as an answer is, never a label: the fullest job already holds 16.
- The worker reads its thread each time it renews its lease (every 100 seconds).
- `next`: when the CLI finishes, the worker continues the same session with the steer before it settles the run.
- `now`: the worker stops the CLI and continues the session at once with the steer, through the path kept work already uses (`--resume`, Pi's `--session-id`). No streaming input, so Claude Code and Pi work the same way.
- A queued job needs nothing new: a worker already reads the job's thread when it starts.
- Check first: that a session stopped mid-tool-call resumes cleanly on both CLIs. A new tool means `pnpm eval`.

## 3. Job rules in the drive

Every job gets kiln's house rules (`worker/instructions.md`) and the repo's own `AGENTS.md`. What a deployment wants on every job, or on one project's jobs, rides only in the brief the model writes each time, so it drifts.

- Drive files `job-rules/all.md` and `job-rules/<project>.md`, sent with each run after the house rules.
- The agent reads them when it launches or resumes a machine and puts them in the worker's settings file, so a retried or resumed job gets the rules as they are then.
- People and the agent edit them from Slack; the drive keeps their history.

## 4. Inbound webhooks

Nothing outside Slack starts a turn: only a person's message, a schedule's firing, or a job's report. Deployments want alerts (Grafana, CI) to reach the agent as a message it can act on; the stopgap polls from a scheduled task, late and a turn per check.

- A hook is a URL with its secret in the path, a Slack channel or thread it delivers to, and a person it runs as, re-checked on every delivery (item 1).
- An `Idempotency-Key` header makes a sender's retry harmless.
- Deliveries within a short window merge into one message, so a burst of alerts is one turn.
- A daily cap per hook; deliveries past it are logged, not dropped silently.
- The URL is a secret: made and shown through a Slack form, like a repo secret, never through the model.
- The agent's function already serves a public route (`/slack/interactivity`). kiln avoided GitHub webhooks for their per-repo setup and lost deliveries; a sender that retries with an idempotency key covers the second.
- To settle when building: where hooks are stored (Blob, beside the secret labels, is the likely place) and whether a hook can carry a filter the screening model checks before a turn, as ambient channel messages are screened.
