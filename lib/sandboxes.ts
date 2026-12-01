/**
 * The agent's Vercel sandboxes and their snapshots.
 *
 * eve gives every session its own persistent sandbox as the session starts, and Vercel snapshots its
 * disk (about 300 MB) each time it stops idle. eve deletes a sandbox only when its session ends, 30
 * days after its last turn, and sets no snapshot limit on it, so every stop of every session kept a
 * snapshot for 30 days: 600 GB in kiln's first ten days. kiln sets the limit on each session sandbox
 * once eve has made it (`retainNewSandboxes`, every minute): its newest snapshot only, gone
 * `sandboxSnapshotDays` after its last use. eve's own sandbox options can't carry the limit, since eve
 * builds its template from them too, and an expired template stops every new session until the next
 * deploy. `pnpm sandboxes` shows what they hold and prunes sandboxes made without the limit.
 */

import { Sandbox, Snapshot } from "@vercel/sandbox";
import { sandboxSnapshotDays } from "./config.ts";

/** eve's name for a session's sandbox (`vercelSessionName`). Its templates are `eve-sbx-tpl-vercel-…`. */
export const SESSION_SANDBOX_PREFIX = "eve-sbx-vercel-";

const DAY_MS = 86_400_000;

/** kiln's snapshot limit on a session sandbox. */
export const SNAPSHOT_RETENTION = {
  snapshotExpiration: sandboxSnapshotDays * DAY_MS,
  keepLastSnapshots: { count: 1, deleteEvicted: true },
} as const;

/** How far back each run looks: a sandbox one run failed to limit is tried again for an hour. */
export const RETAIN_WINDOW_MS = 60 * 60_000;

/** What kiln reads of a sandbox: `Sandbox.list`'s metadata. */
export interface SandboxInfo {
  readonly name: string;
  readonly status: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly statusUpdatedAt?: number;
  readonly currentSnapshotId?: string;
  readonly keepLastSnapshots?: { readonly count: number } | null;
}

/** What kiln reads of a snapshot: `Snapshot.list`'s metadata. */
export interface SnapshotInfo {
  readonly id: string;
  readonly status: string;
  readonly sizeBytes: number;
  readonly creationMethod?: string;
}

export const isSessionSandbox = (sandbox: SandboxInfo): boolean =>
  sandbox.name.startsWith(SESSION_SANDBOX_PREFIX);

/** A session sandbox with no snapshot limit. One eve limited itself (a tool session's) keeps eve's. */
export const lacksRetention = (sandbox: SandboxInfo): boolean =>
  isSessionSandbox(sandbox) && !sandbox.keepLastSnapshots;

/** When a sandbox last started or stopped. A change to its settings doesn't count. */
export const lastActive = (sandbox: SandboxInfo): number => sandbox.statusUpdatedAt ?? sandbox.updatedAt;

export interface SandboxApi {
  /** The project's sandboxes, newest first. */
  readonly newestFirst: () => AsyncIterable<SandboxInfo>;
  /** Sets SNAPSHOT_RETENTION on a sandbox without starting it. */
  readonly retain: (name: string) => Promise<void>;
}

export interface Retained {
  readonly retained: string[];
  readonly failed: { readonly name: string; readonly error: string }[];
}

/** Sets kiln's snapshot limit on each session sandbox made in the last hour that has none. */
export async function retainNewSandboxes(api: SandboxApi, now = Date.now()): Promise<Retained> {
  const retained: string[] = [];
  const failed: { name: string; error: string }[] = [];
  for await (const sandbox of api.newestFirst()) {
    if (sandbox.createdAt < now - RETAIN_WINDOW_MS) break;
    if (!lacksRetention(sandbox)) continue;
    try {
      await api.retain(sandbox.name);
      retained.push(sandbox.name);
    } catch (error) {
      failed.push({ name: sandbox.name, error: String(error) });
    }
  }
  return { retained, failed };
}

const BUSY = new Set(["pending", "running", "stopping", "snapshotting"]);

export interface PrunePlan {
  /** Session sandboxes idle longer than kiln keeps a snapshot: deleted, with their snapshots. */
  readonly remove: SandboxInfo[];
  /** The other session sandboxes: limited if they aren't, and their older snapshots deleted. */
  readonly keep: SandboxInfo[];
}

/**
 * Brings session sandboxes in line with kiln's limit: one idle longer than `idleDays` goes, as its
 * snapshot would have; the rest keep their newest snapshot. A sandbox that is running is kept. Templates
 * and sandboxes eve didn't make are left out of both.
 */
export function prunePlan(
  sandboxes: readonly SandboxInfo[],
  now: number,
  idleDays: number = sandboxSnapshotDays,
): PrunePlan {
  const idle = (sandbox: SandboxInfo) =>
    !BUSY.has(sandbox.status) && lastActive(sandbox) < now - idleDays * DAY_MS;
  const session = sandboxes.filter(isSessionSandbox);
  return { remove: session.filter(idle), keep: session.filter((sandbox) => !idle(sandbox)) };
}

export interface Storage {
  readonly sandboxes: { readonly session: number; readonly limited: number; readonly other: number };
  /** Snapshots that exist, in count and bytes, by what holds them. */
  readonly current: { readonly count: number; readonly bytes: number };
  readonly older: { readonly count: number; readonly bytes: number };
  readonly templates: { readonly count: number; readonly bytes: number };
}

/**
 * What the project's sandboxes hold: each sandbox's current snapshot, the older snapshots a sandbox
 * without kiln's limit piles up, and eve's templates (the snapshots it takes itself).
 */
export function storage(sandboxes: readonly SandboxInfo[], snapshots: readonly SnapshotInfo[]): Storage {
  const current = new Set(sandboxes.flatMap((sandbox) => sandbox.currentSnapshotId ?? []));
  const tally = (kept: (snapshot: SnapshotInfo) => boolean) => {
    const picked = snapshots.filter((snapshot) => snapshot.status === "created" && kept(snapshot));
    return { count: picked.length, bytes: picked.reduce((sum, snapshot) => sum + snapshot.sizeBytes, 0) };
  };
  const session = sandboxes.filter(isSessionSandbox);
  return {
    sandboxes: {
      session: session.length,
      limited: session.filter((sandbox) => !lacksRetention(sandbox)).length,
      other: sandboxes.length - session.length,
    },
    current: tally((snapshot) => current.has(snapshot.id)),
    older: tally((snapshot) => !current.has(snapshot.id) && snapshot.creationMethod !== "manual"),
    templates: tally((snapshot) => !current.has(snapshot.id) && snapshot.creationMethod === "manual"),
  };
}

/** Collects a paginated listing. */
async function collect<T>(pages: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of pages) items.push(item);
  return items;
}

/**
 * The project's sandboxes through Vercel's API, as the project the OIDC token names: the function's
 * own on Vercel, `vercel env pull`'s locally.
 */
export const vercelSandboxes = {
  async *newestFirst(): AsyncIterable<SandboxInfo> {
    yield* await Sandbox.list({ sortBy: "createdAt", sortOrder: "desc", limit: 50 });
  },
  async retain(name: string): Promise<void> {
    const sandbox = await Sandbox.get({ name, resume: false });
    await sandbox.update({
      snapshotExpiration: SNAPSHOT_RETENTION.snapshotExpiration,
      keepLastSnapshots: { ...SNAPSHOT_RETENTION.keepLastSnapshots },
    });
  },
  all: async (): Promise<SandboxInfo[]> => await collect(await Sandbox.list({ limit: 50 })),
  snapshots: async (): Promise<SnapshotInfo[]> => await collect(await Snapshot.list({ limit: 50 })),
  /** Deletes a sandbox and the snapshots no other sandbox uses. */
  async remove(name: string): Promise<void> {
    await (await Sandbox.get({ name, resume: false })).delete({ deleteOrphanSnapshots: true });
  },
  /** Deletes a sandbox's snapshots other than its current one. Returns how many. */
  async dropOlderSnapshots(name: string): Promise<number> {
    const sandbox = await Sandbox.get({ name, resume: false });
    const older = (await collect(await sandbox.listSnapshots({ limit: 50 }))).filter(
      (snapshot) => snapshot.status === "created" && snapshot.id !== sandbox.currentSnapshotId,
    );
    for (const snapshot of older) await (await Snapshot.get({ snapshotId: snapshot.id })).delete();
    return older.length;
  },
};
