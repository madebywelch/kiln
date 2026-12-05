# Decisions

Choices that shaped kiln and why. The code shows what kiln does; this records the choices it rests on, so a change doesn't undo one by accident. Facts about the services kiln runs on are in [field-notes.md](field-notes.md); unsettled questions in [open-questions.md](open-questions.md); work decided and not yet built in [plan.md](plan.md).

## One agent, one mind

- The agent has context from everywhere it is present: channels, DMs, every person. Knowing in a DM what was asked in a channel is the point, not a leak. Isolated context is a deliberate opt-in, never the default.
- No identity config to get started. Nothing maps Slack users in `.env`.
- It hears a channel without being addressed: it reads the channel's recent history and judges whether to speak (`agent/lib/ambient.ts`), instead of waiting for an @mention.
- When convenience and isolation trade off, kiln leans to convenience and says where the trust boundary is (README, Trust).
- Work acts as a person only while they are in the workspace. Reports, pull request updates, and scheduled tasks run as whoever started them, long after; without a check, a deactivated person's daily task kept running as them. Slack is asked before each run, not cached: a run is rare, and a stale answer is the failure. A report goes to the thread as the app rather than not at all, since the thread still needs it; a task stops, since nobody chose to keep it. Capy re-verifies an automation's run-as person on every run the same way.

## Capabilities, not workflows

- kiln gives the agent capabilities: tools, CLIs, credentials. How it uses them (when to merge, what to check after a job) is workflow, and lives in its drive's `AGENTS.md`, agreed between the agent and its people. Workflows are not frozen in code: no state machines, watchers, or guards unless asked for.
- The pull request watcher was asked for, and it watches without deciding: it tells the job's thread what GitHub said and leaves what to do to the agent and its drive's `AGENTS.md`. The only thing it does on its own is restacking, which is mechanical and has one right answer.
- No per-person permissions or allowlists. The workspace is trusted as a whole.
- The drive is kiln's memory. A memory service the operator adds is a connection like any other, and what goes in it versus the drive is the drive's `AGENTS.md`, not code.

## Models

- Model access is vendor-agnostic. No vendor SDKs or vendor-only request fields in kiln's core.
- The agent runs on the deployment's inference endpoint (`INFERENCE_BASE_URL`, `INFERENCE_API_KEY`). Evals run there too, never on AI Gateway: `pnpm eval` blocks Gateway outright.
- The agent's model and reasoning are the operator's choice. Don't change `KILN_MODEL` or `KILN_REASONING`, or add production overrides for them, to save cost; raise the cost instead.
- Workers run Claude Code or Pi on the inference endpoint, never AI Gateway. Pi uses the endpoint's OpenAI Responses API and key, never a ChatGPT login: a login's refresh token rotates on use, so a copy on short-lived machines goes stale.
- A job's harness and model never change during its life. When the endpoint runs out, the job waits (`waiting for inference`); kiln never downgrades it to a cheaper model.
- Claude jobs cache prompts for 5 minutes unless a deployment sets `promptCacheTtl: 1h`. Measured over 3,500 model calls, a job's calls come seconds apart and never 5 minutes apart, so an hour buys no cache hits in a run and doubles the price of every cache write (11% more input on the runs measured). The knob is the deployment's because the answer depends on its jobs: one whose commands routinely run longer than 5 minutes between calls is the case for an hour.
- Claude Code's idle compaction is off. A job's session keeps its whole history, and a summary nobody asked for loses what a resumed run needs; it only arms on a one-hour cache, so turning the cache up must not turn it on.

## Workers

- One fresh boat.dev machine per job, deleted when the job settles. Nothing runs on a laptop; no Docker path for workers. Idle means no machines.
- Jobs on OpenAI models run on Pi, not Codex. Codex brings a long system prompt of its own (its plan tool, its approval and sandbox modes, how to format answers for its terminal) that a kiln job doesn't need; Pi's is short, so kiln's prompt and the repo's `AGENTS.md` carry the job. Pi also continues a session by a name kiln gives it, so kept work resumes its session as Claude jobs do, and reads its endpoint and MCP servers from files, never the command line. kiln pins Pi's release rather than run whatever boat's image carries: a Pi machine links the image's Pi when it is that release and installs the release otherwise (164 MB with its provider SDKs, about 30 seconds), so a change in boat's image never changes a job's CLI. Jobs labeled `codex` read as `pi`, so the board's history stays readable and kept Codex work can be retried.
- Worker credentials never reach the coding CLI (AGENTS.md). For the same reason kiln doesn't use boat's "GitHub repositories" environment feature: it puts the GitHub token on the machine, where the permission-free CLI could use it.
- Unfinished work never reaches GitHub. Paused or failed work is kept on the stopped machine instead (`kept work`).
- A job reuses its branch's pull request only when that pull request is open. A closed or merged one on a branch of the same name is earlier work whose deleted branch the job's title happened to match.
- A job can continue an open pull request (`continues` label) rather than open one that replaces it, so its checks, review, labels, and schedules survive a fix round. Its branch is shared with people, so the worker never force-pushes it: a branch that moved during the job fails the job, and a branch deleted before it fails it too, instead of starting over from main. The agent checks the pull request when it starts the job (open, same repo, not the base branch) and records its head, so only commits after it count as the job's work.
- A steer stops the CLI and continues its session (`--resume`, Pi's `--session-id`) rather than feeding it a message mid-run. Both CLIs resume a session killed mid-tool-call and know what they were doing; streaming input would be Claude Code's alone and a second way to run it. `next` waits for the CLI's pass to end, which costs nothing it was doing. A steer is a labeled reply, not a job label: the thread is the record, a retry's prompt already reads it, and the fullest job has no label to spare. The worker polls for steers every 30 seconds; a minute's delay would waste work a correction is meant to save, and a read is cheap.
- Job rules live in the agent's drive, not in `kiln.config.yaml` or the repos. They are the team's, they change through conversation, and the drive keeps each version; `kiln.config.yaml` changes only with a deploy, and a repo's own `AGENTS.md` belongs to whoever owns the repo. Code puts them in every prompt, so they don't depend on the model repeating them in each brief. They are read at each launch and resume, not when the job is posted, so a retry gets the rules as they are; and a drive that can't be read fails the launch rather than starting a job without them.
- No review jobs, for now. A deployment's repos carry their own CI and end-to-end tests, and a second model reading every pull request costs tokens for what those already catch. Capy's read-only review agent, with findings by category, severity, and confidence, is the shape to start from if that changes.
- Workers and the agent talk only through the job's Board thread, one question and one answer at a time, never a live channel: every message that reaches the agent is a model turn, and a thread is the record people read later. A question waits a few minutes on its running machine before the job pauses, because a quick answer otherwise costs a stop, a resume, and a wait for a slot behind every running job; a few idle machine minutes cost less.
- A job can stack on an open pull request (`stacked-on` label): its branch starts from that pull request's branch and its pull request targets it, so review sees only its commits. When the pull request below merges, the watcher retargets the stacked one and asks GitHub to merge the base into it (update-branch): no clone, no tokens, nothing force-pushed, and it works the same when the merge squashed. A rebase would rewrite a branch people may have pulled. Only a conflict costs a job.
- When the pull request a job stacks on merges before the job's own opens, the worker replays the job's commits onto the branch it merged into (a rebase from `refs/pull/<n>/head`, which GitHub keeps after the branch is deleted) and targets that, rather than fail at the end with finished work. Before its pull request opens, the branch is the job's own, so the reason the watcher merges instead doesn't apply, and after a squash merge a merge back conflicts on every line the job changed that the merged pull request had changed too; a replay doesn't. A job whose base merged before it started starts from where it merged. Only a pull request closed without merging, its branch gone, fails a stacked job: its work has nothing to go on.
- Pull requests are watched by polling, once a minute, in one GraphQL request for all of them, not by GitHub webhooks: a webhook needs a public endpoint per repo or a GitHub App, set up on every repo a deployment adds, and a missed delivery is lost. A minute's delay doesn't matter to a pull request.
- The watcher tells only what may need someone to act (CI failed, a conflict, a person's review or comment, closed unmerged), each once. Every update is an agent turn, billed; passing CI and merges are what people expect, and a deployment that wants them turns them on in `pullRequestEvents`. Bots' comments are left out, since a CI bot on every push would cost a turn each.
- The agent sees boat only through two read-only tools: the job machines and the end of a machine's worker log. It can't start, stop, or delete machines (the schedule owns their life), and it never reads the coding CLI's log, which holds unmasked secret values until the run ends. A worker that can't claim its job says why in its log, and the agent keeps it on the job (`failed-starts`), so a stuck queue explains itself in Slack instead of needing an operator's terminal.
- kiln checks the workers' board token against the board before launching, because a refused token fails every job the same way: finding out per machine cost a machine, ten idle minutes, and a failed start for each queued job, three times over. A refused token holds the queue, and jobs keep their place. A check that fails for any other reason holds nothing, so a flaky API can't stop the queue; the worker's own refusal (in `failed-starts`) remains the backstop.

## Work items and job dependencies

- Ephemeral executions (`jobs` channel) and durable efforts (`work` channel) are separate primitives on Vercel Board. A job is one boat machine run opening or updating a pull request; a work item is an ongoing multi-step or multi-PR effort that outlives any single job, pull request, machine, or Slack thread (holding its goal, decisions, next step, blockers, dependencies, linked jobs and PRs, and timeline).
- Kiln uses Board's native `needs` DAG rather than introducing an external git-backed tracker such as Beads/Dolt. Beads runs Dolt inside a single repository on a persistent host, whereas kiln's agent is serverless on Vercel, its workers are disposable VMs without free push access to repo metadata, and an effort often spans multiple repos in a project plus Slack threads and PRs. Board already provides atomic `waiting` → `ready` transitions on `needs`, leased claims, attachments, and `vb inspect` with no added infrastructure.
- Dependent jobs (`start_job`'s `depends_on`) wait until every prerequisite completes, then start automatically with their prerequisites' outcomes and reports in their prompt. A job linked to a work item (`work`) receives the work item's goal, decisions, linked PRs, next step, and recent timeline in its prompt, and kiln automatically syncs job starts, settlements, opened PRs, and merged/closed PRs back to the work item.
- Work-item state lives in the task's root text as Markdown plus a trailing `kiln-work` JSON fence, edited by the agent (its owner) with optimistic concurrency (`revision`), leaving only `kiln=work` and optional `repo` in Board labels. Registered Board schemas (`createSchema`) aren't used because registering one requires `manage` at `*`, which default project grants don't hold.

## Job labels

- A job's runtime state lives in its Board labels, and Board refuses a message's 17th. A refused label write once left a finished run unsettled: its lease ran out, the agent took it for a failed start, and the job ran again, every time. So each label kiln sets is counted against the fullest job at every point of its life (`test/job-labels.test.ts`), and the tests run on a board that refuses the 17th as production does (`test/fixtures/board.ts`); the local backend doesn't.
- Static job spec metadata (`kind`, harness/effort/model, Slack origin and asker, secrets group, `continues`/`alsoContinues`, and linked `work` ID) lives in a trailing `kiln-job` JSON fence in the root text instead of Board labels, because Board never filters on those fields. Only indexed/mutable state (`kiln`, `repo`, `priority`, `branch`, `stacked-on`, run/wait/report/watch labels) uses labels, giving every new job comfortable headroom inside the 16-label cap while `decodeJob` stays backward compatible with legacy label-encoded jobs.
- A worker settles its run even when the board refuses its labels. A report that doesn't reach Slack is a smaller failure than a job that never stops running.
- A label write that needs room clears labels in a write of its own first. Whether Board counts a write's `unset` before its `set` is unverified, so kiln never relies on it.

## The agent's sandbox

- A sandbox is scratch and the drive is what lasts. The agent runs on dedicated `ring0.run` bare-metal KVM microVMs (`micro` tier: 1 vCPU / 2 GiB / 25 GiB, `$0.009/hr` active and `$0/sec` hibernated) through kiln's custom Eve 1.6 provider (`lib/ring0-sandbox.ts`), instead of Vercel Sandbox. Vercel Sandbox billed `$0.24/hr` for 2 vCPU / 4 GB while kiln used ~1% CPU and piled up 600+ GB of 30-day automatic snapshots across ephemeral sessions.
- Idle session microVMs hibernate after 1 minute (`idleTimeoutMs`, with a 3-minute host `idle_hibernate_secs` backstop) to `$0/sec` compute while preserving live RAM and `/workspace`, and wake on the next turn that touches the sandbox. Stopped, errored, or >3-day-hibernated session sandboxes (`eve-sbx-ring0-*`) are deleted hourly (`agent/schedules/sandboxes.ts`) and via `pnpm sandboxes prune`; non-kiln sandboxes on the same ring0 account are never touched.
- Template snapshots (`eve-sbx-tpl-ring0-*`) are built once per template key during `eve build` (`prepare()`) and archived to R2 (`upload_to_r2: true`). The template builder microVM is kept `stopped` (`$0/sec`) rather than deleted because deleting a sandbox on ring0 destroys its ZFS dataset and snapshots (see [field-notes.md](field-notes.md), ring0.run); `pnpm sandboxes prune` removes older template snapshots and their stopped builders while keeping the newest two.
- GitHub credentials never enter the microVM: ring0's Safe YOLO egress proxy leaves outbound internet open (`outbound: "open"`) while swapping `GH_TOKEN_PLACEHOLDER` on `api.github.com` and unconditionally injecting Basic auth on `github.com` (`agent/sandbox/sandbox.ts`). Local dev and `pnpm eval` clear/omit `RING0_API_KEY` and use eve's local Docker or just-bash sandbox.

## Showing work in Slack

- kiln stopped posting job cards drawn as Slack's `plan` block. Slack built that block for an agent's steps during a turn, so beside the thread status above the composer it read as the agent being busy a second time, not as the state of a job that outlives the turn. A job's place in chat should be an object people recognize as the job: a Slack Work Object, when it is built.
- A finished card's labels are removed, `card` included, so a retried job's card stays as it was drawn: a job holds at most 16 labels, and a failed job with its work kept and its report retrying already holds 16.
- A job's progress is a card that code draws from the job's board task and edits in place, not messages the model writes. Each model turn costs money and a minute or more, and what it posts scrolls away; the card costs neither and stays where the job started. The model keeps what needs judgment: what came of the job, and whether a pull request update needs anyone.
- The card is drawn from the task alone, so the same task always draws the same card. Its redraws are idempotent and come from one schedule plus kiln's own actions, instead of a hook at every place a job changes: a worker, the machine schedule, a person, and GitHub all change jobs, and a hook missed is a card stuck.
- How a watched pull request ended is a label (`pulls-ended`), because watching ends when it merges and the card is drawn from labels. GitHub is asked once a minute by the pull request watcher, never by the card.
- The card's buttons work for anyone who can see it, consistent with no per-person permissions: anyone in the workspace can already ask the agent to answer or retry a job.
- The card has no Cancel button. Canceling deletes a job's machine and kept work, a button makes that one misclick away, and people would rather ask the agent; Answer and Retry lose nothing.

## Webhooks

- Outside events reach the agent through inbound webhooks, so an alert can start its work without a person relaying it or a scheduled task polling for it. A hook is a capability the agent sets up; what to do when it fires is its instructions, given by the person who asked, not code.
- The token goes in the `Authorization` header, never the URL. Vercel logs every request's path, and kiln's secret values never pass through logs. kiln keeps only the token's hash and shows the token once, ephemerally, to the person who set the hook up: the model never sees it, as it never sees a repo secret.
- Deliveries are saved at once and handed over by a per-minute schedule, one message per hook per minute. A burst of alerts is one turn, and there is no lock or timer to strand in a serverless function: the schedule is the only reader. A minute's delay is nothing next to the turn that follows.
- A daily cap counts turns, not deliveries, and what goes past it is logged and said once, not dropped silently.
- A hook runs as the person who set it up, checked before every hand-over like a scheduled task's creator, and turns off once they leave. Capy (capy.ai) does the same for its automations.

## Doing things once

- News that must be posted once is guarded by a `once` key on `slack_post`, claimed with an atomic create-if-absent write in Blob, not by reading Slack or the drive first: two turns seconds apart both read "not posted yet". The key is the agent's to choose, since only it knows what counts as the same news; kiln makes the claim atomic. Keys are kept forever: each names one piece of news.

## Trajectories

- Every run's sessions are kept, without expiry, for analysis outside kiln: what the CLIs did is the best evidence for where kiln should go, and its value grows with time while its cost stays small. The agent doesn't read them; analysis is a person's, with their own tools.
- A machine uploads with a presigned URL for one path, issued by the agent per machine start, not with a store token: a machine can be read by its coding CLI (field-notes.md, boat.dev), and the store also holds the drive and the secret labels. A leaked URL can overwrite one bundle until the machine's deadline, and nothing else.
- One bundle per machine start, replaced by each later run on that start, rather than one per run: the session files already hold every run, a start is the unit the agent can issue a URL for, and a snapshot can't miss a run.

## Secrets

- Three groups by reach (staging, production-read, production-write), and a name's prefix is its group, so a name and its group can't disagree.
- An everywhere connection's secrets live in the agent's own Vercel environment, which also holds kiln's credentials (Board, GitHub, boat, the inference endpoint). A config may name only `MCP_` variables there, so a typo or a copied example can't send one of kiln's credentials to a third-party server. No project lists an everywhere server, so jobs never get the agent's own tools, such as its memory: a Mem0-style key reaches the whole account, and per-project isolation would be gone.
- A server every job should have (`jobs: { everywhere: true }`) takes its secrets from the same `MCP_` variables, not from the projects' groups. A project secret's name puts it in one group, and a job gets one group or none, so no project secret can reach every job: the same key would have to be set three times per project under three names, and jobs with no secrets would still miss it. The cost is reach: every job, including one given no secrets, holds the key. That is right for a tool's account (a device cloud, a docs service) and wrong for anything that reaches production, which stays per project. The agent sends a machine only the variables its every-job servers name, never the agent's own `MCP_` keys, and the worker keeps them out of the coding CLI's environment and masks them in what it posts.
- MCP secrets reach a coding CLI in an owner-only file, never on its command line. Every process on a machine can read every command line (`/proc/<pid>/cmdline`), and coding CLIs run `ps` when they debug; one printed a key that way. The file and the stdio server's environment are still readable by the job itself, by design: making them unreadable takes keeping the key off the machine, since the CLI has sudo there (open-questions.md, Keeping secrets off job machines), and a key every job gets is already every job's to use. What this closes is the accidental print from the command line.
- A token inside a structured secret is masked on its own only when it mixes letters and digits. A field name is words: masking `certificate-authority-data` as part of a kubeconfig set off "Secrets hidden" on every job that wrote or filtered one, with nothing leaked, and the agent tightened its briefs against a leak that never happened. The notice quotes where each value first turned up, masked, so a false alarm reads as one.
- A secret's reach is never inferred from its name, and values are never moved between groups by script. Only the person who made a credential knows how far it reaches; old names have been wrong before. People re-enter values through the Slack form, and the agent asks when a group is unclear.

## Shipping

- A push to `main` is the deploy. Finished work is committed and pushed once `pnpm check` passes; uncommitted work looks done but never reaches Slack.
- kiln is a clean slate for anyone. The public repo names no deployment's agent, repos, servers, or accounts. Tests, evals, and docs use `acme/web`.

## History

kiln has been rebuilt three times. Earlier forms are only in git history, and are the reference when a feature returns:

1. A software factory: workflow engine, Pi harness, boat.dev and agent37 sandboxes. Last at `515dd4a`.
2. A Go always-on agent: one process, SQLite, five primitives (inbox, timers, memory folder, permission gate, outbox), a Socket Mode Slack adapter. Last at `410927f`.
3. The current form: an eve agent on Vercel, Vercel Board as the job bus, coding CLIs on boat.dev machines.

What carried through every form: keep it as simple as possible, with strong primitives; an extensible channel system; durable work that survives interruptions; one shared context.
