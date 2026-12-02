/**
 * The buttons on a job's card (lib/job-card.ts). Cancel and Retry act on the job at once; Answer opens a form
 * whose answer reaches the job as answer_job sends one. Anyone who can see the card may use them, as anyone
 * who can talk to the agent may ask it to. Slack's interactivity URL reaches them through
 * agent/channels/slack-interactivity.ts, after kiln's secret buttons and before eve.
 */

import type { Board } from "@vercel/board";
import { answerJob, cancelJob, type JobView, retryJob, viewJob } from "../../lib/board-jobs.ts";
import { ANSWER_ACTION_ID, CANCEL_ACTION_ID, LINK_ACTION_ID, RETRY_ACTION_ID } from "../../lib/job-card.ts";
import type { Log } from "../../lib/machines.ts";
import { noticeModal, verifySlackSignature } from "./secret-prompt.ts";

export const ANSWER_CALLBACK_ID = "kiln_job_answer";
const ANSWER_BLOCK_ID = "answer";
const ANSWER_INPUT_ID = "value";
const MAX_ANSWER_CHARS = 3_000;
const MAX_QUESTION_CHARS = 2_500;

export interface JobActionDeps {
  readonly signingSecret: string | undefined;
  readonly team: Board;
  readonly openView: (triggerId: string, view: Record<string, unknown>) => Promise<unknown>;
  readonly postMessage: (channel: string, thread: string | undefined, text: string) => Promise<unknown>;
  /** Tells only the person who clicked, in the card's thread. */
  readonly postEphemeral: (
    channel: string,
    user: string,
    thread: string | undefined,
    text: string,
  ) => Promise<unknown>;
  readonly refreshCard: (id: string) => Promise<unknown>;
  /** Starts machines for ready jobs now rather than at the next minute. */
  readonly launchNow: () => Promise<unknown>;
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly log: Log;
  readonly nowSeconds?: () => number;
}

interface Payload {
  type?: string;
  trigger_id?: string;
  user?: { id?: string };
  channel?: { id?: string };
  container?: { channel_id?: string; thread_ts?: string };
  message?: { ts?: string; thread_ts?: string };
  actions?: { action_id?: string; value?: string }[];
  view?: {
    callback_id?: string;
    private_metadata?: string;
    state?: { values?: Record<string, Record<string, { value?: string | null }>> };
  };
}

const ack = () => new Response(null, { status: 200 });
const escapeMrkdwn = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether a job can take an answer: it stopped with a question, not for secrets or inference. */
const asks = (job: JobView) =>
  job.state === "blocked" && !job.waitingForInference && !job.secretsNeeded?.length && Boolean(job.question);

/** The form for answering a job's question. */
export function answerModal(job: JobView): Record<string, unknown> {
  const question = job.question ?? "";
  return {
    type: "modal",
    callback_id: ANSWER_CALLBACK_ID,
    private_metadata: job.id,
    title: { type: "plain_text", text: "Answer the job" },
    submit: { type: "plain_text", text: "Send answer" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*#${job.ref} ${escapeMrkdwn(job.title)}* asks:\n${escapeMrkdwn(question.length > MAX_QUESTION_CHARS ? `${question.slice(0, MAX_QUESTION_CHARS - 1)}…` : question)}`,
        },
      },
      {
        type: "input",
        block_id: ANSWER_BLOCK_ID,
        label: { type: "plain_text", text: "Your answer" },
        element: {
          type: "plain_text_input",
          action_id: ANSWER_INPUT_ID,
          multiline: true,
          max_length: MAX_ANSWER_CHARS,
        },
      },
    ],
  };
}

async function readJob(team: Board, id: string): Promise<JobView> {
  return viewJob((await team.thread(id, { limit: 1 })).message);
}

/** Handles a click on a job card's button, or its answer form. Undefined for any other payload. */
export async function handleJobAction(
  body: string,
  headers: Headers,
  deps: JobActionDeps,
): Promise<Response | undefined> {
  if (!deps.signingSecret) return undefined;
  const now = (deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  if (
    !verifySlackSignature(
      body,
      headers.get("x-slack-request-timestamp"),
      headers.get("x-slack-signature"),
      deps.signingSecret,
      now,
    )
  )
    return undefined;
  let payload: Payload;
  try {
    payload = JSON.parse(new URLSearchParams(body).get("payload") ?? "") as Payload;
  } catch {
    return undefined;
  }
  const user = payload.user?.id ?? "";

  if (payload.type === "view_submission" && payload.view?.callback_id === ANSWER_CALLBACK_ID)
    return submitAnswer(payload, user, deps);
  if (payload.type !== "block_actions") return undefined;
  const action = payload.actions?.find((a) => a.action_id?.startsWith("kiln_job_"));
  if (!action?.action_id) return undefined;
  if (action.action_id.startsWith(LINK_ACTION_ID)) return ack();

  const id = action.value ?? "";
  const channel = payload.channel?.id ?? payload.container?.channel_id ?? "";
  const thread = payload.message?.thread_ts ?? payload.container?.thread_ts;
  const tell = (text: string) =>
    channel ? deps.postEphemeral(channel, user, thread, text) : Promise.resolve(undefined);
  const after = (work: () => Promise<unknown>) =>
    deps.waitUntil(
      work()
        .catch((error: unknown) => deps.log("job_card.action_failed", { job: id, error: messageOf(error) }))
        .then(() => deps.refreshCard(id)),
    );

  if (action.action_id === CANCEL_ACTION_ID) {
    after(async () => {
      try {
        const job = await readJob(deps.team, id);
        if (["completed", "failed", "canceled"].includes(job.state))
          return tell(`#${job.ref} is already ${job.state}.`);
        await cancelJob(deps.team, id, `Canceled in Slack by <@${user}>`);
        deps.log("job_card.canceled", { job: id, user });
      } catch (error) {
        deps.log("job_card.cancel_failed", { job: id, error: messageOf(error) });
        return tell(`Canceling the job failed: ${messageOf(error)}`);
      }
    });
    return ack();
  }

  if (action.action_id === RETRY_ACTION_ID) {
    after(async () => {
      try {
        await retryJob(deps.team, id);
        deps.log("job_card.retried", { job: id, user });
      } catch (error) {
        deps.log("job_card.retry_failed", { job: id, error: messageOf(error) });
        return tell(`Retrying the job failed: ${messageOf(error)}`);
      }
      await deps.launchNow();
    });
    return ack();
  }

  if (action.action_id === ANSWER_ACTION_ID && payload.trigger_id) {
    let view: Record<string, unknown>;
    try {
      const job = await readJob(deps.team, id);
      view = asks(job)
        ? answerModal(job)
        : noticeModal("Nothing to answer", `#${job.ref} isn't waiting for an answer: it is ${job.state}.`);
    } catch (error) {
      view = noticeModal("Can't answer this", `The job couldn't be read: ${escapeMrkdwn(messageOf(error))}`);
    }
    await deps.openView(payload.trigger_id, view);
    return ack();
  }
  return ack();
}

async function submitAnswer(payload: Payload, user: string, deps: JobActionDeps): Promise<Response> {
  const errors = (text: string) =>
    Response.json({ response_action: "errors", errors: { [ANSWER_BLOCK_ID]: text } });
  const id = payload.view?.private_metadata ?? "";
  const answer = payload.view?.state?.values?.[ANSWER_BLOCK_ID]?.[ANSWER_INPUT_ID]?.value?.trim() ?? "";
  if (!answer) return errors("Write an answer, or close the form.");
  let job: JobView;
  try {
    const current = await readJob(deps.team, id);
    if (!asks(current))
      return errors(`#${current.ref} isn't waiting for an answer any more: it is ${current.state}.`);
    job = await answerJob(deps.team, id, answer);
  } catch (error) {
    deps.log("job_card.answer_failed", { job: id, error: messageOf(error) });
    return errors(messageOf(error));
  }
  deps.log("job_card.answered", { job: id, user, chars: answer.length });
  const quoted = escapeMrkdwn(answer)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  deps.waitUntil(
    (async () => {
      if (job.origin)
        await deps.postMessage(
          job.origin.channelId,
          job.origin.threadTs,
          `<@${user}> answered #${job.ref}:\n${quoted}`,
        );
    })()
      .catch((error: unknown) => deps.log("job_card.notice_failed", { job: id, error: messageOf(error) }))
      .then(() => deps.refreshCard(id)),
  );
  return Response.json({ response_action: "clear" });
}
