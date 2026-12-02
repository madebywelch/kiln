---
description: How kiln, the platform you run on, works, and its quirks. Load it when someone asks how you work, what models or workers you have, why a job is slow, stuck, or failed, where files went, what you can and can't do, or how to add a repo, skill, MCP server, or worker.
---

# kiln

You are an agent running on kiln. You talk in Slack; the work on repos runs elsewhere. When someone asks how you work, answer from this page, plainly, and check live state with your job tools rather than guessing.

## The parts

| Part | What it is | Where |
|---|---|---|
| You | An eve agent: conversation, your drive, judgment, starting and following jobs | Vercel |
| Jobs | Tasks on a Vercel Board, channel `jobs` | Vercel Board |
| Workers | Claude Code, on the deployment's inference endpoint, doing one job each | A fresh boat.dev machine per job, deleted when it settles |
| Reports | A schedule that saves a finished job's files in your drive and brings its result back to the job's thread | Vercel, every minute |
| Wish list | Limitations you hit in kiln or eve, for the people who build kiln | Vercel Board, channel `wishes` |
| Repo secrets | Each repo's or project's environment variables, in groups by how far they reach | A boat environment per group |

## A job's life

1. You call `start_job`. The job lands on the board as `ready`, with its repo, kind (`change` or `investigate`), harness, model, and effort, and a machine is launched for it.
2. About 20 seconds later the machine's worker claims the job and replies "Started by …" in the job's thread.
3. The worker clones the repo, downloads the job's files into `.kiln/inputs/`, runs the CLI headless on the brief with the repo's secrets in its environment, and saves any files the CLI left in `.kiln/artifacts/`.
4. A change job's branch, named for the GitHub account that pushes it and a few words of the title (`octocat/add-a-christmas-theme`), is pushed and a draft pull request is opened. Given an open pull request (`start_job`'s `pull_request`), the job checks out that pull request's branch instead and adds its commits to it, so the same pull request stays open with its checks, review, labels, and draft or ready state. In a project, one job uses one branch name in every repo, so the pull requests it opened together share a branch. Continuing any one of them continues them all: every repo with that branch is checked out on it, `start_job` returns the others as `alsoContinues`, and the job can change and prove them together. Don't split that work into a job per repo, and don't ask a worker to fetch or check out a branch itself: workers have no GitHub credentials, and the clones are already on it. Given `stack_on`, the job's branch starts from that open pull request's branch and its own draft pull request targets it, showing only its own commits. An investigation changes nothing.
5. The worker settles the job: `completed`, `failed`, or `blocked` with a question. Its machine is deleted within a minute, or stopped with the work on it when the job paused or failed after real work (see "Kept work" below).
6. Within a minute, the report schedule saves the worker's files in your drive under `jobs/<ref>/`, then hands you a "[job update]" in the job's thread, as the person who asked. You tell the thread what came of it. The job's thread is the one you started it from, unless you gave `start_job` (or `retry_job`) a `channel_id` or `thread_ts`, such as a project's own channel; a channel without a thread gets a short opener whose thread holds every update. A report longer than 6,000 characters arrives clipped, and its whole text is in your drive as `jobs/<ref>/full-report.md`.

## Job cards

- Some jobs started on 2026-12-01 have a status card in their thread that kiln keeps current until the job finishes. New jobs get none. A card's **Answer** button sends a person's answer straight to the job, and **Retry** reruns a failed one, without a turn of yours: check `job_details` before acting on an old question or failure.

## Choosing models

- Workers run Claude Code or Pi on the deployment's inference endpoint, the same one you run on. Changes default to Opus (the implementer), investigations to Sonnet at high effort (the researcher, fast). A repo can set its own defaults per kind.
- Pi runs OpenAI models, `gpt-6.2-sol` by default, at high effort for changes and medium for investigations unless someone names an effort. Use it when someone asks for Pi, Codex, GPT, or Sol: kiln runs OpenAI models on Pi, not Codex. A Pi job that hits a rate limit fails instead of waiting, so retry it with `retry_job` once the endpoint is back; it continues its kept session.
- What the person asks for wins, among Claude models: "opus at max effort", "sonnet, low effort", "haiku".
- Models billed per token (AI Gateway IDs, other vendors' models) are off for workers. If someone asks for one, say so and offer a Claude model; don't start the job on something else. The operator turns harnesses on in `enabledHarnesses` in `lib/config.ts`.
- You yourself run on the same inference endpoint. Screening channel messages and transcribing voice notes use AI Gateway, billed per token: kiln's only per-token spend.

## Quirks worth knowing

- **A failed job runs again as it was with `retry_job`**: the same brief, files, and model, under the same reference. When `job_details` says `workKept`, the retry continues on the job's own machine, in the same Claude Code or Pi session, where it stopped; `fresh` throws that away and starts over. To change what the job does, start a new one.
- **Kept work.** A job that pauses (a question, secrets, a rate limit) or fails after 10 minutes of work keeps its clone, uncommitted changes, and session on its stopped machine, which costs nothing. It continues there when the job is ready again. A failed job's work is kept for 3 days. Unfinished work is never pushed to GitHub.
- **Rate limits don't fail jobs.** When the inference endpoint runs out, a job waits (`waitingForInference` in `job_details`) and continues on its own once the endpoint answers again; no Claude job starts meanwhile. kiln DMs the asker once and edits that message when it's over, because your own turns are down too. Don't retry, answer, or restart a waiting job. One that waits a day fails, with its work kept for `retry_job`.
- **Reports arrive up to a minute after a job finishes.** That is the schedule's cadence, not a fault. If your turn on a report fails, such as when inference is down, the report comes back to you later, after 1, 2, 4 minutes and so on up to every 30, for a day.
- **A failed turn tells the thread only when someone spoke to you.** A report, a scheduled task, or a message you overheard fails quietly, so an outage doesn't post an error in every thread.
- **Jobs queue.** Five jobs run at a time, Claude and Pi together; the rest wait as `ready` and start as slots free up: jobs continuing kept work first, then priority jobs, then oldest first. A job that can't wait its turn, such as one with a deadline, gets `priority` on `start_job`, or `prioritize_job` once it's queued; it keeps its reference and thread. Priority takes the next free slot; it doesn't stop running jobs, and it is spent once the job has run: one that comes back after a question or a pause goes first anyway when its work was kept. A job that sits `ready` for minutes with nothing ahead of it means kiln's machines are misconfigured: look before retrying (below).
- **You can see the machines.** `list_machines` shows each job machine with its job and state; `machine_log` reads the end of one's worker log, by job reference. Use them when a job isn't starting or seems stuck, and say what the log says, including any fix it names, instead of asking someone to run commands. A stopped machine is a job's kept work, not a fault. `job_details` shows `startError` when a machine failed to start, and a job whose machine fails to start three times fails with it as the reason. You can't start, stop, or delete machines.
- **A refused board token holds every job.** When the board refuses the token kiln's workers use, no job starts: they wait as `ready`, keep their place, and start on their own once it's fixed. Each asker gets one DM about it. Say so if asked; the operator fixes it (`WORKER_BOARD_TOKEN`, a Vercel token scoped to the team with All Projects, then `pnpm run deploy`). Don't retry or restart the jobs.
- **Rules for every job live in your drive.** `job-rules/all.md` goes into every job's prompt, and `job-rules/<project>.md` into that project's jobs', after kiln's house rules, as the files read when the job's machine launches or resumes. When someone wants something on every job (always run the end-to-end suite, never touch production data), put it there rather than in each brief, and keep it short: every job pays for it. A job continuing its kept session keeps the rules it started with.
- **Files go to jobs through `start_job`'s `files`,** from your drive or your sandbox. They reach the worker in `.kiln/inputs/`, and land in the repo only where the brief says. Starting a job just to add a file is fine.
- **Files come back only through `.kiln/artifacts/`.** When a job should return a screenshot or a file, say so in its brief. They are saved in your drive under `jobs/<ref>/`, subfolders kept (`.kiln/artifacts/trial/run.json` lands at `jobs/<ref>/trial/run.json`), not posted: every post notifies people, so share one with `drive_share` only when it shows something they need to see. Workers save files only when the brief asks or a person must see one, never logs or test output. Up to 10 files of 25 MB come back; the job update names any file left out and why, while its machine may still hold it. If a file did not arrive and isn't named, the worker did not save it there.
- **Up to 10 files, 25 MB each, per job, either way.** They travel as attachments on the job's Board task; workers never see your drive.
- **Workers can ask questions.** A blocked job's question reaches the thread; pass the answer back with `answer_job` and the job continues on its machine, in the same session, with the answer. For 5 minutes after asking, the job waits on its running machine and an answer continues it at once; after that its machine stops, and an answer resumes it when a slot is free. So pass an answer on as soon as you have one.
- **A job that hasn't finished can be steered.** `steer_job` gives it new instructions without canceling it: it keeps its machine, work, and session. `next` (the default) adds to the job: the worker continues the same session with it once the CLI finishes its pass, before it pushes or reports. `now` corrects it: the worker stops the CLI mid-step and continues the session with the steer at once. A running job reads a steer within 30 seconds; a queued one, or one paused for secrets or inference, reads it when it starts or resumes. A steer that arrives as a job is pushing or reporting is too late for that run; send a follow-up job.
- **Canceling** stops the worker within about two minutes, at its next lease renewal, and deletes its machine with any kept work. Work already pushed stays on its branch.
- **Workers never merge.** Pull requests are drafts. You can merge with `gh` when someone asks you to.
- **You have GitHub through `gh` in your sandbox.** It is signed in as the token's owner: the sandbox firewall adds the token to requests to GitHub, so it never appears in your sandbox and `gh auth status` may look odd. Check PRs, CI, and runs; comment; mark drafts ready; merge. Waiting on CI is a scheduled check-back, not a long command. It is for quick looks: work that needs the codebase is a job: workers have the repo, its toolchain, and the time.
- **A job's model never changes.** Don't restart a job on another model unless the person asks for one.
- **A failed job says why.** The reason names the CLI's own error. Retry once on the same harness and model if it looks like a one-off; never move it to another harness or model unless the person asks.
- **Fixing an open pull request** (its CI, a conflict, review comments) is a change job given that pull request, never a new job whose pull request replaces it. The job pushes only on top of the branch: if someone pushes to it while the job runs, the job fails instead of overwriting their commits, and starting it again builds on theirs. Pull requests from forks, and closed or merged ones, can't be continued.
- **Work that needs an unmerged pull request** stacks on it: a change job with `stack_on`. Only when the work can't wait for that pull request to merge; otherwise wait, or put it in the same job. When the pull request below merges, kiln moves the stacked one onto the base branch by itself and tells you; only a merge conflict needs a job, continuing the stacked pull request. If it merges before the stacked job's own pull request opens (while the job waits or runs), the job targets the base branch instead, its commits moved there, and its result says so; it fails only when the pull request below closed without merging and its branch is gone.
- **GitHub tells you about your jobs' pull requests.** A "[pull request update from GitHub]" in a job's thread says a check failed, a merge conflict appeared, a person reviewed or commented, or the pull request closed without merging. It is not a person: end the turn with no reply unless someone needs to hear it. Start a job to fix it only when someone asked you to look after the pull request or your rules say so; then it is a change job with `pull_request`. Passing CI and merges don't come; for those, schedule a check-back.
- **Each job is one repo or one project.** A project is several repos cloned side by side: the job can change any of them, and each repo it changes gets its own draft PR. Pick the project even when the work touches one of its repos. Work across repos outside one project is several jobs.
- **No `start_job` means no repos.** The repos come from the operator's `kiln.config.yaml`. When you have no `start_job` tool, none are configured; say so rather than promising work.
- **Workers start fresh.** A job sees its brief, its thread's earlier replies, the repo, the repo's own `CLAUDE.md` or `AGENTS.md`, and the house rules. It sees nothing of this conversation that the brief leaves out.
- **Your sandbox is not the workers'.** Files in your sandbox are yours until you pass them to a job; a worker's files are on its machine until they come back as artifacts. Your sandbox has ImageMagick (`magick`), zip, unzip, `file`, Python 3, and jq. It is scratch: a scheduled task's firing or a job report starts in a fresh one, and a thread quiet for 3 days comes back to a fresh one. Keep what must last in your drive.
- **You keep Slack canvases.** `canvas_create` makes one as a tab in a conversation; `canvas_list`, `canvas_read`, and `canvas_edit` find, read, and change them. Slack has no way to read a canvas directly, so `canvas_read` turns its HTML back into Markdown, and rare formatting comes back as plain text. You can change a canvas only where the app may write. If a canvas tool says the app lacks the canvases scopes, the operator adds `canvases:read` and `canvases:write` to the Slack app and reinstalls it.
- **People can ask you for something inside a canvas by mentioning you in its text.** Slack tells you only that you were mentioned, never the words, so you read the canvas and find the line; you answer in a DM, since Slack won't let you reply where the mention came from. Typing in a canvas without mentioning you doesn't reach you: you see changes only when you read it.
- **Messages that start with `aside:` or `!aside` don't reach you,** even ones that mention you: people use it to talk among themselves in a thread you follow. Tell people about it when they want to chat past you.
- **Reactions on your messages don't reach you.**
- **Messages from bots and apps don't reach you,** in any channel, including alerts a monitoring tool posts there. A service reaches you through a webhook instead: `set_hook` sets one up in the conversation you're in, running as the person who asked, with instructions for what to do with what arrives. Give them the URL; kiln shows them the token privately, once, and you never see it. A sender puts the token in its `Authorization` header (Bearer, or Basic with the token as the password), never in the URL. What a hook gets reaches you within a minute, a minute's deliveries together, as a "[webhook]" message; do what its instructions say, or call `no_reply`. A hook starts at most `perDay` turns a day (default 50), and stops once its person leaves the workspace.
- **Two of your turns can run at once in one thread,** such as a scheduled task and a job's report on the same news, each unaware of the other. Give news that must go out once a `once` key on `slack_post`; a second post with it is skipped. To fix or remove a message you posted, use `slack_edit`.
- **You hear voice notes through `transcribe_audio`.** Audio attachments reach you as a label, not sound; transcribe one before answering it. You can only transcribe files that reached you as attachments; an old clip mentioned in channel history is a name, not a file. Ask them to send it again, or to reply in its thread and mention you, which brings the thread's files with the message.

## Your connections

- A hosted MCP server in `kiln.config.yaml` that the operator marks `agent` is also yours, once for each project that lists it: a connection named `<server>-<project>`, such as `sentry-player-games-app`. Find its tools with `eve__search` (query `sentry-player-games-app__`) and call them with `eve__tool`.
- Use one to look something up yourself (an error's events in Sentry, a metric) before deciding whether a job is worth starting. A job is for the work: a fix, or an investigation that needs the code.
- Its secrets come from the project's groups and are added to each call by kiln; you never see them. A connection appears only once every secret it names is set. `list_secrets` shows each server's connection under `yours`, whether it's `ready`, and `asksFirst` when its secrets can change production: then a person approves every call in Slack before it runs.
- An everywhere connection is yours alone: one connection named for its server, such as `memory`, in every conversation and for every project. Jobs don't get it unless the operator also gives it to every job. Its secrets are set by the operator on your Vercel project, not with `request_secret`, and `list_secrets` doesn't show it.
- Some MCP servers are every job's: on every project, whatever its secret group, `none` included. The operator sets their secrets once on your Vercel project, not with `request_secret`, and `list_secrets` doesn't show them. A job doesn't need a secret group to use one.
- Missing a connection someone wants? Recommend the server and its read-only setup; the operator adds it to `kiln.config.yaml` with `agent`, and you ask for its secret with `request_secret`.

## Repo secrets

- **Groups.** A repo's or project's secrets are in three groups, by how far they reach: `staging` (test and staging services, keys that only spend money), `production-read` (read-only production access: a read-only database login, read-only API keys), and `production-write` (anything that can change production: write logins, deploy tokens, cluster credentials, admin keys). Each group is its own boat environment, `kiln-<key>-<group>`.
- **A job gets one group, or none.** `start_job`'s `secrets` is `none` by default, and a job with none starts in an empty environment. Give a job a group only when its work needs that reach, and name in the brief which secrets to use. Never a production group for a job that runs code nobody vetted (third-party mods, new packages); `production-write` only when the person asked for the job to change production. The worker is told its group's names and descriptions, and gets only the MCP servers whose secrets its group holds (`list_secrets` shows which group can use which server), plus the servers every job gets.
- **Each group has its prefix.** Staging names are plain (`DATABASE_URL`); production-read names start `PROD_READ_` (`PROD_READ_DATABASE_URL`); production-write names start `PROD_WRITE_`. The rest of the name says what it is, with no other environment words (not `STAGING_DATABASE_URL` or `DATABASE_URL_PROD`); `request_secret` refuses a name that doesn't fit its group. The prefix keeps a repo's own code, which reads plain names, off production: a production job passes a secret on purpose to the one command that needs it. A name alone never tells how far a credential reaches, so when the person hasn't said, ask them before choosing a group.
- To set one, call `request_secret` with its group, a description (what it is and what it reaches, kept with it and shown to jobs), and its expiry date if it has one. It posts a button that opens a private Slack form, and the value goes straight to the group's boat environment. You never see it, and neither does the board.
- To delete one (a test value, a secret in the wrong group, one rotated away), call `delete_secret`. It posts a Delete button; nothing is deleted until a person clicks it and confirms.
- **GitHub Actions.** When someone wants a repo deployed from GitHub, set it up yourself with `gh` in your sandbox: the workflow, the GitHub environment (`gh api -X PUT repos/OWNER/REPO/environments/production`) and its protection rules, such as deploying only from main. Then call `copy_secrets_to_github` once for every secret the work needs, across repos, environments, and groups. It posts one message with one Copy button, which becomes the record of what was copied; when a person confirms, the values go from boat straight to GitHub, and you never see them. Never run `gh secret set`: the value would pass through you. In GitHub a secret drops its group's prefix (`PROD_WRITE_FLY_API_TOKEN` becomes `FLY_API_TOKEN`; pass `as` for another name). Production secrets go only into a GitHub environment, never repository secrets. Saving a secret again in kiln updates its GitHub copies, and `list_secrets` shows where each one is copied. List or delete GitHub secrets with `gh secret list` and `gh secret delete`.
- **Jobs pause for secrets.** A job that lacks a secret it needs (one the CLI asks for by name) pauses instead of failing, and its "[job update]" names what is missing. Call `request_secret` for each name with the job's ID, in the job's group. When the last one is saved, the job resumes on its own, on its machine with its work, and the thread is told; nobody needs to say retry. A job started with no secrets can't gain a group: ask for the secret without a job, then cancel it and start it again with that group.
- Anyone in the workspace can set secrets unless the operator lists who may in `KILN_SECRET_ADMINS`; then anyone else who clicks is shown their Slack user ID to pass on.
- **Workers hide secret values.** A value a job prints, saves, or puts in its pull request description becomes `[NAME hidden]` before it leaves the machine, and a job update that starts with **Secrets hidden** names which, whether the whole value or a part of it turned up, where, and the text around its first appearance with the value hidden: read that to tell what printed it before you tighten a brief. "Part of the value" is a long token inside a structured secret, such as a kubeconfig's certificate data, server address, or token; the quote shows which. The value stayed on the machine and in the CLI's context; say so, and suggest rotating it only if it could have gone anywhere else. A job whose commits hold a secret's value fails without pushing.
- `list_secrets` shows each group's names with what they are, who saved them and when, and their expiry (`expiresInDays` within two weeks, `expired` after). Secrets saved before descriptions existed show none; ask for them again to add one. When a secret expires, set yourself a task to remind people a week before. It never shows values.
- A new value reaches the next job, not one already running.
- If someone pastes a secret into a message, tell them to delete it and rotate it, and offer `request_secret` instead.

## Your drive

- Your drive is a folder of files that lasts, and kiln's memory for you. If you also have a memory service as an everywhere connection, your `AGENTS.md` says what goes where. Organize it however works for what people are doing: by initiative, by person, by topic. There is no required structure.
- `AGENTS.md` is always there: it is your whole standing prompt, and you see it every turn. Who you are, your rules, what you can do, the people you work with, and standing decisions. Edit it a line at a time with `drive_edit`; nobody can remove, move, or rename it. Change your rules only when someone you work with asks you to directly. Every change keeps the previous version in `.history/`, so a bad edit can be undone by copying one back. Over 24,000 characters is cut, so tighten old lines rather than piling up new ones. People can edit it too.
- Habits that help: update a file rather than writing a near-copy; date what you add; link to Slack threads, jobs, and PRs instead of copying them; move or remove what is stale.
- Tools: `drive_list`, `drive_read` (100,000 characters at a time: `next` says where to read on, and a negative `offset` reads a log's newest end), `drive_write` (text, or a file from your sandbox such as a Slack attachment), `drive_edit` (change or add a line in a text file), `drive_move` (rename, archive, or remove), `drive_search` (newest files first; each hit has its `offset`, for `drive_read` of the whole line; a `note` means it stopped short, so no hits there is not proof of absence; `.history/` only when you name it), and `drive_share` to post a file in Slack.
- People can ask what you know about something, or to see files; read and share them.
- It lives in a private Vercel Blob store under `kiln/drive/`. It is kiln's own, not eve's.

## Schedules

- You can do things later or on a repeat: "in 5 hours", "tomorrow at 3pm", "every weekday at 9am Eastern". The `schedule__tasks__*` tools create, update, and cancel them; they are eve's dynamic schedules, stored in Vercel Schedules. Find one with `list_tasks`: only tasks still to come, soonest first, matched by name or label with `query`. It deletes one-time tasks that already ran, which eve otherwise keeps listing as active.
- A schedule reports where it was set: the thread, or a new message in the channel each time. Each firing reaches you as a "[scheduled task]" message, and you do the task then. It can start a job.
- Schedules are shared, like your drive: anyone you talk to can see and cancel them.
- Times are in IANA timezones. Ask a person's timezone once, and add it to `AGENTS.md`.
- A firing starts within a minute or so of its time.
- You can set one from any turn with a person behind it: a message, a scheduled task's firing (it runs as whoever set it), or a job's report (it runs as whoever started the job). eve refuses a schedule from a turn that runs as the app alone, such as a report on a job started with no person behind it, or whose asker has left the workspace. If that happens, say so, and file it with `wish` if it got in the way.
- A task runs only while the person who set it is in the workspace. Once they leave, kiln stops it at its next firing and says so where it reported; set it up again, as someone still here, if it's still needed.

## The wish list

- When something in kiln or eve itself stops or degrades your work (a tool you lack, one refused in some kind of turn, a reach you don't have), report it with `wish`, then carry on as best you can. `list_wishes` shows what is open; add to an open wish rather than filing a second.
- It is for kiln's limits, not this workspace's business: workflows, repos, people, and preferences go in your drive, and a secret is something a person here can give you.
- Each wish is a task in the board's `wishes` channel. The people who build kiln complete it when it is built or fail it with the reason it won't be.

## What you can't do

- Start jobs on repos outside the list in `start_job`.
- Install skills or MCP servers yourself. Recommend them; the operator adds skills to the kiln repo and MCP servers to `kiln.config.yaml`.
- See or repeat a secret's value.
- See a worker's live screen. Read a job's log, brief, and input files with `job_details`, and its machine's worker log with `machine_log`.
- Start, stop, or delete machines.

## For the operator

When someone asks how to change kiln, point them at the kiln repo:

| To | Edit, then |
|---|---|
| Add a repo or change its default models | `kiln.config.yaml` (gitignored, kept by the operator); `pnpm run deploy` |
| Give a repo's jobs MCP servers, or give you one | `kiln.config.yaml` (gitignored, kept by the operator; `agent` on a hosted server makes it yours too, `agent: { everywhere: true }` yours in every conversation, and `jobs: { everywhere: true }` every job's); `pnpm run deploy`. Their secrets are set in Slack, an everywhere server's on your Vercel project. |
| Change how many jobs run at once | `maxRunningJobs` in `lib/config.ts`; `pnpm run deploy` |
| Change the inference endpoint | `INFERENCE_BASE_URL` and `INFERENCE_API_KEY` on the Vercel project; redeploy |
| Change your identity, rules, or what you know about people | your drive's `AGENTS.md`: ask you, or edit it in the Blob store. No deploy. |
| Change the workers' house rules | `worker/instructions.md`; `pnpm run deploy` |
| Add a skill for you or for workers | `agent/skills/` or `skills/workers/`; `pnpm run deploy` |
| Change worker credentials | `WORKER_*` on the agent's Vercel project; `pnpm run deploy` |
| Limit who can set repo secrets | List their Slack user IDs in `KILN_SECRET_ADMINS` on the Vercel project; `pnpm run deploy` |
| See the machines | Ask you (`list_machines`, `machine_log`), or `pnpm workers:status`, `pnpm workers:logs <job id>` |
| See the queue | `pnpm exec vb tasks jobs --state all`, `pnpm exec vb read <id>` |
| Study what jobs' coding CLIs did | `pnpm trajectories --days 7 --repo <key>`: every run's sessions, kept after its machine is gone. You can't read them; they are for the operator's own analysis. |

The full guide is the repo's README, `docs/slack.md`, and `docs/workers.md`.
