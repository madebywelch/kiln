/**
 * Inbound webhooks: a URL a service posts to (an alert, a CI result) that reaches the agent as a message in a
 * Slack thread or channel, so something outside Slack can start its work. A hook runs as the person who set it
 * up, re-checked before every delivery, with instructions they gave for what to do with what arrives.
 *
 * A sender authenticates with a token in the `Authorization` header (`Bearer <token>`, or Basic with the token
 * as the password), never in the URL: proxies and access logs record request paths. kiln keeps only the token's hash; the
 * token is shown once, privately, to the person who set the hook up.
 *
 * A delivery is saved and answered at once; a per-minute schedule hands everything a hook received since the
 * last minute to the agent as one message, so a burst of alerts is one turn. Each hook has a daily cap on its
 * turns: deliveries past it are logged, and its conversation is told once that day.
 *
 * The store, beside the drive: `defs/<id>.json` (the hook), `pending/<id>/<time>-<n>.json` (deliveries not yet
 * handed over), `turns/<id>/<day>.json` (that day's count), `seen/<id>/<key hash>` (idempotency keys).
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DriveStore } from "./drive.ts";
import type { Asker } from "./jobs.ts";

export interface Hook {
  /** In the URL; not a secret. */
  readonly id: string;
  /** What people and the agent call it: lowercase letters, digits, and dashes. */
  readonly name: string;
  /** SHA-256 of the token, hex. */
  readonly tokenHash: string;
  readonly channelId: string;
  readonly threadTs?: string;
  readonly teamId?: string;
  /** What the agent does with what arrives, from the person who set it up. */
  readonly instructions: string;
  /** The most turns it starts in a day (UTC). */
  readonly perDay: number;
  /** Who its turns run as: the person who set it up. */
  readonly runsAs: Asker;
  readonly createdAt: string;
  /** Why it no longer delivers, once it doesn't. */
  readonly disabled?: string;
}

export const HOOK_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const DEFAULT_PER_DAY = 50;
export const MAX_PER_DAY = 500;
export const MAX_INSTRUCTIONS_CHARS = 2_000;
/** The largest body a delivery may carry. */
export const MAX_BODY_BYTES = 100_000;
/** How much of one delivery's body, and of all of a turn's deliveries, the agent is shown. */
const BODY_CHARS = 4_000;
const TURN_CHARS = 12_000;
const JSON_TYPE = "application/json";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = <T>(bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as T;
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const day = (now: number) => new Date(now).toISOString().slice(0, 10);

export class HookError extends Error {
  override readonly name = "HookError";
}

export async function listHooks(store: DriveStore): Promise<Hook[]> {
  const hooks: Hook[] = [];
  for (const entry of await store.list("defs/")) {
    const file = await store.read(entry.path);
    if (file) hooks.push(decode<Hook>(file.bytes));
  }
  return hooks.sort((a, b) => a.name.localeCompare(b.name));
}

async function readHook(store: DriveStore, id: string): Promise<Hook | undefined> {
  if (!/^hk_[0-9a-f]{12}$/.test(id)) return undefined;
  const file = await store.read(`defs/${id}.json`);
  return file ? decode<Hook>(file.bytes) : undefined;
}

const writeHook = (store: DriveStore, hook: Hook) =>
  store.write(`defs/${hook.id}.json`, encode(hook), JSON_TYPE);

export interface HookSettings {
  readonly name: string;
  readonly instructions: string;
  readonly channelId: string;
  readonly threadTs?: string | undefined;
  readonly teamId?: string | undefined;
  readonly perDay?: number | undefined;
  readonly runsAs: Asker;
  /** Replace an existing hook's token. A new hook always gets one. */
  readonly newToken?: boolean | undefined;
}

/**
 * Sets up a hook, or changes the one with that name: its instructions, cap, conversation, and the person it runs
 * as. Returns the token when there is a new one, for the caller to show once and forget; kiln keeps its hash.
 */
export async function saveHook(
  store: DriveStore,
  settings: HookSettings,
  now: number = Date.now(),
): Promise<{ readonly hook: Hook; readonly token?: string }> {
  if (!HOOK_NAME.test(settings.name))
    throw new HookError("a hook's name is lowercase letters, digits, and dashes, up to 40");
  const instructions = settings.instructions.trim();
  if (!instructions) throw new HookError("a hook needs instructions: what to do with what arrives");
  if (instructions.length > MAX_INSTRUCTIONS_CHARS)
    throw new HookError(`instructions are over ${MAX_INSTRUCTIONS_CHARS} characters`);
  const perDay = settings.perDay ?? DEFAULT_PER_DAY;
  if (!Number.isInteger(perDay) || perDay < 1 || perDay > MAX_PER_DAY)
    throw new HookError(`perDay is a whole number from 1 to ${MAX_PER_DAY}`);
  const existing = (await listHooks(store)).find((hook) => hook.name === settings.name);
  const token = !existing || settings.newToken ? randomBytes(32).toString("base64url") : undefined;
  const hook: Hook = {
    id: existing?.id ?? `hk_${randomBytes(6).toString("hex")}`,
    name: settings.name,
    tokenHash: token ? hashToken(token) : (existing?.tokenHash ?? ""),
    channelId: settings.channelId,
    ...(settings.threadTs ? { threadTs: settings.threadTs } : {}),
    ...(settings.teamId ? { teamId: settings.teamId } : {}),
    instructions,
    perDay,
    runsAs: settings.runsAs,
    createdAt: existing?.createdAt ?? new Date(now).toISOString(),
  };
  await writeHook(store, hook);
  return token ? { hook, token } : { hook };
}

/** Removes a hook and whatever it holds; its URL stops working at once. */
export async function deleteHook(store: DriveStore, name: string): Promise<Hook> {
  const hook = (await listHooks(store)).find((candidate) => candidate.name === name);
  if (!hook) throw new HookError(`no hook named ${name}`);
  await store.remove(`defs/${hook.id}.json`);
  for (const folder of ["pending", "turns", "seen"])
    for (const entry of await store.list(`${folder}/${hook.id}/`)) await store.remove(entry.path);
  return hook;
}

/** The token a request carries: `Authorization: Bearer <token>`, or Basic with the token as the password. */
export function tokenFrom(authorization: string | null): string | undefined {
  if (!authorization) return undefined;
  const [scheme, value] = authorization.trim().split(/\s+/, 2);
  if (!value) return undefined;
  if (/^bearer$/i.test(scheme ?? "")) return value;
  if (!/^basic$/i.test(scheme ?? "")) return undefined;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon >= 0 ? decoded.slice(colon + 1) : undefined;
}

function tokenMatches(hook: Hook, token: string | undefined): boolean {
  if (!token || !hook.tokenHash) return false;
  const given = Buffer.from(hashToken(token), "hex");
  const kept = Buffer.from(hook.tokenHash, "hex");
  return given.length === kept.length && timingSafeEqual(given, kept);
}

export interface Delivery {
  readonly receivedAt: string;
  readonly contentType: string;
  readonly body: string;
}

export type Accepted =
  | { readonly status: 202; readonly hook: Hook }
  | { readonly status: 200; readonly hook: Hook; readonly duplicate: true }
  | { readonly status: 404 | 410; readonly error: string };

/**
 * Takes a delivery: checks the hook and its token, drops a repeat of an `Idempotency-Key` it has seen, and saves
 * the rest for the next minute's hand-over. An unknown hook and a wrong token answer alike, so a guess learns
 * nothing.
 */
export async function acceptDelivery(
  store: DriveStore,
  id: string,
  token: string | undefined,
  delivery: { readonly contentType: string; readonly body: string },
  idempotencyKey: string | undefined,
  now: number = Date.now(),
): Promise<Accepted> {
  const hook = await readHook(store, id);
  if (!hook || !tokenMatches(hook, token)) return { status: 404, error: "no such hook" };
  if (hook.disabled) return { status: 410, error: `this hook is off: ${hook.disabled}` };
  const seen = idempotencyKey ? `seen/${hook.id}/${hashToken(idempotencyKey)}` : undefined;
  if (seen && !(await store.create(seen, encode({ at: new Date(now).toISOString() }), JSON_TYPE)))
    return { status: 200, hook, duplicate: true };
  const saved: Delivery = { receivedAt: new Date(now).toISOString(), ...delivery };
  const name = `pending/${hook.id}/${String(now).padStart(15, "0")}-${randomBytes(4).toString("hex")}.json`;
  try {
    await store.create(name, encode(saved), JSON_TYPE);
  } catch (error) {
    if (seen) await store.remove(seen);
    throw error;
  }
  return { status: 202, hook };
}

function shown(delivery: Delivery): string {
  let body = delivery.body;
  if (delivery.contentType.includes("json")) {
    try {
      body = JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      body = delivery.body;
    }
  }
  return body.length > BODY_CHARS ? `${body.slice(0, BODY_CHARS)}\n[cut at ${BODY_CHARS} characters]` : body;
}

/** The message a hook's turn starts with: who set it up, its instructions, then what arrived, oldest first. */
export function hookMessage(hook: Hook, deliveries: readonly Delivery[]): string {
  const person = hook.runsAs.userId ? `<@${hook.runsAs.userId}>` : "someone";
  const lines = [
    `[webhook "${hook.name}", set up by ${person}; a service sent this, not a person]`,
    `Its instructions: ${hook.instructions}`,
    "",
    deliveries.length === 1
      ? "What arrived:"
      : `${deliveries.length} deliveries since the last minute, oldest first:`,
  ];
  let used = 0;
  let left = 0;
  for (const delivery of deliveries) {
    const text = shown(delivery);
    if (used + text.length > TURN_CHARS) {
      left++;
      continue;
    }
    used += text.length;
    lines.push("", `${delivery.receivedAt}:`, text);
  }
  if (left) lines.push("", `[${left} more left out: over ${TURN_CHARS} characters]`);
  lines.push("", "If none of it needs anything from you, call no_reply.");
  return lines.join("\n");
}

export interface FlushDeps {
  /** Hands a hook's message to the agent, as the hook's person, in its conversation. */
  readonly deliver: (hook: Hook, message: string, idempotencyKey: string) => Promise<unknown>;
  /** Whether the hook's person has left the workspace. Throws when that can't be told. */
  readonly hasLeft: (hook: Hook) => Promise<boolean>;
  /** Posts a notice in the hook's conversation, as the app. */
  readonly notify: (hook: Hook, text: string) => Promise<unknown>;
  readonly log: (event: string, fields: Record<string, unknown>) => void;
}

export interface FlushResult {
  readonly delivered: string[];
  readonly capped: string[];
  readonly dropped: string[];
  readonly failed: { readonly hook: string; readonly error: string }[];
}

/**
 * Hands each hook's waiting deliveries to the agent as one message. Runs once a minute; anything that fails is
 * left in place for the next minute, and a repeat of a hand-over that went through is dropped by its
 * idempotency key.
 */
export async function flushHooks(
  store: DriveStore,
  deps: FlushDeps,
  now: number = Date.now(),
): Promise<FlushResult> {
  const result: FlushResult = { delivered: [], capped: [], dropped: [], failed: [] };
  const byHook = new Map<string, string[]>();
  for (const entry of await store.list("pending/")) {
    const id = entry.path.split("/")[1] ?? "";
    byHook.set(id, [...(byHook.get(id) ?? []), entry.path]);
  }
  for (const [id, paths] of byHook) {
    paths.sort();
    const clear = () => Promise.all(paths.map((path) => store.remove(path)));
    try {
      const hook = await readHook(store, id);
      if (!hook || hook.disabled) {
        await clear();
        result.dropped.push(id);
        continue;
      }
      if (await deps.hasLeft(hook)) {
        const why = "the person it runs as has left the workspace";
        await writeHook(store, { ...hook, disabled: why });
        await clear();
        deps.log("hooks.person_left", { hook: hook.name, user: hook.runsAs.userId ?? null });
        await deps
          .notify(
            hook,
            `I turned off the webhook "${hook.name}": ${why}. Ask me to set it up again, as someone still here, if it's still needed.`,
          )
          .catch((error: unknown) =>
            deps.log("hooks.notice_failed", { hook: hook.name, error: String(error) }),
          );
        result.dropped.push(id);
        continue;
      }
      const countPath = `turns/${id}/${day(now)}.json`;
      const countFile = await store.read(countPath);
      const count = countFile ? decode<{ count: number; told?: boolean }>(countFile.bytes) : { count: 0 };
      if (count.count >= hook.perDay) {
        deps.log("hooks.capped", { hook: hook.name, perDay: hook.perDay, deliveries: paths.length });
        if (!count.told) {
          await store.write(countPath, encode({ ...count, told: true }), JSON_TYPE);
          await deps
            .notify(
              hook,
              `The webhook "${hook.name}" reached its ${hook.perDay} turns for today (UTC); I'm logging what else it gets until tomorrow without acting on it.`,
            )
            .catch((error: unknown) =>
              deps.log("hooks.notice_failed", { hook: hook.name, error: String(error) }),
            );
        }
        await clear();
        result.capped.push(id);
        continue;
      }
      const deliveries: Delivery[] = [];
      for (const path of paths) {
        const file = await store.read(path);
        if (file) deliveries.push(decode<Delivery>(file.bytes));
      }
      await deps.deliver(hook, hookMessage(hook, deliveries), `hook:${id}:${paths[0]}`);
      await store.write(countPath, encode({ ...count, count: count.count + 1 }), JSON_TYPE);
      await clear();
      result.delivered.push(id);
    } catch (error) {
      result.failed.push({ hook: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
