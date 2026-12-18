/**
 * Collecting a repo secret in Slack without a model ever seeing it, and
 * deleting one only when a person confirms it.
 *
 * The agent posts a "Set NAME" button (request_secret). A click opens a modal;
 * its submission goes straight to ring0, and what the secret is goes to kiln's
 * labels. The same submission, with the value in hand, seals it into the GitHub
 * Actions secrets asked for with it and into every copy an earlier save
 * recorded: kiln can't read a saved secret back, so that is the one moment a
 * copy can be made. A "Delete NAME" button (delete_secret) asks Slack to
 * confirm, then deletes. eve's Slack channel drops modal payloads it didn't
 * create, so Slack's interactivity URL points at /slack/interactivity
 * (agent/channels/slack-interactivity.ts): it handles the button and the modal
 * here and forwards every other payload, byte for byte, to eve's Slack route.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { describeCopy, type GitHubCopy } from "../../lib/github-secrets.ts";
import { environmentName, SECRET_GROUPS, type SecretGroup, secretNameIssue } from "../../lib/secrets.ts";

export const OPEN_ACTION_ID = "kiln_secret_open";
export const DELETE_ACTION_ID = "kiln_secret_delete";
/**
 * The "Copy to GitHub" button of earlier versions, which copied a saved secret by reading it back. Messages
 * that carry one are still in Slack: a click says how a copy is made now.
 */
export const RETIRED_COPY_ACTION_ID = "kiln_secret_github";
export const MODAL_CALLBACK_ID = "kiln_secret";
const INPUT_BLOCK_ID = "secret";
const INPUT_ACTION_ID = "value";
const MAX_SIGNATURE_AGE_SECONDS = 300;

export interface SecretRequest {
  readonly repo: string;
  readonly group: SecretGroup;
  readonly name: string;
  /** What it is and what it reaches: shown above the button and kept as its label. */
  readonly description: string;
  /** The day it stops working, YYYY-MM-DD, when it has one. */
  readonly expires?: string;
  /** The job paused for this secret, which saving it may resume. */
  readonly job?: string;
  /** GitHub Actions secrets the same save also fills, while the value is in hand. */
  readonly github?: readonly GitHubCopy[];
}

/** A secret to delete, once a person confirms. */
export interface SecretDeletion {
  readonly repo: string;
  readonly group: SecretGroup;
  readonly name: string;
}

/** Slack's limit on a button's value, which carries the whole request, GitHub targets included. */
export const MAX_BUTTON_VALUE = 2_000;

/** What deleting a secret did, and the GitHub copies it left in place. */
export interface DeletionOutcome {
  readonly deleted: boolean;
  readonly github: readonly string[];
}

interface ModalContext extends SecretRequest {
  readonly channel: string;
  readonly thread: string | undefined;
}

/** Slack's request signature: v0=HMAC-SHA256(secret, "v0:<timestamp>:<body>"), within five minutes. */
export function verifySlackSignature(
  body: string,
  timestamp: string | null,
  signature: string | null,
  secret: string,
  nowSeconds: number,
): boolean {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SIGNATURE_AGE_SECONDS) return false;
  const expected = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Where a save also copies the secret in GitHub, as a sentence; empty when nowhere. */
const alsoCopied = (request: SecretRequest): string =>
  request.github?.length
    ? ` Saving it also copies it to GitHub: ${request.github.map(describeCopy).join("; ")}.`
    : "";

/** The message the agent posts to ask for a secret: what it is, and a button. Throws when Slack wouldn't take it. */
export function requestBlocks(request: SecretRequest): Record<string, unknown>[] {
  const expires = request.expires ? ` Expires ${request.expires}.` : "";
  const value = JSON.stringify(request);
  if (value.length > MAX_BUTTON_VALUE)
    throw new Error(
      `this request doesn't fit behind one Slack button (${value.length} of ${MAX_BUTTON_VALUE} characters): shorten the description or name fewer GitHub targets`,
    );
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${request.repo}* needs \`${request.name}\` in its *${request.group}* secrets: ${request.description}${expires}${alsoCopied(request)}`,
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: OPEN_ACTION_ID,
          text: { type: "plain_text", text: `Set ${request.name}` },
          value,
          style: "primary",
        },
      ],
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `Stored in ring0 environment \`${environmentName(request.repo, request.group)}\`. Only ${request.repo} jobs started with its ${request.group} secrets see it, and the agent never does.`,
        },
      ],
    },
  ];
}

/** The message the agent posts to delete a secret: a button Slack makes the person confirm. */
export function deleteBlocks(deletion: SecretDeletion, why: string): Record<string, unknown>[] {
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Delete \`${deletion.name}\` from *${deletion.repo}*'s *${deletion.group}* secrets? ${why}`.trim(),
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: DELETE_ACTION_ID,
          text: { type: "plain_text", text: `Delete ${deletion.name}` },
          value: JSON.stringify(deletion),
          style: "danger",
          confirm: {
            title: { type: "plain_text", text: "Delete this secret?" },
            text: {
              type: "mrkdwn",
              text: `\`${deletion.name}\` goes from ring0 environment \`${environmentName(deletion.repo, deletion.group)}\` for good. Jobs that start after this won't have it.`,
            },
            confirm: { type: "plain_text", text: "Delete" },
            deny: { type: "plain_text", text: "Keep it" },
            style: "danger",
          },
        },
      ],
    },
  ];
}

/** What a clicked button's message becomes: who acted, and what happened, with no button left to click. */
export function settledBlocks(text: string): Record<string, unknown>[] {
  return [{ type: "section", text: { type: "mrkdwn", text } }];
}

export function secretModal(context: ModalContext): Record<string, unknown> {
  return {
    type: "modal",
    callback_id: MODAL_CALLBACK_ID,
    private_metadata: JSON.stringify(context),
    title: { type: "plain_text", text: "Set a repo secret" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `\`${context.name}\` for *${context.repo}*'s *${context.group}* secrets: ${context.description} Saved to ring0 environment \`${environmentName(context.repo, context.group)}\`; jobs started with these secrets get it as an environment variable. Setting it again replaces it.${alsoCopied(context)}`,
        },
      },
      {
        type: "input",
        block_id: INPUT_BLOCK_ID,
        label: { type: "plain_text", text: context.name },
        element: { type: "plain_text_input", action_id: INPUT_ACTION_ID },
      },
    ],
  };
}

export function noticeModal(title: string, text: string): Record<string, unknown> {
  const safeTitle = title.length > 24 ? `${title.slice(0, 23)}…` : title;
  const safeText = text.length > 3_000 ? `${text.slice(0, 2_999)}…` : text;
  return {
    type: "modal",
    title: { type: "plain_text", text: safeTitle },
    close: { type: "plain_text", text: "Close" },
    blocks: [{ type: "section", text: { type: "mrkdwn", text: safeText } }],
  };
}

export interface InteractivityDeps {
  /** Whether a repo is one this deployment works on. */
  readonly isRepo: (repo: string) => boolean;
  readonly signingSecret: string | undefined;
  /** Whether a Slack user may set secrets. */
  readonly mayEdit: (userId: string) => boolean;
  readonly openView: (triggerId: string, view: Record<string, unknown>) => Promise<unknown>;
  /** Saves the value, then records what the secret is and who saved it. */
  readonly setSecret: (request: SecretRequest, value: string, savedBy: string) => Promise<void>;
  /** Deletes a secret and its label. */
  readonly deleteSecret: (deletion: SecretDeletion) => Promise<DeletionOutcome>;
  /** Replaces a message's text and blocks: a clicked button's message becomes what happened. */
  readonly updateMessage: (
    channel: string,
    ts: string,
    text: string,
    blocks: Record<string, unknown>[],
  ) => Promise<unknown>;
  /**
   * After a secret is saved: with the value in hand, fills the GitHub targets asked for with it and updates
   * the copies recorded before, and says what happened in a sentence for the thread; undefined when it has none.
   */
  readonly updateGitHubCopies: (request: SecretRequest, value: string) => Promise<string | undefined>;
  readonly postMessage: (channel: string, thread: string | undefined, text: string) => Promise<unknown>;
  /**
   * After a secret is saved for a paused job: resumes the job if nothing else is missing, and says what
   * happened in a sentence for the thread.
   */
  readonly resumeJob: (job: string, repo: string, group: SecretGroup) => Promise<string | undefined>;
  /** Hands a payload that isn't kiln's to eve's Slack route. */
  readonly forward: (body: string, headers: Headers) => Promise<Response>;
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly log: (event: string, fields?: Record<string, unknown>) => void;
  readonly nowSeconds?: () => number;
}

/**
 * Who may set secrets, from KILN_SECRET_ADMINS: a comma-separated list of Slack user IDs. Unset, anyone
 * in the workspace may, which suits a workspace of one; set it once anyone else can talk to the agent.
 */
export function secretEditors(value: string | undefined): (userId: string) => boolean {
  const ids = new Set(
    (value ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
  return (userId) => ids.size === 0 || ids.has(userId);
}

const notAllowed = (userId: string) =>
  `Only the people in \`KILN_SECRET_ADMINS\` can set repo secrets. Ask an operator to add your Slack user ID, \`${userId}\`.`;

const isGroup = (value: unknown): value is SecretGroup =>
  typeof value === "string" && (SECRET_GROUPS as readonly string[]).includes(value);

function parseGitHub(value: unknown): GitHubCopy[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((copy: Partial<GitHubCopy> | null) =>
    typeof copy?.repo === "string" && typeof copy.name === "string"
      ? [
          {
            repo: copy.repo,
            ...(typeof copy.environment === "string" && copy.environment
              ? { environment: copy.environment }
              : {}),
            name: copy.name,
          },
        ]
      : [],
  );
}

function parseRequest(value: unknown, isRepo: (repo: string) => boolean): SecretRequest | null {
  try {
    const parsed = JSON.parse(String(value)) as Partial<SecretRequest>;
    const github = parseGitHub(parsed.github);
    if (
      typeof parsed.repo === "string" &&
      typeof parsed.name === "string" &&
      isGroup(parsed.group) &&
      isRepo(parsed.repo)
    ) {
      return {
        repo: parsed.repo,
        group: parsed.group,
        name: parsed.name,
        description: typeof parsed.description === "string" ? parsed.description : "",
        ...(typeof parsed.expires === "string" && parsed.expires ? { expires: parsed.expires } : {}),
        ...(typeof parsed.job === "string" && parsed.job ? { job: parsed.job } : {}),
        ...(github.length > 0 ? { github } : {}),
      };
    }
  } catch {}
  return null;
}

function parseDeletion(value: unknown, isRepo: (repo: string) => boolean): SecretDeletion | null {
  try {
    const parsed = JSON.parse(String(value)) as Partial<SecretDeletion>;
    if (
      typeof parsed.repo === "string" &&
      typeof parsed.name === "string" &&
      isGroup(parsed.group) &&
      isRepo(parsed.repo)
    )
      return { repo: parsed.repo, group: parsed.group, name: parsed.name };
  } catch {}
  return null;
}

interface SlackPayload {
  type?: string;
  trigger_id?: string;
  user?: { id?: string };
  channel?: { id?: string };
  container?: { channel_id?: string; thread_ts?: string; message_ts?: string };
  message?: { ts?: string; thread_ts?: string };
  actions?: { action_id?: string; value?: string }[];
  view?: {
    callback_id?: string;
    private_metadata?: string;
    state?: { values?: Record<string, Record<string, { value?: string | null }>> };
  };
}

/** Replaces a clicked button's message with what happened; logged, not thrown, when Slack refuses. */
async function settle(deps: InteractivityDeps, channel: string, ts: string, text: string): Promise<void> {
  try {
    await deps.updateMessage(channel, ts, text, settledBlocks(text));
  } catch (error) {
    deps.log("secrets.message_update_failed", { channel, ts, error: String(error) });
  }
}

/** Handles Slack's interactivity webhook: kiln's secret button and modal here, everything else to eve. */
export async function handleInteractivity(request: Request, deps: InteractivityDeps): Promise<Response> {
  const body = await request.text();
  if (!deps.signingSecret) {
    deps.log("secrets.interactivity_unconfigured", { problem: "SLACK_SIGNING_SECRET is not set" });
    return deps.forward(body, request.headers);
  }
  const now = (deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  if (
    !verifySlackSignature(
      body,
      request.headers.get("x-slack-request-timestamp"),
      request.headers.get("x-slack-signature"),
      deps.signingSecret,
      now,
    )
  ) {
    return new Response("invalid signature", { status: 401 });
  }

  let payload: SlackPayload;
  try {
    payload = JSON.parse(new URLSearchParams(body).get("payload") ?? "") as SlackPayload;
  } catch {
    return deps.forward(body, request.headers);
  }
  const userId = payload.user?.id ?? "";

  const open =
    payload.type === "block_actions" && payload.actions?.find((a) => a.action_id === OPEN_ACTION_ID);
  if (open && payload.trigger_id) {
    const secret = parseRequest(open.value, deps.isRepo);
    const channel = payload.channel?.id ?? payload.container?.channel_id;
    let view: Record<string, unknown>;
    if (!deps.mayEdit(userId)) view = noticeModal("Not allowed", notAllowed(userId));
    else if (!secret || !channel)
      view = noticeModal("Can't set this", "This button no longer names a kiln repo.");
    else {
      const issue = secretNameIssue(secret.name, secret.group);
      view = issue
        ? noticeModal("Can't set this", issue)
        : secretModal({
            ...secret,
            channel,
            thread: payload.message?.thread_ts ?? payload.container?.thread_ts ?? payload.message?.ts,
          });
    }
    await deps.openView(payload.trigger_id, view);
    return new Response(null, { status: 200 });
  }

  const remove =
    payload.type === "block_actions" && payload.actions?.find((a) => a.action_id === DELETE_ACTION_ID);
  if (remove) {
    const deletion = parseDeletion(remove.value, deps.isRepo);
    const channel = payload.channel?.id ?? payload.container?.channel_id;
    const thread = payload.message?.thread_ts ?? payload.container?.thread_ts ?? payload.message?.ts;
    if (!deletion || !channel) return new Response(null, { status: 200 });
    const message = payload.container?.message_ts ?? payload.message?.ts;
    deps.waitUntil(
      (async () => {
        if (!deps.mayEdit(userId)) return deps.postMessage(channel, thread, notAllowed(userId));
        if (message) await settle(deps, channel, message, `<@${userId}> is deleting \`${deletion.name}\`…`);
        let text: string;
        try {
          const { deleted, github } = await deps.deleteSecret(deletion);
          deps.log("secrets.deleted", { ...deletion, user: userId, existed: deleted });
          text = deleted
            ? `<@${userId}> deleted \`${deletion.name}\` from *${deletion.repo}*'s *${deletion.group}* secrets. Jobs that start now don't have it.`
            : `\`${deletion.name}\` wasn't in *${deletion.repo}*'s *${deletion.group}* secrets; nothing to delete.`;
          if (github.length > 0)
            text += ` Its GitHub copies stay until they're deleted there: ${github.join("; ")}.`;
        } catch (error) {
          deps.log("secrets.delete_failed", { ...deletion, error: String(error) });
          text = `Deleting \`${deletion.name}\` failed: ${error instanceof Error ? error.message : String(error)}. Ask me to offer it again.`;
        }
        return message ? settle(deps, channel, message, text) : deps.postMessage(channel, thread, text);
      })().catch((error: unknown) =>
        deps.log("secrets.notice_failed", { ...deletion, error: String(error) }),
      ),
    );
    return new Response(null, { status: 200 });
  }

  const retired =
    payload.type === "block_actions" && payload.actions?.find((a) => a.action_id === RETIRED_COPY_ACTION_ID);
  if (retired) {
    const channel = payload.channel?.id ?? payload.container?.channel_id;
    const message = payload.container?.message_ts ?? payload.message?.ts;
    deps.log("secrets.retired_copy_clicked", { user: userId });
    if (channel && message)
      deps.waitUntil(
        settle(
          deps,
          channel,
          message,
          "Nothing was copied. A secret now goes to GitHub when it is saved, since kiln can't read a saved one back: ask me to ask for it again with its GitHub targets, and one save fills both.",
        ),
      );
    return new Response(null, { status: 200 });
  }

  if (payload.type === "view_submission" && payload.view?.callback_id === MODAL_CALLBACK_ID) {
    const errors = (text: string) =>
      Response.json({ response_action: "errors", errors: { [INPUT_BLOCK_ID]: text } });
    if (!deps.mayEdit(userId)) return errors(notAllowed(userId));
    let context: ModalContext;
    try {
      context = JSON.parse(payload.view.private_metadata ?? "") as ModalContext;
    } catch {
      return errors("This form is broken; ask for the secret again.");
    }
    const value = payload.view.state?.values?.[INPUT_BLOCK_ID]?.[INPUT_ACTION_ID]?.value?.trim() ?? "";
    try {
      const { channel: _channel, thread: _thread, ...request } = context;
      await deps.setSecret(request, value, userId);
    } catch (error) {
      deps.log("secrets.set_failed", {
        repo: context.repo,
        group: context.group,
        name: context.name,
        user: userId,
        error: String(error),
      });
      return errors(error instanceof Error ? error.message : String(error));
    }
    deps.log("secrets.set", {
      repo: context.repo,
      group: context.group,
      name: context.name,
      user: userId,
      job: context.job ?? null,
    });
    const { channel: _channel, thread: _thread, ...saved } = context;
    deps.waitUntil(
      (async () => {
        let github: string | undefined;
        try {
          github = await deps.updateGitHubCopies(saved, value);
        } catch (error) {
          deps.log("secrets.github_update_failed", {
            repo: context.repo,
            name: context.name,
            error: String(error),
          });
          github = "Its GitHub copies weren't updated; ask me to check them.";
        }
        let next = `Jobs started with its ${context.group} secrets get the new value.`;
        if (context.job) {
          try {
            next = (await deps.resumeJob(context.job, context.repo, context.group)) ?? next;
          } catch (error) {
            deps.log("secrets.resume_failed", { job: context.job, error: String(error) });
            next = `Job #${context.job} didn't resume; ask me to check it.`;
          }
        }
        await deps.postMessage(
          context.channel,
          context.thread,
          `<@${userId}> set \`${context.name}\` in *${context.repo}*'s *${context.group}* secrets. ${next}${github ? ` ${github}` : ""}`,
        );
      })().catch((error: unknown) => deps.log("secrets.notice_failed", { error: String(error) })),
    );
    return Response.json({ response_action: "clear" });
  }

  return deps.forward(body, request.headers);
}
