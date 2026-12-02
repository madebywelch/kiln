import { createHmac } from "node:crypto";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ANSWER_CALLBACK_ID,
  answerModal,
  handleJobAction,
  type JobActionDeps,
} from "../agent/lib/job-card-actions.ts";
import { postJob, viewJob } from "../lib/board-jobs.ts";
import { ANSWER_ACTION_ID, CANCEL_ACTION_ID, LINK_ACTION_ID, RETRY_ACTION_ID } from "../lib/job-card.ts";
import { JOBS_CHANNEL, type JobSpec } from "../lib/jobs.ts";

const SECRET = "signing-secret";
const NOW = 1_800_000_000;
const THREAD = "1731712345.000100";

const spec: JobSpec = {
  repo: "web",
  kind: "change",
  title: "Add a christmas theme",
  brief: "Snow on the landing page.",
  harness: "claude",
  model: "opus",
  effort: "high",
  origin: { channelId: "C0123", threadTs: THREAD },
};

function signed(payload: unknown, secret = SECRET): { body: string; headers: Headers } {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${NOW}:${body}`).digest("hex")}`;
  return {
    body,
    headers: new Headers({ "x-slack-request-timestamp": String(NOW), "x-slack-signature": signature }),
  };
}

const click = (actionId: string, value: string) => ({
  type: "block_actions",
  trigger_id: "trigger-1",
  user: { id: "U555" },
  channel: { id: "C0123" },
  container: { channel_id: "C0123", thread_ts: THREAD, message_ts: "1731712399.000200" },
  message: { ts: "1731712399.000200", thread_ts: THREAD },
  actions: [{ action_id: actionId, value }],
});

const submission = (job: string, answer: string) => ({
  type: "view_submission",
  user: { id: "U555" },
  view: {
    callback_id: ANSWER_CALLBACK_ID,
    private_metadata: job,
    state: { values: { answer: { value: { value: answer } } } },
  },
});

let team: Board;
let worker: Board;
let calls: {
  views: Record<string, unknown>[];
  posts: { channel: string; thread: string | undefined; text: string }[];
  ephemeral: string[];
  refreshed: string[];
  launched: number;
  logs: string[];
  pending: Promise<unknown>[];
};
let deps: JobActionDeps;

beforeEach(() => {
  team = board({ backend: local({ memory: true }) });
  worker = team.as("claude-1");
  calls = { views: [], posts: [], ephemeral: [], refreshed: [], launched: 0, logs: [], pending: [] };
  deps = {
    signingSecret: SECRET,
    team,
    openView: async (_trigger, view) => calls.views.push(view),
    postMessage: async (channel, thread, text) => calls.posts.push({ channel, thread, text }),
    postEphemeral: async (_channel, _user, _thread, text) => calls.ephemeral.push(text),
    refreshCard: async (id) => calls.refreshed.push(id),
    launchNow: async () => {
      calls.launched++;
    },
    waitUntil: (work) => calls.pending.push(work),
    log: (event) => calls.logs.push(event),
    nowSeconds: () => NOW,
  };
});

async function handle(payload: unknown, secret = SECRET) {
  const { body, headers } = signed(payload, secret);
  const response = await handleJobAction(body, headers, deps);
  await Promise.all(calls.pending);
  return response;
}

async function claim() {
  const claimed = await worker.tasks.claim({
    channel: JOBS_CHANNEL,
    label: { kiln: "job" },
    from: ["board:client"],
  });
  if (!claimed) throw new Error("nothing to claim");
  return claimed;
}

const stateOf = async (id: string) => viewJob((await team.thread(id, { limit: 1 })).message).state;

describe("a job card's buttons", () => {
  it("leaves payloads that aren't signed, or aren't a card's, to the next handler", async () => {
    const job = await postJob(team, spec);
    expect(await handle(click(CANCEL_ACTION_ID, job.id), "another-secret")).toBeUndefined();
    expect(await handle(click("kiln_secret_open", "{}"))).toBeUndefined();
    expect(await handle({ type: "view_submission", view: { callback_id: "kiln_secret" } })).toBeUndefined();
    deps = { ...deps, signingSecret: undefined };
    expect(await handle(click(CANCEL_ACTION_ID, job.id))).toBeUndefined();
    expect(await stateOf(job.id)).toBe("ready");
  });

  it("cancels the job, saying who did, and redraws its card", async () => {
    const job = await postJob(team, spec);
    const response = await handle(click(CANCEL_ACTION_ID, job.id));
    expect(response?.status).toBe(200);
    const { message } = await team.thread(job.id, { limit: 1 });
    expect(message.task).toMatchObject({ state: "canceled", reason: "Canceled in Slack by <@U555>" });
    expect(calls.refreshed).toEqual([job.id]);
    expect(calls.logs).toContain("job_card.canceled");
  });

  it("tells only the clicker when the job already finished", async () => {
    const job = await postJob(team, spec);
    await (await claim()).complete("Draft PR: https://github.com/acme/web/pull/12");
    await handle(click(CANCEL_ACTION_ID, job.id));
    expect(calls.ephemeral).toEqual([`#${job.ref} is already completed.`]);
    expect(await stateOf(job.id)).toBe("completed");
    expect(calls.refreshed).toEqual([job.id]);
  });

  it("retries a failed job and starts its machine now", async () => {
    const job = await postJob(team, spec);
    await (await claim()).fail("Claude Code exited 1");
    await handle(click(RETRY_ACTION_ID, job.id));
    expect(await stateOf(job.id)).toBe("ready");
    expect(calls.launched).toBe(1);
    expect(calls.refreshed).toEqual([job.id]);
  });

  it("says why a retry can't happen, to the clicker only", async () => {
    const job = await postJob(team, spec);
    await handle(click(RETRY_ACTION_ID, job.id));
    expect(calls.ephemeral[0]).toContain("only a failed job can be retried");
    expect(calls.launched).toBe(0);
  });

  it("acknowledges a link button and does nothing else", async () => {
    const response = await handle(click(`${LINK_ACTION_ID}_0`, ""));
    expect(response?.status).toBe(200);
    expect(calls.refreshed).toEqual([]);
  });
});

describe("answering a job from its card", () => {
  it("opens a form showing the question", async () => {
    const job = await postJob(team, spec);
    await (await claim()).block("Red or <green> snow?", { kind: "needs_input" });
    await handle(click(ANSWER_ACTION_ID, job.id));
    expect(calls.views).toHaveLength(1);
    expect(calls.views[0]).toMatchObject({ callback_id: ANSWER_CALLBACK_ID, private_metadata: job.id });
    expect(JSON.stringify(calls.views[0])).toContain("Red or &lt;green&gt; snow?");
  });

  it("says there is nothing to answer when the job isn't asking", async () => {
    const job = await postJob(team, spec);
    await handle(click(ANSWER_ACTION_ID, job.id));
    expect(calls.views[0]).toMatchObject({ title: { text: "Nothing to answer" } });
  });

  it("passes the answer to the job, quotes it in the thread, and redraws the card", async () => {
    const job = await postJob(team, spec);
    await (await claim()).block("Red or green snow?", { kind: "needs_input" });
    const response = await handle(submission(job.id, "Green, <!channel>\nand lots of it"));
    expect(await response?.json()).toEqual({ response_action: "clear" });
    expect(await stateOf(job.id)).toBe("ready");
    const { replies } = await team.thread(job.id, { limit: 10 });
    expect(replies.at(-1)?.text).toBe("Answer from Slack:\n\nGreen, <!channel>\nand lots of it");
    expect(calls.posts).toEqual([
      {
        channel: "C0123",
        thread: THREAD,
        text: `<@U555> answered #${job.ref}:\n> Green, &lt;!channel&gt;\n> and lots of it`,
      },
    ]);
    expect(calls.refreshed).toEqual([job.id]);
  });

  it("refuses an empty answer, and one for a job that stopped asking", async () => {
    const job = await postJob(team, spec);
    expect(await (await handle(submission(job.id, "  ")))?.json()).toEqual({
      response_action: "errors",
      errors: { answer: "Write an answer, or close the form." },
    });
    expect(await (await handle(submission(job.id, "Green")))?.json()).toEqual({
      response_action: "errors",
      errors: { answer: `#${job.ref} isn't waiting for an answer any more: it is ready.` },
    });
    expect(calls.posts).toEqual([]);
  });

  it("builds a form Slack accepts: a short title and a bounded answer", async () => {
    const job = await postJob(team, spec);
    const view = answerModal({ ...job, state: "blocked", question: "x".repeat(4_000) }) as {
      title: { text: string };
      blocks: { text?: { text: string }; element?: { max_length: number } }[];
    };
    expect(view.title.text.length).toBeLessThanOrEqual(24);
    expect(view.blocks[0]?.text?.text.length).toBeLessThanOrEqual(3_000);
    expect(view.blocks[1]?.element?.max_length).toBe(3_000);
  });
});
