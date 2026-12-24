# kiln

kiln runs an AI teammate in Slack. It thinks through ideas with you, keeps one drive of notes and files across every channel and DM, and hands work on your repos to coding agents running on your own inference endpoint. You name it; out of the box it is eve.

```
Slack ──> agent (eve on Vercel) ──start_job──> Vercel Board "jobs" <──claim── one ring0.run microVM per job
  ^          drive, skills, tools   │                 │                         Claude Code on your endpoint     
  │                                 └─ launches ──────┼───────────────────────> one group of the repo's secrets, or none
  │                                                   │ report=pending          clone, run, push, draft PR, files
  └───── job-reports schedule, every minute ──────────┘                         hibernated while paused, deleted when done
```

- **The agent** is an [eve](https://vercel.com/docs/eve) agent hosted either on Vercel or self-hosted on a [ring0.run](https://ring0.run) microVM (`pnpm run deploy:ring0`) with Wake-on-HTTP and automatic timer wake-sync. It hears Slack, decides when to speak, react, or start a job, and follows the jobs it starts.
- **Jobs** are tasks on a [Vercel Board](https://vercel.com/docs/board) — or, when self-hosted on ring0, kiln's local SQLite `@vercel/board` HTTP server (`scripts/board-server.ts`) — (`jobs` channel): the title, brief, and static job spec in the text, runtime state in labels, and optional dependencies (`depends_on`) via Board's native `needs` DAG so queued jobs wait for prerequisites and start automatically with their outcomes.
- **Work items** are durable efforts on the same board (`work` channel) for multi-step or multi-PR work that outlives a single job or Slack thread: goal, decisions, next step, blockers, dependencies on other work items, linked jobs and pull requests, and a timeline updated automatically as jobs start, settle, and merge.
- **Swarms** fan out ambitious multi-unit objectives across multiple parallel workers (`swarms` channel) with an interactive Slack Block Kit approval card (`Run pilot`, `Approve all`, `Customize`, `Decline`), cheap default swarm workers (`deepseek/deepseek-v4.1-flash-1214` on Pi), blind cross-model verification (`sonnet` on Claude), budget/concurrency/memory caps, failure circuit breakers, Ring0 capacity hold resilience, and coalesced progress digests. Proposals never launch machines until a human clicks approve in Slack.
- **Workers** run on [ring0.run](https://ring0.run) microVMs, one per job, launched by the agent when it starts the job and deleted when the job settles, or hibernated with the work on them while it is paused. A hibernated machine costs nothing; with no jobs running, nothing is billed. A worker claims its job, runs the coding CLI headless in a fresh clone, pushes a branch and opens a draft PR for a change, attaches any files the CLI saved, and settles the job.
- **Repo secrets** live in three groups per repo or project, by how far they reach: staging, production-read, production-write, each a ring0 environment. A job gets one group's secrets, or none by default. People set them through a Slack form the agent never sees, and the same save can also copy one into GitHub Actions secrets for deploy workflows.
- **Reports** come back through the board. Within a minute of a job settling, the agent's schedule saves the worker's files in its drive and hands the result to the agent in the Slack thread that asked, as the person who asked, so the agent can schedule a check-back from it. The agent relays the result and shares a file only when someone needs to see it.
- **Pull request updates** come back too. Another schedule watches the pull requests jobs opened and tells the job's thread, once, when CI fails, a merge conflict appears, a person reviews or comments, or the pull request closes without merging. The agent decides whether anyone needs to hear it. Passing CI and merges stay quiet (`pullRequestEvents` in `lib/config.ts`): each update costs the agent a turn.
- **The wish list** is where the agent reports limitations it runs into in kiln or eve itself: a task per wish in the board's `wishes` channel, for whoever builds kiln to review (`vb read wishes`). Complete a wish when it is built, or fail it with the reason it won't be.

## What the agent does in Slack

| | |
|---|---|
| Hears | DMs, @mentions (typed into a canvas, too), its name, replies in threads it is part of, and other messages in channels it is in. A cheap decision model screens out what clearly needs nothing from it; the agent judges the rest and usually stays quiet. A message that starts with `aside:` never reaches it. |
| Sees | The channel's name, the channel's recent messages when a new thread starts, each thread's earlier replies, sender names, attached files, and its drive's `AGENTS.md`. |
| Says | Thread replies, top-level posts, new threads, Block Kit, emoji reactions, and files. Approvals and questions appear as buttons. |
| Does | Starts, lists, inspects, steers, chains (`depends_on`), cancels, and answers jobs. Tracks multi-PR efforts as durable work items (`start_work`, `list_work`, `work_details`, `update_work`). Takes inbound webhooks, so alerts and CI can reach it. Looks at the job machines on ring0 and reads their worker logs, to see why a job isn't starting. Schedules tasks for later or on a repeat ("every weekday at 9am Eastern", "merge it once CI is green"), which come back to it in the thread. Keeps Slack canvases: makes them as channel tabs, reads them, and rewrites or edits them. Reports limitations to the wish list. Asks for repo secrets with a button and a private form. Searches the web. Runs code in its own sandbox. Explains how kiln works, from its `kiln` skill. |

## The drive

The drive is kiln's memory for the agent: a folder of files it organizes however it likes, in a private Vercel Blob store under `kiln/drive/`. It is kiln's own, not eve's, so it survives a move off eve. A deployment can add a memory service as an everywhere connection (below); the drive's `AGENTS.md` then says what goes where.

- **`AGENTS.md`** is the agent's whole standing prompt, sent as its system prompt every turn (up to 24,000 characters): who it is, how it talks and when it speaks, how it runs jobs, what it can do, the people it works with, and standing decisions. kiln keeps no other prompt in code. It is always there and can't be removed, moved, or renamed. The agent edits it a line at a time with `drive_edit`, and changes its rules only when someone asks it to; you can edit it too, in the Blob store. Every change keeps the previous version in `.history/`. kiln writes the starter version ([lib/agents-starter.ts](lib/agents-starter.ts)) only when the drive has none, and falls back to it if the drive can't be read (`drive.prompt_failed` in the logs).
- **Everything else** the agent reads when it looks, with `drive_list`, `drive_search`, and `drive_read`. There is no required structure.
- It reads what it keeps on a topic before working on it, and writes what is worth keeping before it ends a turn. It can search the drive, save Slack attachments into it, and post files from it.

## Jobs and models

- **change** jobs commit to a branch named for the GitHub account that pushes it and a few words of the job's title, such as `octocat/add-a-christmas-theme`, push it, and open a draft PR. Given an open pull request, a change job adds its commits to that pull request's branch instead, so the same pull request stays open. Or it stacks on one: its branch starts from that pull request's branch and its own draft PR targets it, showing only its own commits, for work that needs changes still in review. When the pull request below merges, kiln retargets the stacked one to the base branch and has GitHub merge the base branch into it: two API calls, no model, nothing force-pushed. Only a conflict needs a job. If it merges before the stacked job's own pull request opens, the job moves its commits onto the base branch and targets that instead. Workers never merge; the agent can, with `gh`, when you ask it to.
- **Projects** group repos that change together, such as an app and its hosted service. A job on a project clones all of its repos side by side, works across them, and opens a draft PR in each repo it changed. Projects, like repos, have their own defaults, MCP servers, and secrets.
- **Connections:** a hosted MCP server marked `agent: { everywhere: true }` in `kiln.config.yaml` is the agent's own, so it can look things up (an error in Sentry, say, or a memory service) without starting a job: one connection named for the server in every conversation, listed on no project, never a job's. Its secrets are variables on the agent's Vercel project, named `MCP_...` so a config can't send kiln's own credentials anywhere; kiln adds them to each call and the model never sees them. A server with a production-write secret (`MCP_PROD_WRITE_...`) asks a person in Slack before every call ([lib/agent-connections.ts](lib/agent-connections.ts)). A project's server can't also be the agent's: kiln writes a project's secrets to ring0 and can't read them back.
- **Servers every job gets:** one marked `jobs: { everywhere: true }` goes to every job on every project, projects added later included, whatever secrets the job has, and no project lists it. Its secrets are `MCP_...` variables on the agent's Vercel project too, set once. For tools every job may use, such as a device cloud for testing apps; a key that reaches production stays a project's secret.
- **investigate** jobs report findings and change nothing.
- **Files go both ways.** Drop a file in Slack and the agent keeps it in its drive, works on it in its sandbox (ImageMagick, zip, Python), or hands it to a job: the worker finds it in `.kiln/inputs/`, and it lands in the repo only where the brief says. Files a job's CLI saves in `.kiln/artifacts/`, such as screenshots, come back posted in the Slack thread and saved in the drive under `jobs/<id>/`. They ride on the job's Board task as attachments, never signed URLs, and workers never get drive access. Up to 10 files of 25 MB each way.
- **Questions:** a CLI that needs a person ends with `QUESTION: ...`. The worker blocks the job and its work stays on its machine, which is hibernated; the agent asks in the thread, passes the answer back, and the machine wakes with the same Claude Code session, answer in hand. Nothing unfinished is pushed.
- **Rate limits:** when the inference endpoint runs out, a job pauses instead of failing, its work kept on its hibernated machine, and no new Claude job starts. The agent checks the endpoint when the limit says it resets and continues every paused job once it answers. Each asker gets one DM about it, updated when it's over. A job that waits a day fails, its work still kept.
- **Kept work:** a job that fails after 10 minutes of work keeps its machine, hibernated, for 3 days. `retry_job` continues it in the same session, or starts over with `fresh`.
- **Secrets:** a job whose group lacks a secret it needs, a credential the CLI asks for by name with `SECRET: NAME`, pauses. The agent posts a button for it, and saving the value in the private form starts the job again on a new machine that has it, from its brief and thread. A value a job prints becomes `[NAME hidden]` before it leaves the machine.

Say the model in Slack, or don't:

| You say | The job runs on |
|---|---|
| "add a christmas theme to the website" | a change: the repo's default, else `claude opus/high`, the implementer |
| "figure out why CI is slow" | an investigation: the repo's default, else `claude sonnet/high`, the researcher |
| "opus at max effort" | `claude opus/max` |
| "deepseek v4.1 flash" | `pi deepseek/deepseek-v4.1-flash-1214/high` (via OpenAI Chat Completions on your inference endpoint) |
| "opencode with openai/gpt-6-luna-fast" | nothing: the agent says opencode is off and offers Claude, GPT, or DeepSeek models |

**Everything runs on your inference endpoint.** Set `INFERENCE_BASE_URL` and `INFERENCE_API_KEY` to the endpoint that serves the agent and its workers. The agent defaults to Gemini 4 Neon at extra-high reasoning via OpenAI Responses; GPT overrides use Responses too, and selecting a Claude model uses Anthropic Messages instead. `enabledHarnesses` in [lib/config.ts](lib/config.ts) lists the coding CLIs workers may use: Claude Code, and [Pi](https://pi.dev) for OpenAI Responses models (`gpt-6.2-sol`, `gpt-6.3-astra`) and OpenAI Chat Completions models (`deepseek/deepseek-v4.1-flash-1214`, plus optional custom entries in `kiln.config.yaml`'s `models`) served at the same host's `/v1`. Pi runs `gpt-6.2-sol` by default for individual jobs and `deepseek/deepseek-v4.1-flash-1214` by default for swarm workers, at high effort for changes and medium for investigations, with the endpoint's key. OpenCode is built in but switched off. When `INFERENCE_BASE_URL` is configured, ambient channel screening (`KILN_AMBIENT_MODEL`, default `gemini-3.1-flash-lite`) and voice-note transcription (`KILN_TRANSCRIPTION_MODEL`, default `gemini-3.1-flash-lite` via `/v1beta`) also run through your inference endpoint rather than Vercel AI Gateway. Without an endpoint, as in local development, the agent, ambient screening, and transcription fall back to AI Gateway (`KILN_MODEL`) and no job can start. Evals always run on the endpoint: `pnpm eval` blocks AI Gateway and refuses to start without it. An endpoint that spreads requests over several accounts works: a web search is encrypted for the account that ran it, so when a later turn reaches another account and the endpoint refuses it, the agent sends the turn again with its earlier searches as their queries, titles, and links, and its replies' search citations dropped ([agent/lib/search-history.ts](agent/lib/search-history.ts)).


What you ask for wins over the repo's defaults for that kind of job, which win over the global ones. Once a job starts, its harness and model are fixed.


## Configure it

| To change | Edit | Then |
|---|---|---|
| The agent's name | `name` in `kiln.config.yaml` (default `eve`), its Slack app, and the first line of its `AGENTS.md` | `pnpm run deploy`, then update `AGENTS.md`; the drive keeps its files |
| Repos, projects, their default models, machine size (`machine`), and their MCP servers; Claude jobs' prompt cache TTL (`promptCacheTtl`, default `5m`) | `kiln.config.yaml`, gitignored; copy [kiln.config.example.yaml](kiln.config.example.yaml) | `pnpm run deploy` |
| Global default models | `defaultSelection` in [lib/config.ts](lib/config.ts) | `pnpm run deploy` |
| How many jobs run at once, across every harness, and the size of a job's machine when nothing names one | `maxRunningJobs` and `defaultMachine` in [lib/config.ts](lib/config.ts) | `pnpm run deploy` |
| The agent's identity, rules, and what it knows about people | `AGENTS.md` in its drive (Blob, `kiln/drive/`); the starter for a new drive is [lib/agents-starter.ts](lib/agents-starter.ts) | nothing: read fresh every turn |
| The agent's skills | [agent/skills/](agent/skills) | `pnpm run deploy` |
| The workers' house rules | [worker/instructions.md](worker/instructions.md) | `pnpm run deploy` |
| The workers' skills | [skills/workers/](skills/workers) | `pnpm run deploy` |
| Worker credentials | `WORKER_*` on the Vercel project; see [docs/workers.md](docs/workers.md) | `pnpm run deploy` |
| A repo's secrets | Ask the agent in Slack, naming the group | nothing: the next job with that group gets them |

`pnpm run deploy` deploys the agent and pins the code job machines download to the same commit, so commit and push first. It also checks `kiln.config.yaml` and sends it to the Vercel project as `KILN_CONFIG`; a broken file stops the deploy before anything changes. It uploads what a push would: `.vercelignore` is a link to `.gitignore`, so no file git ignores (`.env`, `notes.local.md`) is uploaded.

Third-party skills are vendored unmodified under their own licenses; [skills/vendor.json](skills/vendor.json) records each one's source, hash, and license, and [skills/LICENSES/](skills/LICENSES) holds the texts. A skill for one repo belongs in that repo's `.claude/skills/`.

## Set it up

1. **Agent.** `pnpm install`, then `pnpm exec eve link`. Use Vercel Pro: the report schedule runs every minute, and Hobby allows one run per 15 minutes.
2. **Storage.** `pnpm exec eve integration setup file-memory`. It provisions the private Blob store the drive lives in (`EVE_MEMORY_BLOB_STORE_ID`); kiln uses the store, not eve's memory.
3. **Board.** A team's default grants let every project read, post, and label. If yours were narrowed: `pnpm exec vb grants create --project <project> --environment production --can 'jobs=read,post,label;work=read,post,label'`.
4. **Slack.** Create the app from the manifest in [docs/slack.md](docs/slack.md), then set `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET` on the Vercel project.
5. **Repos.** `cp kiln.config.example.yaml kiln.config.yaml` and list your repos. kiln ships naming none, and the file is gitignored.
6. **Workers.** Set the worker credentials on the Vercel project; job machines use the same `RING0_API_KEY` as the agent's sandboxes. See [docs/workers.md](docs/workers.md#set-up).
7. **Deploy.** Commit, push, and `pnpm run deploy`.

### Self-hosting on ring0.run (no Vercel hosting or Board required)

To run kiln completely off Vercel hosting, Vercel Board, Vercel Schedules, and AI Gateway (keeping only Vercel Blob via `BLOB_READ_WRITE_TOKEN` for durable drive, hooks, secret labels, and trajectories):

```sh
pnpm run deploy:ring0 --tailscale-allow <inference-tailnet-ip>/32
```

`deploy:ring0` provisions a private Ring0 VLAN (`kiln` by default, with optional host-side Tailscale peering to reach a private inference endpoint), creates or updates a persistent `kiln-host` microVM with Ring0 Wake-on-HTTP (`inbound: open`, `idle_hibernate_secs: 180`, `hard_ttl_secs: 0`), builds the Eve Node server, and installs two systemd services: `kiln-board.service` (SQLite `@vercel/board` HTTP server on port 4100 with distinct 256-bit agent and worker bearer tokens) and `kiln-agent.service` (Eve on port 3000 with file-backed dynamic schedules and adaptive `/run/ring0/next-wake` timer sync). Worker microVMs join the same private VLAN (`KILN_WORKER_VLAN`), so both agent and workers reach the local Board and Tailscale-peered inference endpoint privately while the agent hibernates to `$0/sec` when idle and wakes automatically on Slack events, webhooks, and due schedules.

| Agent setting | Default | |
|---|---|---|
| `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` | required | The Slack app's credentials, or `SLACK_CONNECTOR` for a Vercel Connect connector. |
| `INFERENCE_BASE_URL`, `INFERENCE_API_KEY` | unset | Your inference endpoint, with or without `/v1`: the agent's model, ambient screening, voice transcription, and every Claude Code and Pi job run on it, up to `maxRunningJobs` jobs at once. Responses uses a bearer token; Messages uses `x-api-key`; Gemini `/v1beta` uses `x-goog-api-key`. Required for jobs; set both or neither. |
| `KILN_MODEL` | `google/gemini-4-neon` | The agent's own model: an AI Gateway ID, or on your inference endpoint its model ID (default `gemini-4-neon-xhigh`). No key is needed on Vercel for AI Gateway. |
| `KILN_REASONING` | `xhigh` | Its reasoning level: `low`, `medium`, `high`, or `xhigh`. |
| `KILN_AMBIENT_MODEL` | `gemini-3.1-flash-lite` | Model on `INFERENCE_BASE_URL` used to screen ambient channel messages. |
| `KILN_TRANSCRIPTION_MODEL` | `gemini-3.1-flash-lite` (endpoint) / `openai/gpt-4o-mini-transcribe` (Gateway) | Model used to transcribe voice notes: routed through Gemini `/v1beta` on `INFERENCE_BASE_URL` when configured, else AI Gateway. |
| `BLOB_READ_WRITE_TOKEN` | unset | Direct Vercel Blob read-write token for self-hosted deployments off Vercel (replaces `EVE_MEMORY_BLOB_STORE_ID` + Vercel OIDC). |
| `KILN_PUBLIC_URL` / `KILN_PUBLIC_HOST` | `VERCEL_PROJECT_PRODUCTION_URL` | Public HTTPS origin used for inbound webhook URLs (e.g. `https://<sandbox>-3000.on.ring0.run`). |
| `KILN_SCHEDULES_FILE` / `KILN_DATA_DIR` | unset | Enables disk-backed Eve dynamic schedules (`lib/local-schedules.ts`) and `/run/ring0/next-wake` timer sync when self-hosting off Vercel. |
| `KILN_WORKER_VLAN` | unset | Ring0 private VLAN slug or ID attached to worker microVMs (for private Board and Tailscale-peered inference access). |
| `RING0_API_KEY` | required on Vercel | API key for ring0.run: the agent's microVM sandboxes (needed both at `eve build` time to cache the template snapshot and at runtime), and the job machines and the environments that hold repo secrets. Off Vercel without it, eve uses local Docker or just-bash and no job can start. `RING0_API_URL` overrides the API's address. |
| `KILN_GH_TOKEN` | `WORKER_GH_TOKEN` | The agent's GitHub token, for `gh` and `git` in its sandbox (PRs, CI, merging; injected at ring0's Safe YOLO egress proxy so it never enters the microVM) and for watching job pull requests. See [docs/workers.md](docs/workers.md#github-credentials) for its permissions. |
| `WORKER_*` | required for jobs | The workers' credentials, passed to each machine without the prefix (`WORKER_BOARD_URL` removes the need for `WORKER_VERCEL_ORG_ID`). See [docs/workers.md](docs/workers.md). |
| `KILN_WORKER_CODE` | written by `pnpm run deploy` / `deploy:ring0` | The kiln commit job machines run. |
| `KILN_SECRET_ADMINS` | anyone | Slack user IDs, comma-separated, allowed to set repo secrets. Unset, anyone in the workspace can. |

## Operate it

```sh
pnpm workers:status              # every job machine: harness, size, state, age, job
pnpm workers:logs <job id>       # a running job machine's worker log, by job or machine ID
pnpm trajectories --days 7 --repo <key>   # download job trajectories (the CLIs' sessions) into trajectories/
pnpm sandboxes                   # the agent's ring0.run sandboxes and templates; prune deletes stale ones
pnpm exec vb tasks jobs --state all
pnpm exec vb tasks work --state all
pnpm exec vb read <job id>       # a job's brief, progress, report, and files
pnpm exec vb inspect             # the board's UI, served from your machine
```

## Trust

- Anyone in the Slack workspace can talk to the agent and start jobs, and it has one drive for everyone. Restrict senders in `agent/channels/slack.ts` if the workspace stops being private.
- Other people's messages reach the model as conversation, and its instructions say so. That is a soft boundary.
- Coding CLIs run with permission prompts off, alone on their job's machine, without the worker's GitHub or Board credentials. Protect each repo's default branch: workers push only `<login>/*` branches, `<login>` being the account behind their `GH_TOKEN`, and never one that existed before their job, except an open pull request's branch that a job was asked to continue, which they push to without force.
- A job's machine has one group of its own repo's secrets, or none, and none of another repo's or group's, and none of your ring0, GitHub, or agent logins. The coding CLI can read the secrets it was given; that is what they are for.
- Secret values go from a Slack form to ring0, and kiln never reads one back. They never reach the agent's model, its logs, or the board. A worker hides them as `[NAME hidden]` in everything a job posts or keeps, and never pushes a commit that holds one. Anyone in the workspace can set them until `KILN_SECRET_ADMINS` lists who may.
- Every run's trajectory (the coding CLI's sessions and output, with secret values hidden) is kept without expiry in the agent's private Blob store, for the operator's analysis. It holds the repo's code and the whole conversation. A machine uploads it through a URL that can write that one file and nothing else.

## Develop it

```sh
pnpm check        # biome, tsc, vitest; no network or keys needed
pnpm build        # eve build
pnpm dev          # the agent locally, in eve's terminal UI
pnpm eval         # the agent's real model on scripted conversations, on the inference endpoint (.env.local)
```

| Path | What it is |
|---|---|
| `agent/` | The eve agent: instructions, Slack channel, tools, skills, the report schedule |
| `lib/` | Shared by agent and workers: config, the job contract, Board operations |
| `worker/` | The worker: claim loop, one job's run, harness adapters, skill sync, house rules |
| `skills/workers/` | Skills installed into every worker's coding CLIs |
| `scripts/deploy.ts` | Deploys the agent and pins the job machines' code to the same commit |
| `scripts/workers.ts` | Shows the job machines and their logs (the agent has the same view: `list_machines`, `machine_log`) |
| `evals/`, `test/` | Model evals and the test suite |
| `docs/` | Slack and worker setup; the [decisions](docs/decisions.md) kiln rests on, [field notes](docs/field-notes.md) on the services it runs on, [open questions](docs/open-questions.md), and the [plan](docs/plan.md) of work decided and not yet built |

## Limits

- Board is experimental; its API and limits may change.
- A job's result reaches Slack within a minute of settling.
- A job waits about 95 seconds for a fresh machine before it starts, while its start script installs the tools and CLIs kiln pins. A Pi job also installs the Pi release kiln pins, unless the image carries it.
- Up to 50 jobs run in parallel across Claude and Pi (`maxRunningJobs`), bounded by Ring0 capacity and swarm budget caps. OpenCode is off (`enabledHarnesses`).
- A job's model never changes after it starts.
- Reactions on the agent's messages don't reach it.
- One repo or project per job. A project's repos are cloned side by side; each one the job changes gets its own draft PR.
