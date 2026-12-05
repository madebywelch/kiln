# Field notes

Facts about the services kiln runs on, found against the real thing rather than the fakes. Each cost debugging time once. Check here before rediscovering one.

## boat.dev

- Kept work needs the account's snapshots setting on and zero data retention off. With snapshots off, creating a machine with `snapshots: true` fails `409 snapshots_off_for_account`, and a stop erases the machine (GET returns 404 right after); kiln falls back to machines without snapshots and logs `machines.snapshots_off`. With zero data retention on, a stop erases data instead of keeping a snapshot. If kept work stops working, check both settings first.
- A resumed machine doesn't run its setup script or create-time `files` again, and its processes are gone after about 10 minutes stopped. It stays on the environment version it started with unless upgraded (`POST /environments/{id}/upgrade {agentIds}`).
- A per-machine `env` is exported into every login shell on the machine, so worker credentials never go there.
- A new environment starts with every pass switched on; kiln's secret environments turn all but secrets off.
- `POST /environments` doesn't return the environment it made; read it back by listing.
- `envContents` double-quotes values that contain spaces or symbols.
- kiln's key needs `environment.write` to manage secret groups; without it, environment writes fail with 403. An API key can't delete machines it didn't create.
- Cold start to a ready worker: about 21 seconds.
- A machine is a full VM with its own kernel, and `user` has passwordless sudo (dockerd runs too), so anything on a machine, a file, an environment, or a local proxy's memory, is readable by the coding CLI. Hiding a secret from the CLI means keeping it off the machine.
- boat's "custom APIs" (`PUT /credential-profiles/{profile}/custom-apis/{name}`, body `{value, baseUrl}`) keep a secret off the machine: with the account's credential proxy on, the machine gets `<NAME>` as a placeholder and `<NAME>_BASE_URL` as a proxy URL, and boat swaps the real value into any header or the query string of requests sent to that URL. Not transparent: code must call the proxy URL. Placeholders change at every start. The proxy switch is per account, and an environment picks its profile with `credentialProfileId`. Managing profiles takes `account.admin`, which kiln's key lacks (403 `api_key_action_forbidden`).
- boat also enforces egress policy outside the VM (`open`, `deny`, or `allow` with up to 100 domains), per machine or environment; changing it takes `network.write`.
- The image has no Pillow for its Python; `uv run --no-project --with pillow python3 ...` fetched it in about a second and reused its cache after (uv 0.12.0, 2026-12-02). `uv` is on a job's PATH.
- The image (Ubuntu 24.04, x86_64, 2026-11-29) has Python 3.12, pip, and `uv` at `/home/user/.local/bin/uv`, but no `uvx` or `pipx`: run a Python CLI as `uv tool run --from <package>==<version> <cli>`. A 20 MB CLI took 12 seconds to fetch and start the first time, instantly after.

## agent37 (the factory era)

- Its exec API is synchronous, caps output at 512 KB, and doesn't stream. The factory ran the job under `setsid` and polled base64 chunks of 160 KB.
- The stock image runs under gVisor. Creating an instance needs a day of balance in the wallet.
- Never touch instances kiln did not create.

## Claude Code

- It writes its session `.jsonl` even when the first model call fails, so `--resume` has a session after a 429 on the first request.
- A session killed mid-tool-call (SIGTERM to the process group during a Bash call) resumes with `--resume` and a new prompt: the interrupted call's result is `Exit code 137`, and the model named the command it had been running (2.1.334 on haiku, 2026-12-02).
- Its prompt cache TTL is the `promptCacheTtl` setting (`"5m"` or `"1h"`), and `subagentPromptCacheTtl` for subagents and helpers; the environment's `CLAUDE_CODE_PROMPT_CACHE_TTL` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` override them. Unset, it is 5 minutes on an API key, as jobs run. Checked on 2.1.332, the version boat's machines ran on 2026-11-30.
- `idleCompaction` (default on) compacts a long session by itself as its cache nears expiry, but arms only when the last request was cached for an hour, so it never ran on jobs' 5-minute cache.
- Each assistant message's `usage.cache_creation` splits cache writes by TTL (`ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`): the way to see which TTL a run got.
- The deployment's endpoint honors a one-hour TTL: a request with `cache_control: {type: "ephemeral", ttl: "1h"}` came back as `ephemeral_1h_input_tokens` (2026-11-30). Two identical bare requests in a row didn't share a cache (the second wrote it again), while Claude Code sessions on the same endpoint read about 29 times what they write.

## Pi

Checked on 1.7.0 (2026-12-02), from a laptop against the deployment's endpoint:

- The npm package is `@earendil-works/pi-coding-agent`. Installed, it is 164 MB, mostly provider SDKs (OpenAI's 34 MB, Anthropic's and Google's 14 and 13); it runs with `--ignore-scripts`.
- Pointing the built-in `openai` provider at another host in `models.json` (`baseUrl`, and `apiKey: "$NAME"`, read from the environment) keeps Pi's catalog models: `gpt-6.2-sol` ran on the deployment's endpoint at `--thinking max`, with tool calls. An ID the catalog lacks gets a warning ("Using custom model id") and is sent as is; the endpoint's refusal came back on stderr as `OpenAI API error (400): ...`, exit 1.
- `--print` writes only the final message to stdout. stderr carries warnings too, such as `--session-id` creating a new session.
- `--session-id <id>` creates a session under that ID, or opens the one with that ID for the same working directory: a second run recalled a word from the first. Sessions are files at `<agent dir>/sessions/--<working directory, / as ->--/<time>_<id>.jsonl`. A run also leaves an empty `auth.json` and a `models-store.json` in the agent dir.
- A session killed mid-tool-call (SIGTERM to the process group, exit 143) continues with the same `--session-id` and a new prompt; the model named the command it had been running.
- A stdio MCP server in `<agent dir>/mcp.json` worked untold: GPT called it through `codemode`, Pi's default exposure for MCP tools.
- boat's image ships Pi at `/usr/local/bin/pi` (1.7.0 on 2026-12-02) and Node 24.22.1. On a boat machine, installing kiln's own copy in `~/.kiln/pi` took 29 seconds; the setup line now links the image's Pi there instead when it is the pinned release (0 seconds), and installs only another release (1.6.1 took 6 seconds), leaving the image's Pi alone. Pi ran through the link.

## Revyl

- Its CLI (0.2.104) reads `REVYL_API_KEY` and takes its API host from `REVYL_BACKEND_URL` (default `https://backend.revyl.ai`), so it can be pointed at a credential proxy. Whether all its traffic goes through that host is unchecked.

## ring0.run

Checked against live `api.ring0.run` on 2026-12-04 (`micro` tier: 1 vCPU / 2 GiB / 25 GiB, Ubuntu 24.04.5 LTS):

- Warm-pool microVM claim takes ~180 ms when capacity is free; when bare-metal nodes are full (for example during concurrent GitHub Actions runner bursts), `POST /sandboxes` returns `429 resource_exhausted`. `lib/ring0.ts` retries `429`/`503` with bounded exponential backoff. The retries last about 15 seconds; when they run out, the tool call that needed a new microVM fails (`ring0 createSandbox: 429 resource_exhausted no compute node currently has capacity for 1 vCPU / 2048 MiB RAM`) and the agent's next call tries again. In production on 2026-12-04 this failed 4 of 150 `bash` calls, in 2 of 15 traced sessions; one session waited almost 3 minutes for its microVM.
- The base Ubuntu 24.04 image runs as `root` with `HOME=/root`, `PWD=/`, and preinstalls `bash`, `git`, `node`, `npm`, `python3`, `jq`, `curl`, `file`, `sudo`, and `apt-get`. `/workspace` does not exist until created (`mkdir -p /workspace`), and `gh`, `imagemagick`, `zip`, and `unzip` are installed during `prepare()`. Passing a missing or non-directory `cwd`, or hitting `timeout_secs`, on `POST /commands` currently returns a Cloudflare `502 Bad gateway` (though `timeout_secs` does kill the guest process; `POST /commands/stream` handles `timeout_secs` cleanly with `exit_code: 124`).
- `POST /sandboxes` allows duplicate `name`s (`201`). `Ring0Sandbox.start()` re-lists matching live sandboxes oldest-first and destroys newer duplicates to guarantee Eve's cross-process idempotency.
- `POST /sandboxes/{id}/commands` and `POST /sandboxes/{id}/commands/stream` run under a Bash login shell whose profile re-exports boot `env_vars` over per-request `env`. `Ring0Sandbox.spawn()` prepends explicit `export K='V'` statements inside `bash -lc` so per-call `env` overrides boot variables as Eve requires.
- `POST /sandboxes/{id}/commands/stream` emits incremental Server-Sent Events (`event: stdout`, `event: stderr`, `event: exit`) with JSON `{ data, done, duration_ms, exit_code }`, defaults to a 60-second `timeout_secs` when omitted, ignores `stdin`, and does not kill the guest process when the client aborts the HTTP stream. `Ring0Sandbox.spawn()` passes `timeout_secs: 600` (configurable via `commandTimeoutSecs`), streams live chunks from it, and records a PID file to kill the remote process tree on `kill()` or `AbortSignal`.
- `PUT /sandboxes/{id}/files` auto-creates missing parent directories and takes numeric `mode` (`u32`), but currently enforces Axum's default 2 MiB body limit (`413 "Failed to buffer the request body: length limit exceeded"`), which caps base64 uploads at ~1.4 MiB raw, and returns `502` when targeting an existing directory. `Ring0Sandbox.writeFiles()` uses `PUT /files` up to 1 MB raw and chunks larger files through `POST /commands` `stdin` into `base64 -d` + atomic `mv`. `GET /sandboxes/{id}/files` with `Accept: application/octet-stream` streams 3+ MB raw binary files cleanly (`200`), but currently returns a Cloudflare `502 Bad gateway` for missing files, broken symlinks, and directories instead of `404`/`400`; `Ring0Sandbox.readFile()` falls back to a stat probe (`[ ! -e ]` -> `null`, `[ -d ]` -> `EISDIR`) on `404`/`400`/`502`.
- `DELETE /sandboxes/{id}` runs `zfs destroy -r` on the VM's zvol, destroying snapshots taken from that sandbox even when `upload_to_r2: true` was set (`from_snapshot` then fails `409 failed_precondition: dataset does not exist`). Keeping the template builder microVM `stopped` (`POST /stop { take_final_snapshot: false }`, `$0/sec`) keeps its ZFS snapshot cloneable, and `prepare()` checks that a cached template snapshot's `sandbox_id` still exists before reusing it.
- `POST /sandboxes/{id}/hibernate` returns `200` on a running VM (preserving live RAM processes and writing `/run/ring0/restore.json` on wake) and `409 failed_precondition` (`SANDBOX_STATE_HIBERNATED`) if already hibernated. `POST /commands` and `GET /files` against a hibernated VM return `409 failed_precondition` rather than auto-waking; `Ring0Sandbox` catches that and calls `POST /wake` once. `POST /wake` is idempotent (`200`, `wake_ms: 0` when already running) and preserves the active network policy.
- Safe YOLO `network_policy` supports `outbound: "open"` alongside `credentials` rules: unlisted domains pass through untouched (`200`), while listed domains go through the host TLS proxy with guest CA env vars (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `GIT_SSL_CAINFO`, `REQUESTS_CA_BUNDLE`, `AWS_CA_BUNDLE`) and `/etc/gitconfig` (`url.https://github.com/.insteadof=git@github.com:`) installed automatically. Both `secret:<VAULT_NAME>` (enforcing per-secret `allowed_domains` with `403 secret_domain_not_allowed`) and raw `secret_ref` (redacted as `[REDACTED]` in API responses) work. Non-empty `placeholder` performs substring replacement inside the matching header (`Bearer <ph>` and `token <ph>` both keep their prefix); empty `placeholder: ""` injects or cleanly overwrites the header unconditionally (case-insensitively, without duplicating) even when the client sends no `Authorization` header. `methods`, `path_prefix`, `budgets`, and `PUT /network-policy` hot updates all enforce cleanly.
- `hard_ttl_secs: 259200` (3 days) is accepted on `POST /sandboxes`.
- `@ring0/eve-adapter@0.1.0` did not implement Eve 1.6's `defineSandboxProvider()` contract, so kiln implements its own provider in `lib/ring0-sandbox.ts` (and Eve 1.6 provider support was contributed upstream in `ring0run/eve-adapter#1`).

## Vercel

- Sensitive environment variables can't be pulled: `vercel env pull` gives a placeholder. Local runs that need one (the inference endpoint, for evals) take it in `.env.local` by hand.
- Vercel CLI 67 ships as a native binary and takes an environment as `--environment`, not a bare word after the name.
- The Vercel CLI never reads `.gitignore`. `vercel deploy` (and so `eve deploy`) uploads the whole working tree but its own short ignore list (`node_modules`, `.git`, `.env.local`) and what `.vercelignore` names: with no `.vercelignore`, that is `.env`, `kiln.config.yaml`, and every downloaded trajectory, into the deployment's source, kept as long as the deployment is. None of it is built into what the deployment serves. `.vercelignore` is a symlink to `.gitignore` (`test/deployment.test.ts`), and applies to a push's build as well. A deployment made by `pnpm run deploy` before the link existed still holds those files in its source: delete it, or rotate what its `.env` held.
- Vercel Sandbox defaults to 2 vCPUs and 4 GB when eve sets no size. Provisioned memory is billed for as long as a sandbox runs (about $0.021 per GB-hour), whether or not it does anything. A persistent sandbox snapshots its disk every time it stops (about 300 MB for the agent's, billed at $0.08 per GB-month) and keeps every snapshot until 30 days after its last use, unless it has `keepLastSnapshots` (1 to 10; evicted ones are deleted unless `deleteEvicted: false`) or a shorter `snapshotExpiration`, set when it is made or with `update`. `update` doesn't resume a stopped sandbox, and it moves `updatedAt` but not `statusUpdatedAt`. Setting `keepLastSnapshots` with `update` evicts the extra snapshots at once, not at the next snapshot as the SDK's comment says. Deleting a sandbox leaves its snapshots unless `deleteOrphanSnapshots`. Vercel removes a sandbox that can't resume after 14 days unused. A listing page holds at most 50. Checked 2026-12-01.
- Board's `thread(id, { after })` takes the ID of a message in that thread and returns the replies after it; a read's `cursor` there fails with "after: 7 isn't a message of this thread". A reply takes labels of its own, which count toward that reply's 16, not the root's.
- Board refuses a write that would leave a message more than 16 labels: `BoardError: A message takes at most 16 labels.` Its own `board.` labels don't count. A label value holds at most 256 bytes. The local backend (`local({ memory: true })`) enforces neither limit. Whether a label write's `unset` makes room for its `set` in the same write is unchecked (2026-12-01).
- Vercel's request logs carry each request's path (`requestPath`), so a secret in a URL ends up in logs that every project member reads.
- The `vercel logs` window is short (about 12 hours on Pro). Use `--environment production --since 12h --json`.

- Blob presigns uploads with the project's OIDC token, no read-write token needed: `issueSignedToken({storeId, pathname, operations: ["put"], validUntil, maximumSizeInBytes})`, then `presignUrl(token, {operation: "put", pathname, access: "private", allowOverwrite, ...})`. A bare `PUT` of the bytes to the URL uploads; it refuses another path (403), a larger body (403), and, unless `allowOverwrite`, an existing blob (400). `validUntil` may be at most 7 days out (checked 2026-11-29).
- Blob's `put` with `allowOverwrite: false` is an atomic create: of two concurrent puts to one new path, exactly one succeeds (checked 2026-11-29). The refusal is a plain `BlobError` with only a message to tell it apart, so `blobDrive.create` asks `head` whether the blob exists instead.

## eve

- A dynamic schedule's firing (`tasks`) always starts a new session, even when it posts into an existing thread.
- eve names a Vercel sandbox after its session ID, so a new session means a new sandbox.
- It starts a session's sandbox when the session first uses it (a sandbox tool such as `bash`, a file attachment, a file in a tool result), not when the session starts. Its one eager start is prewarming, which runs only for a session created without a first message (a frontend's `prewarm`, `eve dev`'s session create). A Slack message or a schedule's delivery creates its session with the message, so kiln's sessions never prewarm. `idleTimeoutMs: 0` turns prewarming off; otherwise it only sets how long a used sandbox keeps running after its session goes idle. Checked in eve 1.6.1 (`context/providers/sandbox.js`, `execution/session/program.js`, `execution/session/owner-boot.js`) and in production on 2026-12-04: each of 15 traced sessions got its microVM seconds after its first `bash` call, none before.
- During a turn a schedule started, the `session` it passes to the sandbox selector and to a provider's `start()` carries `schedule`, though their type (`SandboxSelectorContext`) leaves it out. It sets `schedule` per turn and clears it on the session's next message, so a person's later turn in the same session has none (checked in eve 1.6.1: `execution/sandbox/ensure.js`, `execution/session/turn-step.js`). When a session's sandbox is gone, the next use starts a fresh one, logged `session sandbox is gone, starting a fresh one`.
- It deletes a session's sandbox only when the session ends: after `limits.sessionTimeoutMs` without a turn, 30 days by default. It limits snapshots only on its tool sessions' sandboxes (the newest one, for a day). Session sandboxes are named `eve-sbx-vercel-…`, templates `eve-sbx-tpl-vercel-…`.
- Its sandbox template is built by `eve build` from the environment's `vercel` options, which are part of the template's key. The runtime never rebuilds a template whose snapshot expired: sessions fail with `SandboxTemplateNotProvisionedError` until the next deploy. A session whose own sandbox is gone, or whose snapshot expired, gets a fresh one, logged `session sandbox is gone, starting a fresh one`.
- Its generated `schedule__<name>__list` keeps one-time schedules that already fired, as active. kiln's `list_tasks` lists what is still to come and deletes the spent ones.
- `decide()` with no model uses a Gateway model. Channel screening (`agent/lib/ambient.ts`) still does, as does voice-note transcription.
- Its MCP client (the bundled `@ai-sdk/mcp`) never follows a redirect. A connection whose server redirects fails to load its tools with `fetch failed`; only the function's log (`failed to load connection tools`) shows the cause, `unexpected redirect`. A server's `url` must be its final address. Mem0's is `https://mcp.mem0.ai/mcp/`: an authenticated request to `/mcp` is redirected there, but a bad key gets its 401 first, so probing with a fake key doesn't show it.

## Slack

From Slack's docs and others' published tests, not yet checked against kiln's workspace (2026-12-01):

- No API method returns a canvas's content. `files.info` on a canvas ID gives `url_private_download`, and a `GET` of it with the bot token returns the canvas as HTML (Slack files canvases as `quip`, `application/vnd.slack-docs`). `canvases.sections.lookup` returns only section IDs.
- `canvases.create` with `channel_id` adds the canvas as a tab in that channel; if the tab can't be added, the canvas is still made and the answer carries the warning `failed_adding_canvas_to_tab`. Free workspaces must pass `channel_id`, and get one canvas tab per channel (`free_team_canvas_tab_already_exists`).
- `canvases.edit` takes one change per call; a section is one block (a heading, a paragraph, a list), so replacing a heading's section replaces the heading alone. A refused change says why in `detail` (`canvas_editing_failed`).

Checked in kiln's workspace (2026-12-02):

- A bot without Slack's agent features can post `plan` blocks: kiln's job cards went out with `chat.postMessage` and were edited with `chat.update`, a new `block_id` each time as Slack asks. Slack shows a plan collapsed to its title.
- Typing a mention of the app into a canvas's text reaches it as `app_mention` in a conversation whose ID is the canvas's with `F` swapped for `C` (`F0ABC` becomes `C0ABC`), named after the canvas. Its text is only `<@app> was mentioned in a canvas`: not the line, nor where it is. Deleting the line afterwards doesn't take the event back. The bot can't see that conversation: `conversations.history` returns no messages, `conversations.replies` on the mention answers `thread_not_found`, and `chat.postMessage` into it answers `restricted_action`. Each mention is its own top-level message there, so eve starts a session for each. The mention stays in the canvas: kiln's conversion of the downloaded HTML read it as `[@U…]`, the user ID in brackets, which kiln now turns into the `![](@U…)` the canvas tools write. Unchecked: whether a mention in a canvas comment does the same. Slack's own way to read comments, `agents.conversations.getCanvas`, works only on canvases of Slack code channels.

## Anthropic web search

- Search results (`encrypted_content`) and citations of them (`encrypted_index`) are encrypted for the account that ran the search. An endpoint that spreads requests over several accounts refuses a later turn that lands on another one. `agent/lib/search-history.ts` resends that turn with earlier searches as text.

## Gemini on the inference endpoint

Checked 2026-12-02 against the deployment's endpoint:

- Gemini 4 Neon is exposed under reasoning-suffixed IDs (`gemini-4-neon-low`, `-medium`, `-high`, `-xhigh`); bare `gemini-4-neon` returns 400 `model_not_found`. AI Gateway's ID is `google/gemini-4-neon`.
- Native `/v1beta` rejects `googleSearch` alongside function declarations with 400 (`Please enable tool_config.include_server_side_tool_invocations to use Built-in tools with Function calling`), even when `toolConfig.includeServerSideToolInvocations` or snake_case `tool_config.include_server_side_tool_invocations` is sent, which breaks eve turns that advertise native `web_search` with function tools.
- OpenAI Responses (`/v1/responses`) handles Gemini 4 Neon cleanly across multi-step streaming tool calls and carries `thoughtSignature` in encrypted reasoning items; `@ai-sdk/openai` needs `forceReasoning: true` for `gemini-*` IDs so it forwards `reasoning.effort` and includes `reasoning.encrypted_content`. Responses drops `web_search` when function tools are present instead of failing with 400.
- In nested free-form tool-call objects such as `slack_post`'s Block Kit `blocks`, Gemini 4 Neon can double-escape newlines (`\\n` instead of `\n`), which prints literal `\n` and breaks Slack `*bold*` boundaries. `agent/lib/slack.ts` (`unescapeSlackNewlines` / `normalizeSlackBlocks`) normalizes literal `\n` outside code spans before calling Slack.

## Models in evals

- Eval stubs must echo what was asked for. A model given a stubbed result that contradicts its request may call the tool again.
- Ambiguous prompt wording fails on the weaker model first. Wording that names the tool fixes it ("propose the edit" was read as "describe it in prose").
- Seen on cheap models: a tool call written as plain text, an empty final turn, a plain-text answer instead of the tool that sends it.
- Every tool that leaves the process needs a stub in `evals/stubs.ts`: an unstubbed one once read a real board through the developer's own login.
