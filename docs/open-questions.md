# Open questions

Unsettled problems and choices, with what is known so far. Move an item into the code and [decisions.md](decisions.md) once it's settled, and delete it here.

## Why a job report gets a new sandbox

The agent's Vercel Sandbox cost grows with its turns, not its work.
- **Usage:** sandboxes used about 1% of the CPU paid for.
- **No reuse:** from Nov 24 to Dec 1, 124 sessions a day, each with its own sandbox. In one three-hour window, 50 sandboxes were created, each for a different eve session, while that window's job reports went to about ten Slack threads. eve is meant to give a thread one session (AGENTS.md assumes so), and a report sends into the job's origin thread.
- **Ruled out:** the per-minute schedules (code only, no model turns) and ambient channel messages (too few).
- **Not yet checked:** the session's workflow run.
- **Why it matters beyond cost:** if each report starts a fresh session, the agent answers it without the thread's earlier context.

Cheap fixes, independent of the cause:
- `resources: { vcpus: 1 }` in `agent/sandbox/sandbox.ts`, which halves memory.
- A shorter `idleTimeoutMs` (eve's default is 5 minutes).

## Two turns at once in one thread

A scheduled task's firing and a job's report for the same news ran at the same time in one Slack thread: each read Slack history and the drive, found nothing done, and both posted the same message 19 seconds apart, edited the same files, and made the same schedule. eve runs one turn at a time per session, but a dynamic schedule's firing always starts a new session, even in a thread that has one ([field-notes.md](field-notes.md), eve), and separate sessions run independently. So a firing and anything else in its thread can overlap. `once` keys on `slack_post` stop the duplicate post; duplicate schedules and drive edits are not covered. Serializing them needs eve to deliver a firing into the thread's existing session, or to queue sessions that share an address.

## Continuing pull requests with different branches

A job continues one pull request, and in a project also every other repo's open pull request from the same branch name (`also-continues`). Pull requests that belong together but have different branch names, because separate jobs opened them, can't be continued by one job: that needs a branch per repo instead of one per job, through the labels, the worker, and pull request watching. Worth building once the agent hits it; until then it runs a job per pull request.

## Keeping secrets off job machines

A coding CLI can read every secret its job gets, and what it prints goes to the inference endpoint before masking can hide it. One printed an every-job MCP key from the command line while debugging. MCP keys are off the command line now, but still readable in the CLI's MCP settings file and the stdio server's environment. Repo secrets, production groups included, are in the CLI's environment. Masking keeps them out of Slack, GitHub, and the board, never out of the model's context, and rotating a key after each print doesn't scale.

- **A proxy on the machine doesn't help.** A machine is a VM where `user` has passwordless sudo ([field-notes.md](field-notes.md), boat.dev), so the CLI can read a local proxy's keys. That changes only if the CLI runs as a user without sudo, which takes away package installs and Docker.
- **boat's credential proxy does.** Its custom APIs keep the real value at boat; the machine gets a placeholder and a proxy URL, and boat swaps the value into the request's headers or query string. A placeholder the CLI prints is worthless outside boat and changes at every start. This fits every secret sent in a header to an HTTPS API whose client can be pointed at another URL: hosted MCP servers (url and headers in `kiln.config.yaml`), Revyl (`REVYL_BACKEND_URL`), likely the inference endpoint, and the worker's GitHub token. It doesn't fit database URLs, request-signing keys (AWS SigV4), or clients with a fixed host; those would stay in the environment, masked, unless the CLI loses sudo.
- **Shape:** a credential profile per boat environment (`kiln-<key>-<group>`, `kiln-none`) holding that group's header secrets, the every-job secrets, and the inference key, each environment naming its profile with `credentialProfileId`. The worker fills `${NAME}` and `${NAME_BASE_URL}` into the MCP settings as it does now, but from placeholders.
- **Blockers:** managing profiles needs `account.admin`, which kiln's boat key lacks; giving it one widens what a leaked key reaches, while setting profiles by hand covers only operator-set secrets, not ones set through Slack. The proxy switch is per account, so turning it on also gives the account's other machines placeholders for their AI keys.
- **Unchecked:** whether custom APIs reach kiln's environments, which pass secrets only (`passAgentsCredentials` false); whether all of Revyl's traffic goes through its backend URL; whether streamed responses (inference, MCP over HTTP) pass through the proxy; whether `PUT /environments/{id}` with only kiln's pass flags keeps an environment's other settings.
- **First test:** a throwaway profile holding the Revyl key as a custom API, a machine in `kiln-none` using it, and Revyl's MCP server run against the proxy URL with the placeholder, calling one tool.

## Pi jobs and rate limits

Pi runs on the same endpoint as Claude, but only Claude Code's output is read for a rate limit (`harnessRateLimit`), and the wait, the probe, and the hold on new jobs are built for Claude (`waiting for inference` in AGENTS.md). Pi retries a failed request a few times itself; past that, a rate-limited Pi job fails, and `retry_job` continues its kept session. Worth building once it happens: whether the endpoint's OpenAI side is limited separately from its Anthropic side decides whether a Pi limit should hold Claude jobs, and the probe would need an OpenAI model. Pi's error line on stderr (`piError`) is where a limit would show.

## Repo setup before a job runs

A job's machine starts with a fresh clone and nothing installed; the coding CLI installs dependencies and works out how to run the checks on its own. A setup step the worker runs before the CLI, from a file committed in each repo and kept current by jobs' own pull requests, would make that faster and visible. Deferred: the measurement says it would save little.

- **Measured** (2026-12-02, 168 runs over 7 days, `pnpm trajectories`): of the 44 Claude Code and Pi runs, whose shell calls block until done, 36 installed dependencies, a median 22 seconds each (most 119), about 1% of a median 18-minute run. Codex's runs can't be timed this way: its `exec` returns before the command ends. A repo's dependencies missing mid-run (a TypeScript import, a Prisma client) turned up in a handful of runs, and the CLI recovered each time.
- **What runs did lack was a tool, not a repo's dependencies:** 28 of 168 runs, across four repos, tried Python's Pillow to check an image and found it missing; one installed it. The house rules now say `uv run --no-project --with pillow`, which fetches it on a boat machine in about a second.
- **Where Capy keeps setup:** in its app, edited by people and the agent, or in a committed `.capy/setup.json`, which then wins and which the agent changes only through pull requests, testing each command on a machine first. Phases: `initialize` on a fresh clone, `refresh` when a restored checkout moves, `startup` services on every boot, named `commands` that never run on their own; snapshots of a finished setup boot in seconds.
- **Revisit** when a repo's setup takes minutes or fails often: measure again: `pnpm trajectories --days 7`, then time each install command in the Claude Code and Pi sessions, from its tool call's timestamp to its result's. The file's name is open (`.kiln/` is the job's scratch, excluded from git).

## Gateway left in production

Channel screening and voice-note transcription still call AI Gateway (see [field-notes.md](field-notes.md), eve). Screening could move to the inference endpoint. Transcription needs a model that takes audio, which an Anthropic-compatible endpoint doesn't serve.

## A subscription brain

The agent's model runs on the inference endpoint. Running it on a Claude subscription instead would mean headless Claude Code as the brain: Anthropic's terms allow a subscription only in Claude Code itself, not as the model inside eve. Not decided; check that eve is still the right host before reworking it. Codex through OpenCode is the other route, once its login can be lent to per-job machines.
