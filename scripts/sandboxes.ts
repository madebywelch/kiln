/**
 * What the agent's Vercel sandboxes hold, and pruning the ones made without kiln's snapshot limit
 * (lib/sandboxes.ts).
 *
 *   pnpm sandboxes          sandboxes, snapshot storage, and what prune would delete
 *   pnpm sandboxes prune    deletes it
 *
 * Prune deletes each session sandbox idle longer than `sandboxSnapshotDays`, with its snapshots (eve
 * starts a fresh one if its thread comes back), puts the limit on the rest, and deletes their older
 * snapshots. eve's templates and sandboxes eve didn't make are left alone.
 *
 * Reaches Vercel as the agent's project with an OIDC token from `vercel env pull` into a temporary
 * file, or VERCEL_OIDC_TOKEN when it is set.
 */

import { parseArgs } from "node:util";
import { sandboxSnapshotDays } from "../lib/config.ts";
import {
  lacksRetention,
  type PrunePlan,
  prunePlan,
  type Storage,
  storage,
  vercelSandboxes,
} from "../lib/sandboxes.ts";
import { projectEnv } from "./vercel-env.ts";

const USAGE = "usage: pnpm sandboxes [prune]";

export function parseCommand(argv: readonly string[]): { readonly prune: boolean } {
  const { positionals } = parseArgs({ args: [...argv], allowPositionals: true, strict: true });
  if (positionals.length > 1 || (positionals[0] !== undefined && positionals[0] !== "prune"))
    throw new Error(USAGE);
  return { prune: positionals[0] === "prune" };
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

export function report(held: Storage, plan: PrunePlan): string {
  const total = held.current.bytes + held.older.bytes + held.templates.bytes;
  const count = held.current.count + held.older.count + held.templates.count;
  const lacking = plan.keep.filter(lacksRetention).length;
  return [
    `sandboxes: ${held.sandboxes.session} for sessions, ${held.sandboxes.limited} of them with kiln's snapshot limit; ${held.sandboxes.other} others (eve's templates, and any made outside eve)`,
    `snapshots: ${count}, ${gb(total)}`,
    `  each sandbox's newest: ${held.current.count}, ${gb(held.current.bytes)}`,
    `  older ones of the same sandboxes: ${held.older.count}, ${gb(held.older.bytes)}`,
    `  eve's earlier templates: ${held.templates.count}, ${gb(held.templates.bytes)}`,
    `prune: deletes ${plan.remove.length} session sandboxes idle over ${sandboxSnapshotDays} days, with their snapshots; keeps ${plan.keep.length}, limits ${lacking} of them, and deletes their older snapshots`,
    "",
  ].join("\n");
}

/** Runs `work` on every item, `width` at a time, and returns the ones that failed with why. */
async function eachLimited<T>(
  items: readonly T[],
  width: number,
  work: (item: T) => Promise<void>,
): Promise<{ item: T; error: string }[]> {
  const failed: { item: T; error: string }[] = [];
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      try {
        await work(item);
      } catch (error) {
        failed.push({ item, error: String(error) });
      }
    }
  };
  await Promise.all(Array.from({ length: width }, lane));
  return failed;
}

async function main(): Promise<void> {
  const command = parseCommand(process.argv.slice(2));
  process.env.VERCEL_OIDC_TOKEN = projectEnv(["VERCEL_OIDC_TOKEN"]).VERCEL_OIDC_TOKEN;
  const [sandboxes, snapshots] = await Promise.all([vercelSandboxes.all(), vercelSandboxes.snapshots()]);
  const plan = prunePlan(sandboxes, Date.now());
  process.stdout.write(report(storage(sandboxes, snapshots), plan));
  if (!command.prune) return;

  const removeFailed = await eachLimited(plan.remove, 8, (sandbox) => vercelSandboxes.remove(sandbox.name));
  let dropped = 0;
  const keepFailed = await eachLimited(plan.keep, 8, async (sandbox) => {
    if (lacksRetention(sandbox)) await vercelSandboxes.retain(sandbox.name);
    dropped += await vercelSandboxes.dropOlderSnapshots(sandbox.name);
  });
  process.stdout.write(
    `deleted ${plan.remove.length - removeFailed.length} sandboxes; limited the ${plan.keep.length - keepFailed.length} kept and deleted ${dropped} of their older snapshots. Vercel deletes a removed sandbox's snapshots in the background.\n`,
  );
  for (const { item, error } of [...removeFailed, ...keepFailed])
    process.stderr.write(`failed: ${item.name}: ${error}\n`);
  if (removeFailed.length || keepFailed.length) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
