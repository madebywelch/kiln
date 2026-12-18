# Workers

Every job runs on its own ring0.run microVM: `small` (2 vCPU, 4 GiB) unless the job or its project asks for `medium` (4 vCPU, 8 GiB); see "Machine size". The agent launches the machine when it starts the job and deletes it once the job settles, unless the job's work is kept: then it hibernates the machine and wakes it when the job is ready again (see "Kept work"). A hibernated machine costs nothing. With no jobs running, nothing is billed.

Workers run Claude Code or Pi on the deployment's inference endpoint (`INFERENCE_BASE_URL` and `INFERENCE_API_KEY`). `enabledHarnesses` in `lib/config.ts` lists the coding CLIs they may use: Claude Code and Pi. OpenCode, for AI Gateway models, is built in and switched off. A job for a harness that is off fails at once with that reason.

## A machine's life

1. **Launch.** `start_job` posts the job and asks ring0 for a machine right away, booting from the `kiln-worker` custom ring0 template (`lib/worker-template.ts`; falls back to stock `ubuntu-24.04` if not yet built or if `KILN_WORKER_TEMPLATE=""`). A schedule on the agent checks every minute as well, so a launch that failed is retried. The machine is named `kiln-job-<harness>-<job id>` (`machineName`). Every create makes a new microVM, whatever its name, so the name carries the job: when two launches of one job make two machines, the earliest is the job's and the later one is deleted. The machine is created in the ring0 environment of the job's secret group, so it gets that group's secrets and no other's; a job with `secrets: "none"` gets no environment, while a job requesting a non-`none` group whose ring0 environment is empty or missing fails fast rather than launching without secrets.
2. **Setup**, a few seconds when booting from the `kiln-worker` custom template (built with `pnpm run worker:template` and kept current asynchronously during `pnpm run build`), or about two minutes on a stock image. The agent writes the worker's settings file (`~/.kiln/worker.json`, mode 600) and a start script (`startScript`) to the machine through ring0's file API, and runs the script in a systemd scope of its own (`START_COMMAND`; see "Machine size"). As root, it creates the `user` account the worker and the CLI run as (home `/home/user`, passwordless sudo, in the `docker` group), installs anything the image lacks (GitHub's CLI, ripgrep, zip, unzip, Chrome, agent-browser), and starts Docker. Packages install with dpkg's syncs and man-db's index update off: both wait on the disk, and a machine whose setup fails is thrown away anyway. Then, as `user`, it verifies or installs the Claude Code and uv releases kiln pins (`CLAUDE_CODE_VERSION`, `UV_VERSION`), downloads kiln at the commit the agent was deployed from, installs the worker's dependencies with `pnpm` (`--prefer-offline` against the pre-warmed store), on a Pi machine verifies or installs the Pi release kiln pins (see "Pi"), and starts the worker. Each tool's install is skipped when the pinned release is already there. A command that fails leaves its text in `~/.kiln/setup-failed`. The worker starts once per start of the machine: the agent first makes a marker folder on it (`/run/kiln-started-<generation>`, named for ring0's count of the machine's starts), so two launches at once, two checks waking one machine, or a launch and the next minute's check, start one worker. The folder is in memory: hibernation keeps it, and a machine that boots from its disk starts without it, so it gets a worker whatever ring0 counts the start as. The worker reads its settings file into its environment and deletes it.
3. **The job.** The worker claims its job by ID, with a 5-minute lease it renews every 100 seconds. It replies "Started by claude: claude opus/high on owner/repo." in the job's thread. On a resumed machine it continues the kept work (see "Kept work"); otherwise it clones the repo and creates the job's branch from the base branch, or from that branch on the remote if an earlier run of the job pushed it. The branch is `<login>/<title>`: the GitHub account behind `GH_TOKEN`, then the title's first words, up to 40 characters. When that name is already a branch on the remote, the job's reference is added (`octocat/add-snow-b799fe5c`), since the worker force-pushes its branch. The first run labels the job `branch=<name>`, and every later run uses it. A job stacked on an open pull request (`stack_on`, label `stacked-on=<repo>#<number>@<head>:<branch>`) creates its branch from that pull request's branch instead of the base, and its draft PR targets that branch. If that branch is already gone, the worker asks GitHub why: a pull request that merged means the job starts from the branch it merged into, which holds its work, and targets that, and the CLI's prompt says so; one closed without merging fails the job at once rather than start without the work it was told it has. For a project, it clones each of the project's repos into a subfolder named by its key, creates the branch in each, and runs the CLI from the folder above them. One branch name serves every repo, so a repo where it is already on GitHub starts from it: a job continuing one of the pull requests a project job opened together (`pull_request`) checks out the same branch in every repo that has it unless `continue_siblings: false` is passed, and adds to each pull request. `start_job` looks up those other pull requests (and their heads) in `alsoContinues`, and the CLI's prompt names, per repo, the branch it is on and the pull request it adds to, and says there is nothing to fetch; afterwards it pushes only repos the job actually added commits to (skipping untouched sibling repos even if their PR merged meanwhile) and opens or updates a PR for each. It downloads the files the agent attached to the job's task into `.kiln/inputs/` (excluded from git along with `.kiln/` and `.revyl/device-sessions.*`), so a file goes into the repo only where the CLI copies it. Then it runs the CLI with the brief, the earlier replies in the job's thread, the house rules (`worker/instructions.md`), the team's job rules from the agent's drive (`job-rules/all.md` and `job-rules/<project>.md`, read when the machine launches or resumes), and the rules for finishing.
4. **Settle.** For a change, the worker commits anything left uncommitted, pushes the branch, and opens a draft PR. Its description is the one the CLI wrote for the repo's reviewers in `.kiln/pr.md` (or `.kiln/pr-<repo>.md` in a project, falling back to `<repo>/.kiln/pr.md`), never committed; without one, the CLI's report. The CLI is told to keep it under 250 words and follow the repo's pull request template if it has one: what changed and why, what a reviewer needs that the diff doesn't show, and how it was verified. Dropped approaches, costs, and environment trouble go in the report instead. kiln adds nothing to it; the job's result links the PR. It replies with the report and attaches the files the CLI left in `.kiln/artifacts/` (workspace root, with `<repo>/.kiln/artifacts/` fallback in project jobs), subfolders included and kept as paths (10 files, 25 MB each; the update gives the count, names any left out, and warns if the report mentions `.kiln/artifacts/` when 0 files were collected), plus the whole report as `full-report.md` when it is longer than the 6,000 characters a job update carries, which the agent saves in its drive under `jobs/<ref>/`. It clears the labels about the run (a spent `priority`, `failed-starts`, `resumed-at`), labels the job `report=pending`, completes, fails, or blocks the task, and exits. A label the board refuses is logged and doesn't stop the task from settling: a claim left unsettled would run the finished job again.
5. **Delete or hibernate.** The next minute's check deletes the machine, or hibernates it when the job's work is kept. Every machine also has its own deadline (`hard_ttl_secs`): 30 minutes for its start, the job timeout, and 30 minutes to push and settle. ring0 counts it from the machine's creation and applies it while the machine runs, so the agent extends it before each wake. A worker that continues after an answer gives its job the whole timeout again, so while a job is running on a machine with less than a run's time left (the timeout and 30 minutes), the check moves the deadline an hour past that (`machines.deadline_extended`). A worker that hangs loses its claim, and its machine the extensions. If nothing acts first, ring0 stops the machine at the deadline, and the check deletes it.

| The job ends with | The task |
|---|---|
| The report | completed, result `Draft PR: <url>`, `No changes made.`, or the report's first line |
| `QUESTION: ...` | blocked for an answer, with the work kept on the machine, which is hibernated. An answer puts the job back in the queue, and the machine wakes with the same session. |
| A rate limit from the inference endpoint | blocked with kind `inference`, with the work kept. No report: see "Waiting for inference". |
| A non-zero exit, a CLI error, or the timeout (`JOB_TIMEOUT_MINUTES`, default 180) | failed, with the output's tail in the thread. After 10 minutes of work, or on a run that continued kept work, the work is kept for 3 days. |
| A cancel | the worker stops at its next lease renewal; the machine is deleted |

The minute's check also does the following:

| It finds | It does |
|---|---|
| A ready job with no machine | Launches one (probing the first VM per size, then fanning out in parallel bursts), up to `maxRunningJobs` (50) running at once across every harness. Ring0 capacity or plan limits back off cleanly and retry every minute. Jobs over the limit wait their turn: kept work first, then explicit `prioritize_job` bumps (`priority=top:<iso>`, newest bump first), then `start_job` priority jobs (`priority=high`, oldest first), then ordinary jobs oldest first. |
| No room on ring0 (a create or a wake answered 429) | Distinguishes cluster capacity (`resource_exhausted`, tracked per machine size so a refused `medium` still lets `small` jobs launch) from account plan limits (`concurrency_limit_exceeded`, stopping launches for that pass), records live hold banners on affected swarm cards, and counts no failed start. |
| A ready job whose machine is hibernated | Extends the machine's deadline, wakes it, writes the worker's settings file, and starts the worker, once per wake. A machine whose kept work can't come back (ring0 answers the wake 404 or 410) is deleted, and the job starts over. Any other refusal leaves the machine and its work for the next minute. |
| A paused or failed job whose machine is running | Hibernates it, when the job's work is kept; otherwise deletes it. Failed swarm jobs are always deleted without hibernating so they never exhaust Ring0 stored-sandbox quotas. An ordinary failed job's hibernated machine is deleted after 3 days. |
| A second machine for one job | Deletes the later one: the earliest live machine named for a job is the job's. |
| A machine ring0 reports as `stopped` or `error`, or one whose job is over or unknown to the board | Deletes it. |
| A machine whose job the board can't be asked about | Leaves it as it is (`machines.job_unreadable`). Only a board that answers, and says the job is over or that it has no such job, lets a machine go. |
| A running job's machine with less than a run's time left before its deadline | Moves the deadline an hour past a run's time (`machines.deadline_extended`). |
| A job waiting for inference | See "Waiting for inference". |
| A machine whose start script failed, whose claimed worker died mid-run (`~/.kiln/claimed-pid` dead), or whose job is still unclaimed after 30 minutes (`STARTUP_GRACE_MS`) | Deletes it and launches another, counting the attempt with the command that failed or the worker's last error (and posting the worker log tail to the job's thread on mid-run deaths). After 3 attempts the job fails, with the reason in its thread. |
| A job for a harness that can't run | Fails it at once, with the reason in its thread: a harness that is off, or one without its credential. |

## Machine size

| Size | Is | ring0's name |
|---|---|---|
| `small`, the default (`defaultMachine`) | 2 vCPU, 4 GiB | `small` |
| `medium` | 4 vCPU, 8 GiB | `default` |

Both have the same disk. A job's size is, in order: what `start_job` was given (`machine`), its repo's or project's `machine` in `kiln.config.yaml`, then the default (`resolveMachine`). It is written into the job when it is posted and never changes: a resumed or retried job runs on the size it started with, and a job posted before sizes existed gets the default. `list_machines`, `job_details`, and `pnpm workers:status` show it.

Most of a job is waiting on the model, so `small` is enough for most repos. One whose build, dev server, or tests need more memory gets `machine: medium` on its repo or project.

When a machine runs out of memory, its kernel kills the process using the most, usually the build or the test run, sometimes the CLI. The worker runs in a systemd scope of its own (`START_COMMAND`, `OOMPolicy=continue`), so only that process ends: the CLI sees its command killed and can go on, and the worker stays to settle the job. The worker reads the kernel's count of such kills before and after a run (`oom_kill` in `/proc/vmstat`). When it rose, the run logs `job.out_of_memory`, its trajectory's `summary.json` holds the count (`oomKills`), and a run that failed says so first in its reason: `its machine ran out of memory (2 processes killed): claude exited 137`. The job's report then tells the agent that `retry_job` would run out again on the same machine, and to start a new job one size up; on `medium`, that the work has to use less.

## Kept work

Unfinished work never reaches GitHub, and paused or failed work is not thrown away. A run's machine is worth keeping when the job pauses after the CLI ran (a question, a rate limit), or fails after 10 minutes of work (`KEEP_AFTER_MS`) or on a run that itself continued kept work. The worker then leaves the clone in place and labels the job `resume=<session>`: the Claude Code or Pi session to continue, or `disk` for a CLI without one. The agent hibernates the machine. ring0 saves its memory and disk, uncommitted changes and the CLI's session history included, and bills nothing while it is hibernated. ring0 never hibernates a job's machine on its own (`idle_hibernate_secs` is 0): kiln does, when the job's state says to. A job paused for secrets keeps nothing (see "Paused for secrets").

A question gets a few minutes first. The worker labels the job `answer-wait=<time>`, 5 minutes on (`answerWaitMinutes` in `lib/config.ts`), and stays on its running machine, holding its slot, checking the job every 5 seconds. The agent hears the question within a minute; when `answer_job` returns the job to the queue in time, the worker claims it again at once and continues the same session there (`job.answered_in_time`), with no hibernation, wake, or wait for a slot. When the time runs out, it removes the label and exits (`job.answer_wait_over`), and the agent hibernates the machine as for any pause. Secrets and rate limits don't wait: they take longer than a few minutes.

When the job is ready again (answered, inference back, or `retry_job`), the agent extends the machine's deadline, wakes it, and starts the worker. A ready job's machine still running with kept work and no worker waiting, such as when the answer came just as the wait ran out, is hibernated and then woken, never deleted. The worker skips the clone and runs `claude --resume <session>`, or Pi with `--session-id <session>`, with what happened since it paused: its own question and the answer, or the failure. The model picks up with its whole history, not a summary.

- A failed job's machine is kept for 3 days (`kept-until`; `keptMachineDays` in `lib/config.ts`), then deleted. `retry_job` with `fresh` deletes it at once, so the retry starts over.
- When the machine is gone (deleted, expired, or a wake that fails), the job starts over on a fresh clone with its brief and the replies in its thread, as before.
- A woken machine has the variables it was created with: a secret saved since reaches the next new machine, not this one.
- The worker's settings file is written again at each wake, through ring0's file API, never in a command. The worker deletes it once read, and again once it holds the job.

## Steering

A person can give a job new instructions without canceling it (`steer_job`). The steer is a reply on the job's thread labeled `steer=next` or `steer=now`; while the CLI runs, the worker reads the thread's new replies every 30 seconds.

- `next` adds to the job: when the CLI exits cleanly, the worker runs it again on the same session with the new instructions, before it pushes or reports. The last pass's final message is the report.
- `now` corrects it: the worker stops the CLI (the whole process group, as a timeout does) and continues the session at once, told that its last step was cut short. Claude Code and Pi both resume a session stopped mid-tool-call and know what they were running (docs/field-notes.md).
- Each pass continues the same session, so the job keeps its context and its cache; the job timeout covers all of them together.
- A queued job, or one paused for secrets or inference, reads steers with the rest of its thread when it starts or resumes. A job waiting on its question takes `answer_job`.
- A pass that fails, times out, or hits a rate limit settles as it would have, and its steers stay in the thread for the next run. A steer that arrives after the CLI's last pass, while the worker pushes and reports, is too late for that job.

## Waiting for inference

When the inference endpoint refuses a Claude job for a rate limit, the job doesn't fail. The worker blocks it with kind `inference`, keeps its work, and labels it with when to check again (`wait-until`: the reset the endpoint gave, or 15 minutes), when it started waiting (`wait-since`), and the model it was refused (`wait-model`). There is no report.

While any job waits, the minute's check starts no Claude job, new or resumed. Once a job is due, it asks the endpoint for one token on that model. A rate limit, a 5xx, or no answer sets the next check; any other answer means the endpoint is back, and every waiting job returns to the queue, paused work first. A job that has waited a day fails, with its work kept.

The agent's own turns run on the same endpoint, so it can't speak in Slack while the endpoint is down. The check tells each asker once, in a DM posted straight through Slack's API: jobs are paused until about the reset time. It edits that message when inference is back, or when jobs gave up waiting. Job threads stay quiet.

## Set up

Everything lives in the agent's Vercel project; nothing runs on your computer.

1. **A ring0.run API key**, as `RING0_API_KEY` on the Vercel project: the same key the agent's session sandboxes use (`RING0_API_URL` overrides the API's address). With it the agent creates, hibernates, wakes, and deletes job machines, runs their start scripts, and writes the environments that hold repo secrets. Set it in `.env` or `.env.local` too for the status and logs commands.

   kiln treats every microVM on the ring0 account named `kiln-job-...` as its own, and deletes one whose job its board doesn't know. Run one kiln deployment per ring0 account. kiln never touches microVMs with other names.
2. **Worker settings** on the Vercel project. Each `WORKER_<NAME>` is passed to workers as `<NAME>`:

   | Setting | What it is |
   |---|---|
   | `WORKER_BOARD_TOKEN` | A Vercel access token for your account, scoped to the team with **All Projects**: <https://vercel.com/account/tokens>. Workers act on the board with it. A token scoped to a single project, or to another team, is refused (`job.claim_refused`). |
   | `WORKER_VERCEL_ORG_ID` | The team that owns the agent's project: `orgId` in `.vercel/project.json`. |
   | `WORKER_GH_TOKEN` | A GitHub token with Contents and Pull requests read/write on the repos in `kiln.config.yaml`. |
   | `INFERENCE_BASE_URL`, `INFERENCE_API_KEY` | Not `WORKER_`-prefixed: the agent's model uses them too. The endpoint Claude and Pi jobs run on; only their machines get them. See Inference below. |
   | `WORKER_AI_GATEWAY_API_KEY` | Only if you enable OpenCode (`enabledHarnesses`): an AI Gateway key for its per-token models. Only OpenCode machines get it. |
   | `WORKER_HARNESS_GH_TOKEN` | Optional. A read-only GitHub token for the coding CLI; see below. |
   | `WORKER_KILN_GIT_NAME`, `WORKER_KILN_GIT_EMAIL` | Optional commit identity. Default: the owner of `WORKER_GH_TOKEN`, as their login and GitHub noreply address, since that token pushes the commits. Claude Code adds no co-author trailer or "Generated with" line (`CLAUDE_SETTINGS` in `worker/harness.ts`). |
   | `WORKER_JOB_TIMEOUT_MINUTES` | Optional. Default 180. |

3. **Deploy** with `pnpm run deploy`. It refuses a dirty tree or an unpushed commit, writes the commit's tarball URL to the project as `KILN_WORKER_CODE`, sends `kiln.config.yaml`, and runs `eve deploy`. Machines run the commit the agent was built from: Vercel's `VERCEL_GIT_COMMIT_SHA` when the project is connected to its GitHub repo, so a push to `main` that Vercel deploys on its own keeps agent and workers on the same commit, else `KILN_WORKER_CODE`. Changes to `kiln.config.yaml` still need `pnpm run deploy`.

```sh
pnpm workers:status              # every job machine: harness, size, state, age, job
pnpm workers:logs <job id>       # a running machine's worker log, by job ID or machine ID (sbx-...)
pnpm trajectories --days 7 --repo <key>   # download job trajectories into trajectories/ (see Trajectories)
```

The agent sees the same in Slack, with `list_machines` and `machine_log` (`lib/machine-logs.ts`). Both only read, and only the worker's own log (`~/.kiln/worker.log`), which the worker already masks for the job's secrets; the agent's tool also hides its own credentials' values. The coding CLI's log isn't masked until its run ends, so neither reads it. A hibernated machine's log can't be read until its job wakes it.

Machines are deleted with their jobs, so the logs of a finished job are gone; its thread on the board (`pnpm exec vb read <job id>`) keeps the report and the output's tail.

## Inference

Claude jobs run Claude Code against the deployment's inference endpoint, `INFERENCE_BASE_URL` and `INFERENCE_API_KEY` on the agent's Vercel project. The agent puts both in a Claude machine's settings file; the worker hands them to Claude Code as `ANTHROPIC_BASE_URL` (the host without `/v1`) and `ANTHROPIC_API_KEY`, and the machine's log records the endpoint's host at `job.harness`. `maxRunningJobs` caps how many jobs run at once, Claude and Pi together. Without both settings, Claude jobs fail at once with the reason, and a worker refuses to start (`config.invalid`). A job's model never changes after it starts.

Claude Code runs with settings kiln passes on its command line (`claudeSettings` in `worker/harness.ts`): no co-author trailer or "Generated with" line, idle compaction off, and a prompt cache TTL for the session and its subagents. The TTL is `promptCacheTtl` in `kiln.config.yaml`, `5m` (the default, `defaultPromptCacheTtl` in `lib/config.ts`) or `1h`; the agent sends it to Claude machines as `KILN_PROMPT_CACHE_TTL`, and `job.harness` logs it. A job's model calls come seconds apart, so 5 minutes keeps a run's cache warm; an hour doubles the price of each cache write, and pays off only for a deployment whose jobs routinely wait more than 5 minutes between calls. Idle compaction is Claude Code summarizing a long session by itself as a one-hour cache nears expiry; it never ran on a 5-minute cache, and kiln keeps it off so that choosing an hour doesn't start it. Pi has no TTL setting; it asks for OpenAI's prompt caching itself.

## Repo secrets

A repo's or project's secrets live in three groups, by how far they reach, each its own ring0 environment, `kiln-<key>-<group>` (`lib/secrets.ts`):

| Group | Holds |
|---|---|
| `staging` | staging and development: test databases, sandbox and staging API keys, keys that only spend money |
| `production-read` | production, read only: read-only database logins, read-only API keys, billing and analytics reads |
| `production-write` | production, able to change it: write database logins, deploy tokens, cluster credentials, admin API keys |

A job names one group in its `secrets` label, or none, the default. Its machine is created in that group's environment; a job with none gets no environment at all. kiln creates a group's environment the first time a secret is saved to it, and never at a launch: a job requesting a non-`none` group whose environment is empty or missing fails fast in `start_job` and `launchMachine`. A repo's or project's key is at most 42 characters (`MAX_PROJECT_KEY`), so the environment's name keeps its group whole in the 64 characters ring0 takes. An environment holds variables and nothing else. kiln sends each machine's network policy with its create, so a policy set on an environment never applies to a job.

kiln writes values and never reads one back. It reads an environment's names, and a save sends the whole set, with ring0's `[REDACTED]` in place of each value it keeps, so two saves to one group at the same instant can lose one of them.

Each group has a fixed name prefix (`GROUP_PREFIX`): staging names are plain (`DATABASE_URL`), production-read names start `PROD_READ_` (`PROD_READ_DATABASE_URL`), production-write names start `PROD_WRITE_`. The rest of the name says what the secret is, with no other environment word (`DEV`, `STAGING`, `PROD`, `READONLY`, and the like), and kiln refuses a name that doesn't fit its group. A name and its group can't disagree, and the same name means the same thing in every project. The prefix also keeps production away from a repo's own code, which reads plain names: a job with production secrets is told to pass one, under the name the code reads, to the one command that needs it.

What a secret is, who saved it, when, and its expiry are kept beside it in the agent's Blob store (`kiln/secrets/secret-labels.json`, `lib/secret-labels.ts`), because an environment holds names and values only. A label holds no value.

- **Setting one.** Ask the agent in Slack ("set the Linear key for the website"), or it asks when a job is paused for one. It names the group, a description, and an expiry if there is one, and posts a button that opens a Slack form. The value goes from the form to ring0; the agent never sees it. Anyone in the workspace can set them until `KILN_SECRET_ADMINS` lists Slack user IDs; then only those can, and anyone else who clicks is shown their ID to pass on.
- **Using one.** A job gets its group's secrets as environment variables, so tests and dev servers can read them, and its prompt lists their names and descriptions. It gets only the MCP servers whose every `${NAME}` its group holds, and the servers every job gets. A new value reaches the next machine created; a running or hibernated one keeps what it was created with.
- **Deleting one.** The agent's `delete_secret` posts a Delete button that Slack asks the person to confirm; the delete and its label go together.
- **Hidden in output.** The agent gives the worker the names and descriptions of the job's secrets (`KILN_SECRETS`, never values), and the worker replaces each value with `[NAME hidden]` in everything that leaves the machine or outlives the run: the job update and settle message, returned files that are text, the pull request description, its own log, the job's logs, and the CLI's own logs and sessions on the machine (`worker/mask.ts`). It hides the value as is, URL-encoded, and base64-encoded, a URL's password on its own, and long tokens inside a structured or base64 value (a kubeconfig's token): runs of 24 or more token characters that mix letters and digits, so a field name such as `certificate-authority-data` isn't one. Values under 8 characters are left alone. When it hid something, the update starts with **Secrets hidden**: for each secret, whether the whole value or a part of it turned up, where, and the text around its first appearance, with every secret in it hidden, so people can tell which command or file printed it. The worker's log records the same at `secrets.hidden`. It refuses to push commits that hold a secret's value and fails the job, naming the secret.
- **Copying them to GitHub.** For a deploy workflow, the agent passes `request_secret` the GitHub Actions secrets that need the value too (`github`: a GitHub repo, a GitHub environment or none, and a name, up to 5). The form's save, with the value in hand, seals it with each target's public key and puts it in GitHub Actions (`lib/github-secrets.ts`), and does the same for every copy an earlier save recorded. That save is the only moment a copy can be made: kiln can't read a saved secret back, so to copy one already saved, the agent asks for it again with its targets. Every target rides in the button's value, which Slack caps at 2,000 characters. The value never reaches the model or the sandbox, so the agent never runs `gh secret set`. A secret takes its name without the group's prefix (`PROD_WRITE_FLY_API_TOKEN` becomes `FLY_API_TOKEN`), unless the agent names another, since the GitHub environment says how far it reaches. Only the project's own repos are allowed, and production groups only into a GitHub environment, which must already exist: the agent creates it and its protection rules with `gh`. Each copy is recorded on the secret's label, and saving the secret again puts the new value in every copy. Deleting a secret leaves its GitHub copies, and the thread names them. The agent's GitHub token (`KILN_GH_TOKEN`) needs Secrets and Environments read and write on those repos. A Copy to GitHub button an earlier version posted copies nothing when clicked, and says to ask for the secret again with its GitHub targets.
- **Seeing them.** The agent's `list_secrets` shows each group's names, descriptions, who saved them, expiry, and GitHub copies; never values.

### Paused for secrets

A job pauses, instead of failing, when its group lacks a secret it needs:

- **Before it runs:** an MCP server it was given names a secret its environment lacks. The agent gives a job only servers its group holds every secret for, so this means the secret was deleted after launch.
- **Mid-run:** the CLI ends with `SECRET: NAME, OTHER_NAME: what for`. Every job's prompt tells it to name the variable and never ask for the value.

The worker blocks the job with kind `needs_secret` and labels it `needs_secrets=NAME,OTHER_NAME`. The agent posts a "Set NAME" button for each name, in the job's group, tied to the job. A job with no secrets can't gain a group on its machine, so it is started again with one instead. A machine has the variables it was created with, so the job keeps no work while it waits: its machine is deleted. Saving the last missing one unblocks the job, and within a minute it starts again on a new machine, created in its group's environment with the secret in it, from its brief and the replies in its thread. Until then the thread says which names are still missing.
- Names a secret can't take: the worker's own settings (`GH_TOKEN`, `BOARD_TOKEN`, model credentials), anything starting `KILN_`, `GIT_`, or `MCP_`, `PATH`, `HOME`, `NODE_OPTIONS`, and ring0's own runtime variables (`RING0_API_KEY`, `RING0_API_URL`, `RING0_EDGE_URL`, `RING0_ENV`, `RING0_NODE_ID`, `RING0_REGION`, `RING0_SANDBOX_ID`).

## Skills, house rules, and MCP

- **Skills** in `skills/workers/` are copied into `~/.claude/skills` (Claude Code and OpenCode) and `~/.agents/skills` (Pi) when a worker starts. A skill for one repo belongs in that repo's own `.claude/skills/`.
- **House rules** in `worker/instructions.md` go into every job's prompt.
- **MCP servers** are this deployment's own settings, kept out of the public code in `kiln.config.yaml`, which git ignores. Copy `kiln.config.example.yaml` to start. Define each server once under `mcpServers`, as a hosted `url` with `headers`, or a `command` the machine runs with `args` and `env`. List the servers each project's jobs get under its `mcp`. A server marked `jobs: { everywhere: true }` is every job's instead, on every project and whatever its secret group, and nothing lists it. Its `${NAME}`s are `MCP_` variables on the agent's Vercel project: set them once, then `pnpm run deploy`. The machine gets only those variables, the worker fills them into the CLI's MCP settings, never its environment, and masks them. Until they're set, jobs launch without the server and the agent logs `machines.server_left_out` with the names to set. Values may name the repo's secrets as `${NAME}`, including a private server's URL. `pnpm run deploy` checks the file, refusing unknown repos, undefined servers, and broken YAML, and sends it, with the repos, to the Vercel project as `KILN_CONFIG`. The agent puts only the job's own repo and its servers in the machine's settings. Servers have to accept a token: jobs have no browser for an OAuth sign-in. A service whose hosted server takes only OAuth often ships a CLI that serves MCP over stdio with an API key; run it as a `command`. Every machine is fresh, so a server fetched on first use (`uv tool run`, `npx -y`) downloads at each job's start; Pi connects its servers in the background and reaches their tools through its `codemode` tool, which waits for a server it calls. A job whose MCP servers need a secret the repo lacks pauses before anything runs; see "Paused for secrets" above. The CLI reads its servers, with their secrets filled in, from a file only the machine's user can read, written before each run and deleted after (`mcpFilePath` in `worker/harness.ts`): Claude Code's `--mcp-config <file>`, OpenCode's `OPENCODE_CONFIG`, and Pi's `mcp.json` in its own folder. Never the command line: every process on the machine can read it, and a `ps` a CLI runs while debugging prints it. A job can still read the file or the server's environment if it looks; a key every job gets is held by every job (decisions.md, Secrets). When a value turns up anyway, the job's update names each secret and where it appeared: the CLI's output, its session, its report, or a returned file.

## Pi

Jobs on OpenAI models run on [Pi](https://pi.dev), a coding CLI with a short system prompt, MCP built in, and sessions kiln can name (decisions.md, Pi for OpenAI models). The worker runs the release `lib/config.ts` pins (`PI_PACKAGE` at `PI_VERSION`) from `~/.kiln/pi/bin/pi`, which a Pi machine's start script puts there unless an earlier start did: a link to the image's own Pi when that is the release, else an install of the release (164 MB with its provider SDKs). A Claude machine gets neither.

- **Endpoint.** Pi runs on the inference endpoint's OpenAI Responses API, at the same host's `/v1`, with the endpoint's key. The worker writes Pi's `models.json` in Pi's own folder (`~/work/pi`, given as `PI_CODING_AGENT_DIR`) to point Pi's `openai` provider there, with the key read from `INFERENCE_API_KEY` when Pi starts, so the file never holds it (`piModels` in `worker/harness.ts`). Pi keeps what its catalog knows of each OpenAI model, such as its context window and efforts; a model it doesn't know still runs, on Pi's defaults. `PI_OFFLINE=1` keeps it from calling pi.dev for a newer release or catalog.
- **Model and effort.** `gpt-6.2-sol` by default, at high effort for change jobs and medium for investigations unless the request or the repo names an effort (`harnessEfforts` in `lib/config.ts`). Every effort kiln knows is one of Pi's thinking levels, `max` included; Pi lowers one a model lacks to the nearest it has.
- **Output.** Pi runs in print mode: what it prints is its final message, the report. A run that ends in an error exits nonzero, and the job fails with the last line Pi wrote to stderr that isn't a warning.
- **Sessions.** The worker names each new session (`--session-id`, a random ID) and labels kept work with it, so a resumed job continues the same session, as a Claude job does. Sessions live in `~/work/pi/sessions` and go into the job's trajectory.
- **Repo settings.** A repo's `AGENTS.md` and `CLAUDE.md` reach Pi. Its `.pi/` settings and extensions don't: print mode skips a folder Pi hasn't been told to trust.
- **Older jobs.** A job labeled `codex`, from before Pi, runs on Pi.

What Claude jobs have that Pi jobs don't yet (see [open-questions.md](open-questions.md)): a rate-limited Pi job fails rather than waiting for inference.

## Pull request updates

Once a completed change job's report is delivered, its pull requests are watched (`lib/pull-watch.ts`, the `pull-requests` schedule, every minute): one GraphQL request reads every watched pull request's state, head, checks, mergeability, reviews, and comments. What changed since the last look reaches the agent once, as one turn in the job's thread, as the job's asker, and the agent may end it without a reply. The label `watch` on the job keeps what was told: each pull request's last head, CI, conflict, and newest review or comment.

| GitHub says | Told by default (`pullRequestEvents` in `lib/config.ts`) |
|---|---|
| A check failed on the head (once per head), with the failed checks' names | yes |
| A merge conflict with the base appeared | yes |
| A person reviewed or commented (bots left out), with what they said | yes |
| Closed without merging | yes, and watching ends |
| All checks passed (once per head) | no: ask the agent for a check-back |
| Merged | no, and watching ends |

Every update costs an agent turn, so the default tells only what may need someone to act. Watching also ends when a later job takes the pull request over (`continues`: the newest job watching a pull request owns it) and after 30 days.

**Stacked pull requests.** When the pull request a stacked job's pull request targets merges, the schedule retargets the stacked one to that pull request's base and calls GitHub's update-branch, which merges the base into it on GitHub's side: no clone, no model, nothing force-pushed. The agent hears that it moved, or that the merge conflicts and a change job continuing the pull request will fix it. A pull request someone already retargeted is left alone; one stacked on a pull request closed without merging is left targeting it, and the agent hears that too.

The worker does its own part before a stacked job's pull request exists. When the job finishes, it asks GitHub about the pull request it stacked on; if that one merged while the job ran, branch deleted or not, the worker replays the job's own commits (those after that pull request's last head, `refs/pull/<n>/head`) onto the branch it merged into with a rebase, opens the job's pull request against that branch, removes the job's `stacked-on` label, and says so in the result. The job's branch is its own until then, so rewriting it is safe, and a replay applies where a merge back conflicts: after a squash merge, on every line the job changed that the merged pull request changed too. A replay that conflicts leaves the commits as they were, opens the pull request against that branch anyway, and says it still shows the merged pull request's commits until a change job continuing it brings the branch in. A pull request it stacked on that closed without merging, its branch gone, fails the job without pushing, its work kept as any failed job's is (see "Kept work").

## GitHub credentials

The agent has GitHub too: `gh` and `git` in its sandbox, for checking PRs and CI and for merging when you ask, and its function watches job pull requests. Its token is `KILN_GH_TOKEN` on the Vercel project, or `WORKER_GH_TOKEN` when that is unset. The token never enters the sandbox: ring0's Safe YOLO egress proxy adds it to requests to `api.github.com` and `github.com` (`agent/sandbox/sandbox.ts`), and the sandbox's own `GH_TOKEN` is a placeholder. Merging and restacking need Contents and Pull requests write; reading CI needs Actions, Checks, and Commit statuses read. A session's sandbox keeps the token it was created with, so a new token reaches new threads.

The coding CLI runs with permission prompts off, so it gets none of the worker's credentials. Its environment has no `GH_TOKEN` and no `BOARD_TOKEN`, and the settings file is deleted before it starts. Only the worker pushes and opens pull requests. Set `WORKER_HARNESS_GH_TOKEN` to a read-only token (Actions, Contents, Pull requests, Issues: read) if jobs should read CI runs and issues with `gh`. The CLI sees it as its `GH_TOKEN`.

The worker's credentials stay off the variables ring0 gives a machine, because every process on it inherits them, the CLI included. They reach the machine in the settings file.

The CLI and the worker run as the same user, so a determined CLI can still read the worker's process environment. The hard boundary is on GitHub: protect each repo's default branch, and scope the GitHub token to the repos in `kiln.config.yaml`.

Planned, not built: replace the personal token with a GitHub App.

- Installation tokens last an hour and can be minted per job for one repo with only the permissions it needs: a write token for the worker's push and PR, a read token for the CLI.
- PRs come from the App instead of you, so you can approve them. With a personal token you author them and can't.
- Rulesets can target the App, for example to allow it to push only its job branches.
- The App's private key would stay on Vercel, with the agent minting tokens per job, out of the CLI's reach.

## Trajectories

Every run's trajectory is kept after its machine is gone, for analysis outside kiln (`lib/trajectories.ts`). When the coding CLI finishes a run, after the worker masks its files and before it settles the job, it packs one gzipped tarball:

| In the bundle | What it is |
|---|---|
| `summary.json` | The job, its reference, title, and board labels (repo, kind, `runs`, `machine`, branch, ...), the outcome and a failure's reason, start and end, how long the CLI ran, and how many processes the kernel killed for want of memory (`oomKills`) |
| `output.log` | The CLI's output, as the worker logged it |
| `.claude/projects/...`, `work/pi/sessions/...` | The CLI's own session files, at their paths under the home directory: every message, its reasoning where the CLI records it, every tool call and result. Each subagent's file too. |

It goes to the agent's private Blob store at `kiln/trajectories/<repo>/<job id>/<start>.tar.gz`, one path per machine start: launch and every resume. A run that continues on the same start (an answer within the wait) replaces the bundle with a fuller one, since the session files hold every run so far. Values of the job's secrets are `[NAME hidden]`, as everywhere a job leaves; nothing else is removed, so a bundle holds the repo's code and the whole conversation. Bundles never expire, and the agent never reads them: they live beside its drive, not in it.

The machine holds no Blob credential. When the agent launches or resumes a machine, it presigns a URL that can upload that one path, up to 512 MB, until the machine's deadline, and puts it in the worker's settings file (`KILN_TRAJECTORY_URL`). The coding CLI never sees it (`harnessEnv`). If Blob won't presign one, the machine starts anyway and saves nothing (`machines.trajectory_url_failed`). A bundle that fails to upload is logged in the machine's log (`trajectory.save_failed`, `trajectory.too_large`), never a reason the job fails; `trajectory.saved` gives its size.

`pnpm trajectories` downloads them and unpacks each into `trajectories/<repo>/<job ref>/<start>/` (gitignored): `--days N` (default 7) by upload time, `--repo <key>`, `--job <ref>`, `--out <dir>`. It skips one already unpacked unless it was uploaded again since. It reaches the store as the Vercel project, through `vercel env pull` into a temporary file, so it needs the Vercel CLI logged in and linked; `.env.local` is left alone.

## Troubleshooting

Agent logs (`pnpm exec vercel logs`) carry the `machines.*` and `pull_requests.*` events. A machine's own log is `pnpm workers:logs <job id>`, or ask the agent: it reads it with `machine_log`.

| Log | Means |
|---|---|
| `machines.unconfigured` | The Vercel project lacks a setting; the message names it. Jobs wait as `ready` until it's set. |
| `machines.launch_failed` | ring0 refused the machine; the error says why. The next minute retries. |
| `machines.action_failed` | ring0 refused what the check asked of one machine (`act`: `start`, `hibernate`, `delete`, or `keep` for a deadline it couldn't move); the error says why. The machine is left as it is, and the next minute tries again. |
| `machines.job_unreadable` | The board couldn't be asked about a machine's job, so the machine was left alone. |
| `machines.deadline_extended` | A job was still running on a machine close to its deadline, which moved to `until`. |
| `machines.capacity_refused` | ring0 had no room for a machine (`429 resource_exhausted`, after kiln's client retried for about 15 seconds). That minute's pass asks for no more; the jobs stay ready, and no failed start is counted. |
| `machines.reconciled` with `deleted ... setup failed: <command>` | The start script failed on that command, which it left in `~/.kiln/setup-failed`. Often an undeployed commit: deploy with `pnpm run deploy`. |
| `machines.job_failed` | The job can't run on kiln as configured; the reason is in its thread. |
| `machines.start_failed` | A machine never got its job's worker running, so it was replaced. `error` is the command its start script failed on or its worker's last logged error, also kept with the count in the job's `failed-starts` label (`startError` in `job_details`). After 3, the job fails with it as the reason. |
| `job.out_of_memory` in a machine's log | The machine's kernel killed `killed` processes for want of memory during the run, which ended as `outcome`. One that still completed lost a build or a test run on the way and worked around it. If it keeps happening on a repo, set `machine: medium` on it in `kiln.config.yaml`. |
| `job.labels_refused` in a machine's log | The board refused the labels a settling run sets, most likely because the job would hold more than 16 (`labels` names the ones refused). The run settles anyway, so it doesn't run again, but its report may not reach Slack. kiln budgets every label to fit (`test/job-labels.test.ts`), so this means a label was added outside that budget, or by hand. |
| `machines.token_refused` | The board refuses `WORKER_BOARD_TOKEN`, so kiln holds the queue: before launching, it asks the board for a job with the workers' token, and while that is refused it launches and resumes nothing, deletes machines still waiting to claim a job (without counting a failed start), and labels each held job `token-held`. Each held job's asker gets one DM, edited when the token works again (`machines.token_accepted`). `error` is the board's refusal; the fix is below. A check that fails for another reason holds nothing (`machines.token_check_failed`). |
| `job.claim_refused` in a machine's log | The board refused the worker's token, so no machine can claim any job. Its `error` says which: "Trying to access resource under scope" is a token for another team or account; "You don't have permission to list the messageboard" is a token scoped to one project. Set `WORKER_BOARD_TOKEN` to a token scoped to the team with All Projects, then `pnpm run deploy`. |
| `pull_requests.failed` | The watch couldn't read GitHub, most often a token without GraphQL or Checks access; the next minute tries again. Nobody is told anything meanwhile. |
| A job lacks a server every job should get | The agent logged `machines.server_left_out` with the unset `MCP_` variables. Set them on the agent's Vercel project and `pnpm run deploy`; the next job gets the server. |
| A job failed with `invalid_json_schema` | The model's provider refused one of the repo's MCP tool schemas. OpenAI models reject regex lookaround, which zod's `.email()` produces. Run that repo's jobs on claude (`defaults` in `kiln.config.yaml`), or loosen the schema in the MCP server. |
| `config.invalid` in a machine's log | A worker setting is missing or malformed; the field is named. |
| `job.unavailable` in a machine's log | Another machine had the job, or it was canceled before this one came up. Harmless. |
| `job.steered` in a machine's log | The worker continued the session with a steer: `when` is `now` (it stopped the CLI) or `next` (after the CLI's pass). |
| `job.steer_read_failed` in a machine's log | The worker couldn't read the job's thread for steers; the next read, 30 seconds on, tries again. The job carries on. |
