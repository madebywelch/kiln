/**
 * What the canvas tools share: naming the canvas a person meant, its link, and Slack's refusals in words the
 * agent can act on.
 */

import { canvasId, canvasMarkdown } from "../../lib/canvas.ts";
import { downloadSlackFile, SlackApiError, slackApi } from "./slack.ts";

/** The most Markdown Slack takes in one canvas write. */
export const MAX_CANVAS_MARKDOWN = 1_000_000;

export const CANVAS_MARKDOWN =
  "Canvas Markdown: # to ### headings, paragraphs, **bold**, _italic_, ~~struck~~, `code`, ``` code blocks, " +
  "> quotes, - and 1. lists, - [ ] checklists, tables, links, ![](@U0123ABCD) to mention a person and " +
  "![](#C0123ABCD) a channel. No Block Kit, nothing below ###, and no code block inside a list.";

/** The canvas ID in what the agent passed, or an error saying what it takes. */
export function canvasIdOf(ref: string): string {
  const id = canvasId(ref);
  if (!id) throw new Error(`"${ref}" is not a canvas: pass its ID, such as F0123ABCD, or a link to it`);
  return id;
}

/** Downloads a canvas and returns its metadata and Markdown content. */
export async function readCanvas(
  id: string,
  teamId?: string,
): Promise<{ readonly title: string; readonly link?: string; readonly markdown: string }> {
  let file: {
    title?: unknown;
    name?: unknown;
    permalink?: unknown;
    url_private_download?: unknown;
    url_private?: unknown;
  };
  try {
    file = ((await slackApi("files.info", { file: id }, teamId)).file ?? {}) as typeof file;
  } catch (error) {
    throw canvasError(error);
  }
  const url = [file.url_private_download, file.url_private].find((u) => typeof u === "string") as
    | string
    | undefined;
  if (!url) throw new Error("Slack gave no way to download this canvas");
  const markdown = canvasMarkdown(await (await downloadSlackFile(url, teamId)).text());
  return {
    title: String(file.title ?? file.name ?? ""),
    ...(typeof file.permalink === "string" ? { link: file.permalink } : {}),
    markdown,
  };
}

/** A canvas's link, from its file; undefined when Slack won't say. */
export async function canvasLink(id: string, teamId?: string): Promise<string | undefined> {
  try {
    const info = await slackApi("files.info", { file: id }, teamId);
    const permalink = (info.file as { permalink?: unknown } | undefined)?.permalink;
    return typeof permalink === "string" ? permalink : undefined;
  } catch {
    return undefined;
  }
}

const SAYS: Readonly<Record<string, string>> = {
  missing_scope:
    "the Slack app lacks the canvases:read and canvases:write scopes: whoever runs kiln adds them and reinstalls the app (docs/slack.md)",
  canvas_not_found:
    "no such canvas, or you can't see it: invite the app to its channel, or ask its owner to share it with the app",
  file_not_found:
    "no such canvas, or you can't see it: invite the app to its channel, or ask its owner to share it with the app",
  canvas_deleted: "that canvas was deleted",
  access_denied: "you can read this canvas but not change it: ask its owner to give the app edit access",
  no_permission: "you can't do that in this channel: invite the app to it first",
  restricted_action: "this workspace doesn't let the app do that with canvases",
  canvas_editing_locked: "someone is changing the canvas right now: try again in a moment",
  canvas_disabled_user_team: "canvases are turned off in this workspace",
  free_team_canvas_tab_already_exists:
    "on Slack's free plan a channel has one canvas: find it with canvas_list and change it with canvas_edit",
  free_teams_cannot_create_standalone_canvases: "on Slack's free plan a canvas must belong to a channel",
  free_teams_cannot_edit_standalone_canvases: "on Slack's free plan only a channel's canvas can be changed",
  not_in_channel: "the app isn't in that channel: invite it first",
  channel_not_found: "no such channel, or the app isn't in it",
};

/** Slack's refusal as the agent should hear it; Markdown Slack refused keeps Slack's reason. */
export function canvasError(error: unknown): Error {
  if (!(error instanceof SlackApiError)) return error instanceof Error ? error : new Error(String(error));
  const says = SAYS[error.code];
  if (says) return new Error(says);
  if (error.code === "canvas_creation_failed" || error.code === "canvas_editing_failed")
    return new Error(
      `Slack refused the canvas's Markdown${error.detail ? `: ${error.detail}` : ""}. ${CANVAS_MARKDOWN}`,
    );
  return error;
}
