import type { ToolStub } from "eve/evals";

/**
 * Tools that reach Slack or the board return canned results in evals, so a run
 * touches nothing real and the assertions see exactly what the agent asked for.
 * Every tool that leaves the process is stubbed here; keep it that way.
 */

/**
 * `runsOn` and `machine` are what the pool reports back; give them the selection and machine size the eval
 * expects the agent to ask for.
 */
export const stubsFor = (runsOn: string, machine = "small"): ToolStub[] => [
  {
    id: "start-job",
    tool: "start_job",
    outcome: {
      response: {
        job: "#b799fe5c",
        state: "ready",
        runsOn,
        machine,
        secrets: "none",
        reportsTo: "this thread",
      },
    },
  },
  { id: "list-jobs", tool: "list_jobs", outcome: { response: { jobs: [] } } },
  {
    id: "job-details",
    tool: "job_details",
    outcome: { response: { job: "#b799fe5c", state: "ready", title: "the job", log: [] } },
  },
  { id: "cancel-job", tool: "cancel_job", outcome: { response: { job: "#b799fe5c", state: "canceled" } } },
  { id: "answer-job", tool: "answer_job", outcome: { response: { job: "#b799fe5c", state: "ready" } } },
  {
    id: "set-hook",
    tool: "set_hook",
    outcome: {
      response: {
        hook: "grafana-alerts",
        url: "https://agent.example.com/eve/v1/webhooks/hk_0123456789ab",
        token: "shown once, only to <@U123>",
        posts: "in this thread",
        perDay: 50,
      },
    },
  },
  { id: "list-hooks", tool: "list_hooks", outcome: { response: { hooks: [] } } },
  { id: "delete-hook", tool: "delete_hook", outcome: { response: { deleted: "grafana-alerts" } } },
  {
    id: "steer-job",
    tool: "steer_job",
    outcome: { response: { job: "#b799fe5c", state: "claimed", reaches: "within 30 seconds" } },
  },
  {
    id: "retry-job",
    tool: "retry_job",
    outcome: { response: { job: "#b799fe5c", state: "ready", runsOn, continues: "from the start" } },
  },
  {
    id: "prioritize-job",
    tool: "prioritize_job",
    outcome: { response: { job: "#b799fe5c", state: "ready", priority: true } },
  },
  {
    id: "set-job-dependencies",
    tool: "set_job_dependencies",
    outcome: { response: { job: "#b799fe5c", state: "ready", dependsOn: [] } },
  },
  {
    id: "start-work",
    tool: "start_work",
    outcome: { response: { work: "#a1b2c3d4", state: "ready", title: "Holiday launch", repo: "web" } },
  },
  { id: "list-work", tool: "list_work", outcome: { response: { work: [] } } },
  {
    id: "work-details",
    tool: "work_details",
    outcome: {
      response: {
        work: "#a1b2c3d4",
        state: "ready",
        title: "Holiday launch",
        goal: "Ship seasonal theme",
        decisions: [],
        next: null,
        jobs: [],
        prs: [],
        log: [],
      },
    },
  },
  {
    id: "update-work",
    tool: "update_work",
    outcome: { response: { work: "#a1b2c3d4", state: "ready", title: "Holiday launch" } },
  },
  {
    id: "propose-swarm",
    tool: "propose_swarm",
    outcome: {
      response: {
        swarm: "#55aa11bb",
        phase: "proposed",
        units: 4,
        pilotCount: 2,
        worker: "pi deepseek/deepseek-v4.1-flash-1214/high",
        verifier: "claude sonnet/high",
        verify: "blind",
        machine: "small",
        caps: { usd: 15, unitUsd: 2.5, maxUnits: 10, maxConcurrent: 2, maxMemoryGiB: 8 },
        cardPosted: true,
        reportsTo: "this thread",
        note: "Interactive approval card posted in Slack. Wait for a human to click Run pilot, Approve all, Customize, or Decline.",
      },
    },
  },
  {
    id: "dispatch-wave",
    tool: "dispatch_wave",
    outcome: {
      response: {
        swarm: "#55aa11bb",
        wave: 2,
        dispatched: 2,
        totalDispatched: 4,
        maxUnits: 10,
        phase: "running",
      },
    },
  },
  {
    id: "swarm-status",
    tool: "swarm_status",
    outcome: { response: { swarms: [] } },
  },
  {
    id: "manage-swarm",
    tool: "manage_swarm",
    outcome: { response: { swarm: "#55aa11bb", phase: "paused" } },
  },
  {
    id: "list-machines",
    tool: "list_machines",
    outcome: {
      response: {
        machines: [
          {
            machine: "sbx-0f3a9c21de",
            job: "#b799fe5c",
            jobState: "ready",
            harness: "claude",
            state: "running",
            minutes: 7,
          },
        ],
      },
    },
  },
  {
    id: "machine-log",
    tool: "machine_log",
    outcome: {
      response: {
        machine: "sbx-0f3a9c21de",
        job: "#b799fe5c",
        log: [
          '{"event":"worker.ready","task":"msg_b799fe5c-0000-4000-8000-000000000000_1"}',
          '{"event":"job.claim_refused","code":"forbidden","error":"Not authorized","fix":"the board refused this worker\'s token: set WORKER_BOARD_TOKEN on the agent\'s Vercel project to a Vercel token scoped to the team with All Projects (a token scoped to one project cannot reach the board), then pnpm run deploy"}',
        ].join("\n"),
      },
    },
  },
  {
    id: "sandbox-preview",
    tool: "sandbox_preview",
    outcome: {
      response: {
        sandbox: "sbx-0f3a9c21de",
        port: 3000,
        url: "https://sbx-0f3a9c21de-3000.on.ring0.run/?_token=stub",
        expiresAt: "2026-12-10T00:00:00.000Z",
        wakesOnHttp: true,
      },
    },
  },
  { id: "wish", tool: "wish", outcome: { response: { wish: "#1a2b3c4d", summary: "x", state: "ready" } } },
  { id: "list-wishes", tool: "list_wishes", outcome: { response: { wishes: [] } } },
  { id: "history", tool: "slack_history", outcome: { response: { channel: "C0123", messages: [] } } },
  {
    id: "upload",
    tool: "slack_upload",
    outcome: { response: { uploaded: "file", bytes: 1, channel: "C0123" } },
  },
  { id: "react", tool: "slack_react", outcome: { response: { reacted: "eyes" } } },
  { id: "edit", tool: "slack_edit", outcome: { response: { channel: "C0123", ts: "1.0", edited: true } } },
  { id: "post", tool: "slack_post", outcome: { response: { channel: "C0123", ts: "1.0", endsTurn: true } } },
  {
    id: "request-secret",
    tool: "request_secret",
    outcome: { response: { asked: "LINEAR_API_KEY", repo: "web", group: "staging" } },
  },
  {
    id: "delete-secret",
    tool: "delete_secret",
    outcome: { response: { offered: "HELLO_WORLD", repo: "web", group: "staging" } },
  },
  { id: "drive-list", tool: "drive_list", outcome: { response: { files: [] } } },
  { id: "list-tasks", tool: "list_tasks", outcome: { response: { pending: [] } } },
  {
    id: "drive-read",
    tool: "drive_read",
    outcome: { response: { path: "x", contentType: "text/markdown", size: 0, text: "" } },
  },
  { id: "drive-write", tool: "drive_write", outcome: { response: { saved: "x", bytes: 1 } } },
  { id: "drive-edit", tool: "drive_edit", outcome: { response: { path: "AGENTS.md", size: 1 } } },
  { id: "drive-move", tool: "drive_move", outcome: { response: { removed: "x" } } },
  { id: "drive-search", tool: "drive_search", outcome: { response: { hits: [], searched: 0, files: 0 } } },
  { id: "drive-share", tool: "drive_share", outcome: { response: { shared: "x", bytes: 1 } } },
  {
    id: "canvas-create",
    tool: "canvas_create",
    outcome: {
      response: {
        canvas: "F0CANVAS01",
        title: "Holiday theme launch",
        channel: "C0123",
        link: "https://acme.slack.com/docs/T0123/F0CANVAS01",
        tab: true,
      },
    },
  },
  { id: "canvas-list", tool: "canvas_list", outcome: { response: { channel: "C0123", canvases: [] } } },
  {
    id: "canvas-read",
    tool: "canvas_read",
    outcome: {
      response: {
        canvas: "F0CANVAS01",
        title: "Holiday theme launch",
        markdown:
          "# Holiday theme launch\n\n## Goals\n\n- Ship snow on the landing page\n\n## Risks\n\n- None yet",
      },
    },
  },
  { id: "canvas-edit", tool: "canvas_edit", outcome: { response: { canvas: "F0CANVAS01", done: "append" } } },
  {
    id: "transcribe",
    tool: "transcribe_audio",
    outcome: { response: { transcript: "Can you add a dark mode toggle to the website?" } },
  },
  {
    id: "list-secrets",
    tool: "list_secrets",
    outcome: {
      response: {
        repo: "web",
        groups: { staging: [], "production-read": [], "production-write": [] },
        mcpServers: {},
      },
    },
  },
];

export const stubs = stubsFor("claude opus/high");

export type JobInput = {
  repo?: string;
  kind?: string;
  title?: string;
  brief?: string;
  harness?: string;
  model?: string;
  effort?: string;
  machine?: string;
  files?: string[];
  pull_request?: number;
  stack_on?: number;
  depends_on?: string[];
  work?: string;
};

export const asJob = (input: unknown) => (input ?? {}) as JobInput;
