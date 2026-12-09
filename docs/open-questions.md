# Open questions

Unsettled problems and choices, with what is known so far. Move an item into the code and [decisions.md](decisions.md) once it's settled, and delete it here.

## Why a job report gets a new session

From Nov 24 to Dec 1, 124 Eve sessions a day were created — in one three-hour window, 50 sessions for reports going to about ten Slack threads — even though Eve is meant to give each thread one session (AGENTS.md assumes so) and a report sends into the job's origin thread.
- **Cost resolved:** swapping Vercel Sandbox (`$0.24/hr` + 30-day snapshots) for `ring0.run` `micro` VMs (`$0.009/hr` active, `$0/sec` hibernated after 1 minute idle) eliminated the runaway sandbox bill.
- **Ruled out:** the per-minute schedules (code only, no model turns) and ambient channel messages (too few).
- **Not yet checked:** the session's workflow run.
- **Why it still matters:** if each report starts a fresh session, the agent answers it without the thread's earlier context.

## A session's first sandbox call when ring0 has no room

When ring0 has no free node, creating a session's microVM returns `429 resource_exhausted`, and after about 15 seconds of retries the tool call that needed it fails ([field-notes.md](field-notes.md), ring0.run). The agent calls again by itself, at the cost of a failed call and a slower turn: 4 of 150 `bash` calls on the first evening on ring0, one session waiting almost 3 minutes. Every scheduled firing is a new session ([field-notes.md](field-notes.md), eve), so each one that runs a command needs a new microVM and can meet this.
- **Not decided:** retry longer inside the provider's `start()`, reuse one microVM across a schedule's firings, or move to a tier with reserved capacity.

## Two turns at once in one thread

A scheduled task's firing and a job's report for the same news ran at the same time in one Slack thread: each read Slack history and the drive, found nothing done, and both posted the same message 19 seconds apart, edited the same files, and made the same schedule. eve runs one turn at a time per session, but a dynamic schedule's firing always starts a new session, even in a thread that has one ([field-notes.md](field-notes.md), eve), and separate sessions run independently. So a firing and anything else in its thread can overlap. `once` keys on `slack_post` stop the duplicate post; duplicate schedules and drive edits are not covered. Serializing them needs eve to deliver a firing into the thread's existing session, or to queue sessions that share an address.

## Continuing pull requests with different branches

A job continues one pull request, and in a project also every other repo's open pull request from the same branch name (`also-continues`). Pull requests that belong together but have different branch names, because separate jobs opened them, can't be continued by one job: that needs a branch per repo instead of one per job, through the labels, the worker, and pull request watching. Worth building once the agent hits it; until then it runs a job per pull request.

## Keeping secrets off job machines

A coding CLI can read every secret its job gets, and what it prints goes to the inference endpoint before masking can hide it. One printed an every-job MCP key from the command line while debugging. MCP keys are off the command line now, but still readable in the CLI's MCP settings file and the stdio server's environment. Repo secrets, production groups included, are in the CLI's environment. Masking keeps them out of Slack, GitHub, and the board, never out of the model's context, and rotating a key after each print doesn't scale.

- **A proxy on the machine doesn't help.** kiln gives `user` passwordless sudo on a job's machine ([field-notes.md](field-notes.md), ring0.run), so the CLI can read a local proxy's keys. That changes only if the CLI runs as a user without sudo, which takes away package installs and Docker.
- **A proxy outside the machine does.** ring0's Safe YOLO egress proxy already keeps the agent's GitHub token out of its session sandbox: the sandbox's network policy names `api.github.com` and `github.com`, the sandbox holds only a placeholder, and the proxy puts the real value into the request's `Authorization` header on its way out (`agent/sandbox/sandbox.ts`; [field-notes.md](field-notes.md), ring0.run). A placeholder the CLI prints is worthless off the machine. Clients need no other URL: the proxy matches by domain and installs its CA in the guest. This fits every secret sent in a header to an HTTPS host: hosted MCP servers (url and headers in `kiln.config.yaml`), Revyl, the inference endpoint, and the worker's GitHub token. It doesn't fit database URLs, request-signing keys (AWS SigV4), or anything that isn't HTTPS; those would stay in the environment, masked, unless the CLI loses sudo.
- **Job machines don't use it yet.** Each job machine is created with a network policy of its own (`MACHINE_NETWORK` in `lib/machines.ts`) that names no credentials.
- **To work out:** where the value comes from. The agent's sandbox passes its token in the policy as `secret_ref` at create, which needs the value in hand; kiln never reads a repo secret back, so it would have to reference a secret ring0 keeps (`secret:<VAULT_NAME>`, which enforces each secret's `allowed_domains`), saved there by the Slack form instead of, or beside, the group's environment. Each secret would need the hosts it may reach, which only the person who made it knows. And a credential the proxy adds for a host serves every process on the machine, the CLI included: it keeps the value out of the CLI's reach and context, not the use of it.
- **Unchecked:** whether streamed responses (inference, MCP over HTTP) pass through the proxy unchanged; whether all of Revyl's traffic goes to its backend host (`REVYL_BACKEND_URL`).
- **First test:** a throwaway machine whose network policy carries the Revyl key for Revyl's host, and Revyl's MCP server run with the placeholder, calling one tool.

## Pi jobs and rate limits

Pi runs on the same endpoint as Claude, but only Claude Code's output is read for a rate limit (`harnessRateLimit`), and the wait, the probe, and the hold on new jobs are built for Claude (`waiting for inference` in AGENTS.md). Pi retries a failed request a few times itself; past that, a rate-limited Pi job fails, and `retry_job` continues its kept session. Worth building once it happens: whether the endpoint's OpenAI side is limited separately from its Anthropic side decides whether a Pi limit should hold Claude jobs, and the probe would need an OpenAI model. Pi's error line on stderr (`piError`) is where a limit would show.

## Repo setup before a job runs

A job's machine starts with a fresh clone and nothing installed; the coding CLI installs dependencies and works out how to run the checks on its own. A setup step the worker runs before the CLI, from a file committed in each repo and kept current by jobs' own pull requests, would make that faster and visible. Deferred: the measurement says it would save little.

- **Measured** (2026-12-02, 168 runs over 7 days, `pnpm trajectories`): of the 44 Claude Code and Pi runs, whose shell calls block until done, 36 installed dependencies, a median 22 seconds each (most 119), about 1% of a median 18-minute run. Codex's runs can't be timed this way: its `exec` returns before the command ends. A repo's dependencies missing mid-run (a TypeScript import, a Prisma client) turned up in a handful of runs, and the CLI recovered each time.
- **What runs did lack was a tool, not a repo's dependencies:** 28 of 168 runs, across four repos, tried Python's Pillow to check an image and found it missing; one installed it. The house rules now say `uv run --no-project --with pillow`, which fetches it.
- **Where Capy keeps setup:** in its app, edited by people and the agent, or in a committed `.capy/setup.json`, which then wins and which the agent changes only through pull requests, testing each command on a machine first. Phases: `initialize` on a fresh clone, `refresh` when a restored checkout moves, `startup` services on every boot, named `commands` that never run on their own; snapshots of a finished setup boot in seconds.
- **Revisit** when a repo's setup takes minutes or fails often: measure again: `pnpm trajectories --days 7`, then time each install command in the Claude Code and Pi sessions, from its tool call's timestamp to its result's. The file's name is open (`.kiln/` is the job's scratch, excluded from git).

## Tools preinstalled on job machines

A fresh job machine takes about 95 seconds before its worker is ready, longer when its disk is busy, most of it the start script installing what the image doesn't carry: GitHub's CLI, ripgrep, zip, unzip, Chrome, agent-browser, the pinned Claude Code and uv, and Pi on a Pi machine (`startScript` in `lib/machines.ts`). Each install is skipped when its tool is already there, so a machine created from a snapshot or template that holds them would start in the time the rest takes: fetching kiln and its dependencies. kiln's session sandboxes already boot from template snapshots built during `eve build` (`lib/ring0-sandbox.ts`; [decisions.md](decisions.md), The agent's sandbox).
- **Not decided:** what builds the job template and when (at deploy, as `eve build` does for the session template, or on a schedule), and how its pins stay current: `CLAUDE_CODE_VERSION`, `UV_VERSION`, and `PI_VERSION` in `lib/config.ts` change with a commit. The start script's checks install a pin the template lacks, so a stale template costs time, never correctness.

## Kept work on a machine that can't start again

Kept work lives on one machine, and three things end it before its job continues. A wake whose setup fails (a download that doesn't answer after its retries) counts as a failed start, and the machine is deleted with the work on it. A machine ring0 stopped at its deadline is deleted, though a stopped machine keeps its disk, which holds the clone and the CLI's session, and can boot again. And a machine whose wake ring0 keeps refusing for a reason other than room stays hibernated with its job ready, logged each minute (`machines.launch_failed`), until someone retries the job with `fresh`.
- **Not decided:** whether a failed setup on a machine holding work should be tried again on that machine before it is replaced, whether a stopped machine holding work should be woken instead of deleted, and how long a refused wake is tried before the job starts over.

## Jobs waiting for room

When ring0 has no room for a machine, the jobs stay ready and start on a later minute (`machines.capacity_refused`). Nobody is told: a job's thread shows it started and nothing more until a machine comes up. A held board token and a rate-limited endpoint each tell the asker once, in a DM edited when it is over (`TokenNotices`, `InferenceNotices`).
- **Not decided:** whether a wait for room gets the same notice, and after how many minutes: most waits end within a few.

## Deeper durable work (Levels 2 and 3)

Level 1 — native job `needs` dependencies, durable `work` items on Board, and moving static job spec fields out of Board's 16 labels — ships first so real usage shows whether heavier machinery is worth its weight. Two further levels are left unbuilt until usage asks for them:

- **Level 2 — structured worker handoffs:** Today a completed job's machine is deleted at once and a failed job's after 3 days (`keptMachineDays`), leaving only its Slack report (clipped to 6,000 chars, under 400 words by instruction) and git diff for follow-up runs. Having coding CLIs write a concise `.kiln/handoff.md` (decisions made, files touched, open edge cases, verification state) alongside `.kiln/pr.md` — attached to the job and synced into its work item — would let follow-up jobs and post-expiry retries start warm without keeping machines forever. Revisit if follow-up jobs repeatedly re-discover context from earlier passes.
- **Level 3 — dedicated queryable work store (Postgres / SQLite service, or Board's `postgres()` backend):** Vercel's hosted Board (0.71.0) now indexes text (3+ chars) and mentions across channels, but still has no parent/child epic rollups, no rich cross-item queries without text/mentions (such as "everything blocked on a person vs. CI vs. another PR"), and `resolveJobId`/`resolveWorkId` page through `state: "all"` linearly. Moving the durable work graph to a real database (or self-hosted `postgres()` Board) would unlock operator Kanban views, indexed queries, and atomic multi-entity updates (which also helps with concurrent turns in one thread). Revisit only if Level 1's Board `work` channel hits query, scale, or multi-turn contention limits in practice.

## A job that outgrew its machine

A job that ran out of memory can't be retried on a larger machine: its size is fixed when it is posted, so the agent starts a new job, under a new reference, and the first job's kept work is left behind. Changing the size on a `fresh` retry would keep the reference and thread; it needs the size to be editable after posting. And kiln learns that a repo needs `medium` only when a job on it fails: the worker counts kills, not how close a run came. Recording each run's peak memory in its trajectory would let a size be chosen from use instead.

## Gateway left in production

Channel screening and voice-note transcription still call AI Gateway (see [field-notes.md](field-notes.md), eve). Screening could move to the inference endpoint. Transcription needs a model that takes audio, which an Anthropic-compatible endpoint doesn't serve.

## A subscription brain

The agent's model runs on the inference endpoint. Running it on a Claude subscription instead would mean headless Claude Code as the brain: Anthropic's terms allow a subscription only in Claude Code itself, not as the model inside eve. Not decided; check that eve is still the right host before reworking it. Codex through OpenCode is the other route, once its login can be lent to per-job machines.
