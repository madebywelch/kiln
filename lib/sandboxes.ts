/**
 * The agent's ring0.run sandboxes and template snapshots.
 *
 * eve gives every session that uses its sandbox its own microVM (`eve-sbx-ring0-…`), created at the
 * first use, hibernated to $0/sec once idle (deleted instead when a scheduled turn opened it), and
 * destroyed when the session ends. Template snapshots (`eve-sbx-tpl-ring0-…`) keep their stopped
 * builder microVM ($0/sec) so ZFS clones succeed on `from_snapshot`. kiln's hourly schedule deletes
 * session sandboxes that are stopped, errored, or hibernated longer than `sandboxSnapshotDays`, and
 * `pnpm sandboxes` reports everything kiln owns on ring0 and prunes stale sessions and older
 * templates. Non-kiln sandboxes and snapshots on the same ring0 account are never touched.
 */

import { sandboxSnapshotDays } from "./config.ts";
import {
  createRing0Client,
  type Ring0BalanceSummary,
  type Ring0SandboxRecord,
  type Ring0SnapshotRecord,
} from "./ring0.ts";
import { RING0_SESSION_PREFIX, RING0_TEMPLATE_PREFIX } from "./ring0-sandbox.ts";

const DAY_MS = 86_400_000;
const ACTIVE_STATES = new Set(["running", "creating"]);

export const isSessionSandbox = (sandbox: Pick<Ring0SandboxRecord, "name">): boolean =>
  typeof sandbox.name === "string" && sandbox.name.startsWith(RING0_SESSION_PREFIX);

export const isTemplateSandbox = (sandbox: Pick<Ring0SandboxRecord, "name">): boolean =>
  typeof sandbox.name === "string" && sandbox.name.startsWith(RING0_TEMPLATE_PREFIX);

export const isTemplateSnapshot = (snapshot: Pick<Ring0SnapshotRecord, "label">): boolean =>
  snapshot.label.startsWith(RING0_TEMPLATE_PREFIX);

/** When a sandbox last changed state, in epoch milliseconds. */
export const lastActiveMs = (
  sandbox: Pick<Ring0SandboxRecord, "last_state_change_unix" | "created_at">,
): number =>
  sandbox.last_state_change_unix > 0 ? sandbox.last_state_change_unix * 1000 : Date.parse(sandbox.created_at);

export interface PrunePlan {
  /** Session sandboxes stopped, errored, or hibernated past `idleDays`. */
  readonly removeSandboxes: Ring0SandboxRecord[];
  /** Session sandboxes still active or hibernated within `idleDays`. */
  readonly keepSandboxes: Ring0SandboxRecord[];
  /** Template snapshots older than the newest `keepTemplates` usable templates. */
  readonly removeSnapshots: Ring0SnapshotRecord[];
  /** Newest `keepTemplates` template snapshots kept for live deploys and rollbacks. */
  readonly keepSnapshots: Ring0SnapshotRecord[];
  /** Stopped template builder sandboxes whose snapshots are no longer kept. */
  readonly removeTemplates: Ring0SandboxRecord[];
}

function newestFirstByCreated<T extends { readonly created_at: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/**
 * Decides which kiln-owned ring0 sandboxes and template snapshots to delete. Never includes running
 * or creating session sandboxes, and never touches sandboxes or snapshots outside kiln's prefixes.
 */
export function prunePlan(
  sandboxes: readonly Ring0SandboxRecord[],
  snapshots: readonly Ring0SnapshotRecord[],
  now: number,
  idleDays: number = sandboxSnapshotDays,
  keepTemplates = 2,
): PrunePlan {
  const cutoff = now - idleDays * DAY_MS;
  const session = sandboxes.filter(isSessionSandbox);
  const staleSession = (sandbox: Ring0SandboxRecord) =>
    !ACTIVE_STATES.has(sandbox.state) &&
    (sandbox.state === "stopped" || sandbox.state === "error" || lastActiveMs(sandbox) < cutoff);

  const templateSnaps = newestFirstByCreated(snapshots.filter(isTemplateSnapshot));
  const keepSnapshots = templateSnaps.slice(0, Math.max(0, keepTemplates));
  const removeSnapshots = templateSnaps.slice(Math.max(0, keepTemplates));
  const keptBuilderIds = new Set(keepSnapshots.map((s) => s.sandbox_id));

  const templateBuilders = sandboxes.filter(isTemplateSandbox);
  const removeTemplates = templateBuilders.filter(
    (sandbox) => !ACTIVE_STATES.has(sandbox.state) && !keptBuilderIds.has(sandbox.id),
  );

  return {
    removeSandboxes: session.filter(staleSession),
    keepSandboxes: session.filter((sandbox) => !staleSession(sandbox)),
    removeSnapshots,
    keepSnapshots,
    removeTemplates,
  };
}

export interface Ring0Summary {
  readonly session: {
    readonly total: number;
    readonly running: number;
    readonly hibernated: number;
    readonly stopped: number;
  };
  readonly templates: { readonly sandboxes: number; readonly snapshots: number; readonly deltaMib: number };
  readonly otherSandboxes: number;
  readonly otherSnapshots: number;
}

/** Counts what kiln holds on ring0 separately from unrelated sandboxes and snapshots on the account. */
export function summarize(
  sandboxes: readonly Ring0SandboxRecord[],
  snapshots: readonly Ring0SnapshotRecord[],
): Ring0Summary {
  const session = sandboxes.filter(isSessionSandbox);
  const templateSandboxes = sandboxes.filter(isTemplateSandbox);
  const templateSnaps = snapshots.filter(isTemplateSnapshot);
  return {
    session: {
      total: session.length,
      running: session.filter((s) => s.state === "running" || s.state === "creating").length,
      hibernated: session.filter((s) => s.state === "hibernated").length,
      stopped: session.filter((s) => s.state === "stopped" || s.state === "error").length,
    },
    templates: {
      sandboxes: templateSandboxes.length,
      snapshots: templateSnaps.length,
      deltaMib: templateSnaps.reduce((sum, s) => sum + s.delta_mib, 0),
    },
    otherSandboxes: sandboxes.length - session.length - templateSandboxes.length,
    otherSnapshots: snapshots.length - templateSnaps.length,
  };
}

export interface Ring0SandboxApi {
  readonly listSandboxes: () => Promise<Ring0SandboxRecord[]>;
  readonly listSnapshots: () => Promise<Ring0SnapshotRecord[]>;
  readonly destroySandbox: (id: string) => Promise<void>;
  readonly deleteSnapshot: (snapshotId: string) => Promise<void>;
  readonly getBalance?: () => Promise<Ring0BalanceSummary>;
}

export interface PrunedSessions {
  readonly deleted: string[];
  readonly failed: { readonly id: string; readonly name: string; readonly error: string }[];
}

/** Deletes kiln session sandboxes that are stopped, errored, or hibernated past `idleDays`. */
export async function pruneStaleSandboxes(
  api: Pick<Ring0SandboxApi, "listSandboxes" | "destroySandbox">,
  now = Date.now(),
  idleDays: number = sandboxSnapshotDays,
): Promise<PrunedSessions> {
  const sandboxes = await api.listSandboxes();
  const plan = prunePlan(sandboxes, [], now, idleDays);
  const deleted: string[] = [];
  const failed: { id: string; name: string; error: string }[] = [];
  for (const sandbox of plan.removeSandboxes) {
    try {
      await api.destroySandbox(sandbox.id);
      deleted.push(sandbox.id);
    } catch (error) {
      failed.push({ id: sandbox.id, name: sandbox.name ?? sandbox.id, error: String(error) });
    }
  }
  return { deleted, failed };
}

/** Builds a `Ring0SandboxApi` from `apiKey` and optional endpoint overrides. */
export function ring0Sandboxes(apiKey: string, apiUrl?: string): Ring0SandboxApi {
  const client = createRing0Client({ apiKey, apiUrl });
  return {
    listSandboxes: () => client.listSandboxes(),
    listSnapshots: () => client.listSnapshots(),
    destroySandbox: (id) => client.destroySandbox(id),
    deleteSnapshot: (snapshotId) => client.deleteSnapshot(snapshotId),
    getBalance: () => client.getBalance(),
  };
}
