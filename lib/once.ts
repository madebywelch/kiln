/**
 * Doing something once, across turns that can run at the same time: two of the agent's turns on the
 * same news (a scheduled check and a job's report, say) each read that nothing was posted yet, and
 * both posted. The first caller to claim a key acts; a later one gets what it recorded instead. An
 * attempt that fails releases its key, so another can try. Keys live in their own store, outside the
 * agent's drive, and are never forgotten: a key names one piece of news.
 */

import { createHash } from "node:crypto";
import type { DriveStore } from "./drive.ts";

export type OnceResult<T> =
  | { readonly first: true; readonly result: T }
  /** `result` is what the first caller recorded; undefined while it is still acting. */
  | { readonly first: false; readonly result?: T };

const keyPath = (key: string) => `${createHash("sha256").update(key.trim()).digest("hex")}.json`;
const JSON_TYPE = "application/json";

export async function once<T>(store: DriveStore, key: string, act: () => Promise<T>): Promise<OnceResult<T>> {
  const path = keyPath(key);
  const claim = new TextEncoder().encode(JSON.stringify({ key, claimedAt: new Date().toISOString() }));
  if (!(await store.create(path, claim, JSON_TYPE))) {
    const recorded = await store.read(path);
    const { result } = recorded
      ? (JSON.parse(new TextDecoder().decode(recorded.bytes)) as { result?: T })
      : {};
    return result === undefined ? { first: false } : { first: false, result };
  }
  let result: T;
  try {
    result = await act();
  } catch (error) {
    await store.remove(path);
    throw error;
  }
  const done = { key, doneAt: new Date().toISOString(), result };
  await store.write(path, new TextEncoder().encode(JSON.stringify(done)), JSON_TYPE);
  return { first: true, result };
}
