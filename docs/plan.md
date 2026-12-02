# Plan

Work decided and not yet built, in build order. When an item ships, its reasoning moves into [decisions.md](decisions.md) and it is deleted here. Several shapes come from Capy (capy.ai), another platform for background coding agents; what kiln took from it, and what it left, is in decisions.md.

## 1. Inbound webhooks

Nothing outside Slack starts a turn: only a person's message, a schedule's firing, or a job's report. Deployments want alerts (Grafana, CI) to reach the agent as a message it can act on; the stopgap polls from a scheduled task, late and a turn per check.

- A hook is a URL with its secret in the path, a Slack channel or thread it delivers to, and a person it runs as, re-checked on every delivery, as reports and scheduled tasks are (`agent/lib/people.ts`).
- An `Idempotency-Key` header makes a sender's retry harmless.
- Deliveries within a short window merge into one message, so a burst of alerts is one turn.
- A daily cap per hook; deliveries past it are logged, not dropped silently.
- The URL is a secret: made and shown through a Slack form, like a repo secret, never through the model.
- The agent's function already serves a public route (`/slack/interactivity`). kiln avoided GitHub webhooks for their per-repo setup and lost deliveries; a sender that retries with an idempotency key covers the second.
- To settle when building: where hooks are stored (Blob, beside the secret labels, is the likely place) and whether a hook can carry a filter the screening model checks before a turn, as ambient channel messages are screened.
