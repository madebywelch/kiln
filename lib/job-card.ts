/**
 * A job's card: one Slack message in the job's thread that shows where the job is, drawn by code from its
 * board task and edited in place as the task changes. Following a job costs no model turn and posts nothing
 * new; the agent still tells the thread what came of a job in its own words.
 *
 * The card's place and a digest of what it last showed are a label on the job (CARD_LABEL). A job whose card
 * can still change also carries CARD_LIVE_LABEL: the job-cards schedule redraws those every minute, and kiln's
 * own job actions redraw at once. A card stops being live only when a redraw finds its final state already
 * drawn, so an older redraw that lands after the final one is undone by the next sweep instead of staying.
 */

import { createHash } from "node:crypto";
import type { Board, MessageView } from "@vercel/board";
import { type JobView, viewJob } from "./board-jobs.ts";
import { JOBS_CHANNEL, JobError, REPORT_LABEL, REPORT_PENDING } from "./jobs.ts";
import {
  FAILED_STARTS_LABEL,
  LAUNCHES_LABEL,
  type Log,
  MAX_FAILED_STARTS,
  TOKEN_HELD_LABEL,
} from "./machines.ts";
import {
  decodeEnded,
  decodeWatch,
  PULLS_ENDED_LABEL,
  pullKey,
  pullRequestsIn,
  WATCH_LABEL,
} from "./pull-watch.ts";

/** Where a job's card is and what it last showed: `<channel>/<thread ts>/<card ts>/<digest>`. */
export const CARD_LABEL = "card";
/** Set while a job's card can still change, so the job-cards schedule keeps redrawing it. */
export const CARD_LIVE_LABEL = "card-live";
const LIVE = "1";

/** Action IDs of the card's buttons, handled by kiln's Slack interactivity route. */
export const CANCEL_ACTION_ID = "kiln_job_cancel";
export const RETRY_ACTION_ID = "kiln_job_retry";
export const ANSWER_ACTION_ID = "kiln_job_answer";
/** A link button: Slack still sends its click, which needs only an acknowledgment. */
export const LINK_ACTION_ID = "kiln_job_link";

const SETTLED = new Set(["completed", "failed", "canceled"]);
const DETAIL_CHARS = 500;
const MAX_LINK_BUTTONS = 3;

export interface CardPlace {
  readonly channelId: string;
  readonly threadTs: string;
  readonly ts: string;
  readonly digest: string;
}

export function encodeCard(place: CardPlace): string {
  return `${place.channelId}/${place.threadTs}/${place.ts}/${place.digest}`;
}

/** Reads a `card` label back; undefined when it is missing or malformed, which leaves the job without a card. */
export function decodeCard(value: string | undefined): CardPlace | undefined {
  const match = /^([A-Z0-9]+)\/(\d+\.\d+)\/(\d+\.\d+)\/([0-9a-f]+)$/.exec(value ?? "");
  if (!match) return undefined;
  return {
    channelId: match[1] as string,
    threadTs: match[2] as string,
    ts: match[3] as string,
    digest: match[4] as string,
  };
}

type Block = Record<string, unknown>;
type Status = "in_progress" | "complete" | "error";

/** One row of the card: the job itself, or one of its pull requests. */
interface Row {
  readonly id: string;
  readonly title: string;
  readonly status: Status;
  /** Why it is where it is, while it waits or works. */
  readonly details?: string;
  /** What it came to. */
  readonly output?: string;
  readonly link?: { readonly url: string; readonly text: string };
}

export interface JobCard {
  /** The notification text, and what a client that can't show blocks shows. */
  readonly text: string;
  /**
   * A plan block with the job's rows, then who and what it runs on, then its buttons. Slack shows a plan
   * collapsed to its title, so the title leads with where the job is.
   */
  readonly blocks: Block[];
  /** The same card with a section in place of the plan block, for a Slack that refuses plan blocks. */
  readonly plainBlocks: Block[];
  /** Whether nothing kiln watches can change it any more: the job settled, reported, and stopped watching. */
  readonly final: boolean;
  /** What it shows, in short: equal digests draw the same card. */
  readonly digest: string;
}

const clip = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** Escapes text for Slack mrkdwn, where `&`, `<`, and `>` are markup. */
const escapeMrkdwn = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The row for the job itself: where it is in its life, and why. */
function jobRow(job: MessageView, view: JobView): Row {
  const labels = job.labels;
  const row = (title: string, status: Status, more: Partial<Row> = {}): Row => ({
    id: "job",
    title,
    status,
    ...more,
  });
  switch (view.state) {
    case "ready": {
      if (labels[TOKEN_HELD_LABEL] !== undefined)
        return row("Held", "in_progress", {
          details:
            "The board refuses the token kiln's workers use, so no job can start. It starts on its own once that's fixed.",
        });
      if (view.workKept) return row("Resuming its kept work", "in_progress");
      if (Number(labels[LAUNCHES_LABEL] ?? 0) > 0) {
        const failed = Number(labels[FAILED_STARTS_LABEL] ?? 0);
        return row(
          "Starting a machine",
          "in_progress",
          failed
            ? {
                details: `${failed} of ${MAX_FAILED_STARTS} machines failed to start${view.startError ? `. The last one said: ${clip(view.startError, DETAIL_CHARS)}` : "."}`,
              }
            : {},
        );
      }
      return row(
        "Queued",
        "in_progress",
        view.priority ? { details: "It starts before older queued jobs." } : {},
      );
    }
    case "claimed":
      return row("Working", "in_progress");
    case "waiting":
      return row("Waiting on other tasks", "in_progress");
    case "blocked": {
      if (view.waitingForInference)
        return row("Waiting for inference", "in_progress", {
          details: "The endpoint is rate limited. The job continues where it stopped once it answers again.",
        });
      if (view.secretsNeeded?.length) {
        const names = view.secretsNeeded.join(", ");
        return row("Paused for secrets", "in_progress", {
          details:
            view.secrets === "none"
              ? `It needs ${names}, but it runs with no secrets.`
              : `It needs ${names} in ${view.repo}'s ${view.secrets} secrets, and continues once they're saved.`,
        });
      }
      return row("Waiting for an answer", "in_progress", {
        details: clip(view.question ?? "The worker asked a question.", DETAIL_CHARS),
      });
    }
    case "completed": {
      const opened = view.kind === "change" && pullRequestsIn(view.result).length > 0;
      return row(
        "Done",
        "complete",
        !opened && view.result ? { output: clip(view.result, DETAIL_CHARS) } : {},
      );
    }
    case "failed":
      return row("Failed", "error", {
        output: [
          view.reason ? clip(view.reason, DETAIL_CHARS) : "",
          view.workKept
            ? `Its work is kept${view.keptUntil ? ` until ${view.keptUntil.slice(0, 10)}` : ""}: Retry continues where it stopped.`
            : "Retry starts it over.",
        ]
          .filter(Boolean)
          .join(" "),
      });
    case "canceled":
      return row("Canceled", "error", view.reason ? { output: clip(view.reason, DETAIL_CHARS) } : {});
    default:
      return row(view.state, "error");
  }
}

/** A row for each pull request the job's result names, with what GitHub last said about it. */
function pullRows(job: MessageView, view: JobView): Row[] {
  if (view.kind !== "change" || view.state !== "completed") return [];
  const watched = new Map(decodeWatch(job.labels[WATCH_LABEL]).map((w) => [pullKey(w), w]));
  const ended = decodeEnded(job.labels[PULLS_ENDED_LABEL]);
  return pullRequestsIn(view.result).map((pull) => {
    const key = pullKey(pull);
    const base = {
      id: `pr_${pull.number}`,
      title: `Pull request ${key}`,
      link: { url: `https://github.com/${pull.github}/pull/${pull.number}`, text: key },
    };
    const end = ended.get(key);
    if (end === "merged") return { ...base, status: "complete", output: "Merged" } satisfies Row;
    if (end === "closed") return { ...base, status: "error", output: "Closed without merging" } satisfies Row;
    const w = watched.get(key);
    if (!w) return { ...base, status: "complete" } satisfies Row;
    if (!w.head) return { ...base, status: "in_progress", details: "Checking it on GitHub" } satisfies Row;
    const ci = { none: "No CI checks", pending: "CI running", passed: "CI passed", failed: "CI failed" }[
      w.ci
    ];
    const said = w.conflict ? `${ci}. It conflicts with its base branch.` : ci;
    const status: Status =
      w.ci === "failed" || w.conflict ? "error" : w.ci === "pending" ? "in_progress" : "complete";
    return {
      ...base,
      status,
      ...(status === "in_progress" ? { details: said } : { output: said }),
    } satisfies Row;
  });
}

/** Rich text for a row's details or output, with `<@U123>` drawn as the person it names. */
function richText(text: string): Block {
  const elements: Block[] = [];
  let at = 0;
  for (const match of text.matchAll(/<@([UW][A-Z0-9]+)>/g)) {
    if (match.index > at) elements.push({ type: "text", text: text.slice(at, match.index) });
    elements.push({ type: "user", user_id: match[1] });
    at = match.index + match[0].length;
  }
  if (at < text.length) elements.push({ type: "text", text: text.slice(at) });
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements }] };
}

function planTask(row: Row): Block {
  return {
    task_id: row.id,
    title: row.title,
    status: row.status,
    ...(row.details ? { details: richText(row.details) } : {}),
    ...(row.output ? { output: richText(row.output) } : {}),
    ...(row.link ? { sources: [{ type: "url", url: row.link.url, text: row.link.text }] } : {}),
  };
}

function plainLine(row: Row): string {
  const title = row.link
    ? `Pull request <${row.link.url}|${escapeMrkdwn(row.link.text)}>`
    : escapeMrkdwn(row.title);
  const said = row.details ?? row.output;
  return `• *${title}*${said ? `: ${escapeMrkdwn(said).replace(/&lt;@([UW][A-Z0-9]+)&gt;/g, "<@$1>")}` : ""}`;
}

function contextBlock(view: JobView): Block {
  const userId = view.origin?.asker?.userId;
  const parts = [
    `*${escapeMrkdwn(view.repo)}*`,
    view.kind === "change" ? "change" : "investigation",
    escapeMrkdwn(view.runsOn),
    ...(view.secrets !== "none" ? [`${view.secrets} secrets`] : []),
    ...(view.priority ? ["priority"] : []),
    ...(userId ? [`asked by <@${userId}>`] : []),
  ];
  return { type: "context", elements: [{ type: "mrkdwn", text: parts.join(" · ") }] };
}

function buttons(view: JobView, rows: readonly Row[]): Block[] {
  const elements: Block[] = [];
  const button = (actionId: string, text: string, more: Block = {}) => ({
    type: "button",
    action_id: actionId,
    text: { type: "plain_text", text },
    value: view.id,
    ...more,
  });
  const asked =
    view.state === "blocked" && !view.waitingForInference && !view.secretsNeeded?.length && view.question;
  if (asked) elements.push(button(ANSWER_ACTION_ID, "Answer", { style: "primary" }));
  if (view.state === "failed") elements.push(button(RETRY_ACTION_ID, "Retry", { style: "primary" }));
  const links = rows.flatMap((row) => (row.link ? [row.link] : [])).slice(0, MAX_LINK_BUTTONS);
  links.forEach((link, index) => {
    elements.push({
      type: "button",
      action_id: `${LINK_ACTION_ID}_${index}`,
      text: { type: "plain_text", text: links.length === 1 ? "View pull request" : `View ${link.text}` },
      url: link.url,
    });
  });
  if (!SETTLED.has(view.state))
    elements.push(
      button(CANCEL_ACTION_ID, "Cancel", {
        style: "danger",
        confirm: {
          title: { type: "plain_text", text: "Cancel this job?" },
          text: {
            type: "mrkdwn",
            text: "Its worker stops within two minutes and its machine is deleted, with any kept work. Work it already pushed stays on its branch.",
          },
          confirm: { type: "plain_text", text: "Cancel job" },
          deny: { type: "plain_text", text: "Keep it" },
          style: "danger",
        },
      }),
    );
  return elements.length ? [{ type: "actions", elements }] : [];
}

/** Draws a job's card from its board task alone, so the same task always draws the same card. */
export function renderJobCard(job: MessageView): JobCard {
  const view = viewJob(job);
  const rows = [jobRow(job, view), ...pullRows(job, view)];
  const heading = `#${view.ref} ${view.title}`;
  const tail = [contextBlock(view), ...buttons(view, rows)];
  const text = `${heading}: ${rows[0]?.title ?? view.state}`;
  const digest = createHash("sha256").update(JSON.stringify({ text, rows, tail })).digest("hex").slice(0, 12);
  return {
    text,
    blocks: [
      {
        type: "plan",
        block_id: `kiln_job_${digest}`,
        title: `${rows[0]?.title ?? view.state} · ${heading}`,
        tasks: rows.map(planTask),
      },
      ...tail,
    ],
    plainBlocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: [`*${escapeMrkdwn(heading)}*`, ...rows.map(plainLine)].join("\n") },
      },
      ...tail,
    ],
    final:
      SETTLED.has(view.state) &&
      job.labels[WATCH_LABEL] === undefined &&
      job.labels[REPORT_LABEL] !== REPORT_PENDING,
    digest,
  };
}

/** Calls Slack's Web API, throwing an error with Slack's `code` when Slack answers `ok: false`. */
export type SlackCall = (
  operation: string,
  body: Record<string, unknown>,
  teamId?: string,
) => Promise<Record<string, unknown>>;

export interface CardDeps {
  readonly team: Board;
  readonly slack: SlackCall;
  readonly log: Log;
}

const slackCode = (error: unknown) =>
  typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : undefined;
/** What Slack answers about a card that is gone for good: deleted, or in a channel the agent left. */
const GONE = new Set([
  "message_not_found",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "cant_update_message",
]);
const REFUSED_BLOCKS = new Set(["invalid_blocks", "invalid_blocks_format"]);

/** The Slack workspace a job's asker is in, for a deployment that serves several. */
const teamOf = (view: JobView) => view.origin?.asker?.issuer?.replace(/^slack:/, "") || undefined;

/** Posts or updates the card with its plan block, or as plain blocks when Slack refuses that. */
async function sendCard(
  deps: CardDeps,
  operation: "chat.postMessage" | "chat.update",
  body: Record<string, unknown>,
  card: JobCard,
  teamId: string | undefined,
): Promise<Record<string, unknown>> {
  const send = (blocks: Block[]) =>
    deps.slack(operation, { ...body, text: card.text, blocks: JSON.stringify(blocks) }, teamId);
  try {
    return await send(card.blocks);
  } catch (error) {
    const code = slackCode(error);
    if (!code || !REFUSED_BLOCKS.has(code)) throw error;
    deps.log("job_card.plan_refused", { error: code });
    return send(card.plainBlocks);
  }
}

export type CardOutcome = "posted" | "updated" | "unchanged" | "settled" | "gone" | "none";

/**
 * Brings a job's card up to date with its task, as the job is now: redraws it when what it shows changed, and
 * ends its redrawing once its final state is drawn. With `post`, a job with no card in its thread gets one:
 * a new job, or one retried into another thread.
 */
export async function showJobCard(
  deps: CardDeps,
  job: MessageView,
  options: { readonly post?: boolean } = {},
): Promise<CardOutcome> {
  let view: JobView;
  try {
    view = viewJob(job);
  } catch (error) {
    if (!(error instanceof JobError)) throw error;
    if (job.labels[CARD_LIVE_LABEL] !== undefined)
      await deps.team.label(job.id, { unset: [CARD_LIVE_LABEL] });
    deps.log("job_card.unreadable", { job: job.id, error: error.message });
    return "none";
  }
  const place = decodeCard(job.labels[CARD_LABEL]);
  const origin = view.origin;
  const here = place && origin && place.channelId === origin.channelId && place.threadTs === origin.threadTs;
  const card = renderJobCard(job);
  const teamId = teamOf(view);

  if (!here) {
    if (!options.post || !origin) return "none";
    const posted = await sendCard(
      deps,
      "chat.postMessage",
      { channel: origin.channelId, thread_ts: origin.threadTs, unfurl_links: false, unfurl_media: false },
      card,
      teamId,
    );
    if (typeof posted.ts !== "string") throw new Error("Slack posted the job's card without a timestamp");
    await deps.team.label(job.id, {
      set: {
        [CARD_LABEL]: encodeCard({ ...origin, ts: posted.ts, digest: card.digest }),
        [CARD_LIVE_LABEL]: LIVE,
      },
    });
    deps.log("job_card.posted", { job: job.id, channel: origin.channelId, ts: posted.ts });
    return "posted";
  }

  const live = job.labels[CARD_LIVE_LABEL] !== undefined;
  if (card.digest === place.digest) {
    if (card.final && live) {
      await deps.team.label(job.id, { unset: [CARD_LIVE_LABEL] });
      return "settled";
    }
    if (!card.final && !live) await deps.team.label(job.id, { set: { [CARD_LIVE_LABEL]: LIVE } });
    return "unchanged";
  }
  try {
    await sendCard(deps, "chat.update", { channel: place.channelId, ts: place.ts }, card, teamId);
  } catch (error) {
    const code = slackCode(error);
    if (!code || !GONE.has(code)) throw error;
    await deps.team.label(job.id, { unset: [CARD_LABEL, CARD_LIVE_LABEL] });
    deps.log("job_card.gone", { job: job.id, channel: place.channelId, ts: place.ts, error: code });
    return "gone";
  }
  await deps.team.label(job.id, {
    set: { [CARD_LABEL]: encodeCard({ ...place, digest: card.digest }), [CARD_LIVE_LABEL]: LIVE },
  });
  return "updated";
}

export interface CardSweep {
  readonly updated: string[];
  readonly settled: string[];
  readonly gone: string[];
  readonly failed: { readonly id: string; readonly error: string }[];
}

/** Cards per board read. */
const CARD_PAGE = 100;

/** Redraws every live card whose job changed since it was drawn, and ends the redrawing of finished ones. */
export async function sweepJobCards(deps: CardDeps): Promise<CardSweep> {
  const result: CardSweep = { updated: [], settled: [], gone: [], failed: [] };
  for (let after: string | undefined; ; ) {
    const page = await deps.team.tasks.list({
      channel: JOBS_CHANNEL,
      state: "all",
      label: { [CARD_LIVE_LABEL]: LIVE },
      limit: CARD_PAGE,
      ...(after ? { after } : {}),
    });
    for (const { message } of page.tasks) {
      try {
        const outcome = await showJobCard(deps, message);
        if (outcome === "updated") result.updated.push(message.id);
        else if (outcome === "settled") result.settled.push(message.id);
        else if (outcome === "gone") result.gone.push(message.id);
      } catch (error) {
        result.failed.push({ id: message.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (page.tasks.length < CARD_PAGE || !page.cursor || page.cursor === after) break;
    after = page.cursor;
  }
  return result;
}
