/**
 * What the agent's ring0.run sandboxes and template snapshots hold, and pruning stale ones
 * (lib/sandboxes.ts).
 *
 *   pnpm sandboxes          ring0 session sandboxes, templates, balance, and what prune deletes
 *   pnpm sandboxes prune    deletes stale session sandboxes and older templates
 *
 * Prune deletes kiln session sandboxes (`eve-sbx-ring0-*`) that are stopped, errored, or
 * hibernated longer than `sandboxSnapshotDays`, plus template snapshots and stopped template
 * builders beyond the newest two. Sandboxes and snapshots outside kiln's prefixes are left alone.
 *
 * Reads `RING0_API_KEY` from the environment, `.env.local`, or `.env`.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { sandboxSnapshotDays } from "../lib/config.ts";
import type { Ring0BalanceSummary } from "../lib/ring0.ts";
import { type PrunePlan, prunePlan, type Ring0Summary, ring0Sandboxes, summarize } from "../lib/sandboxes.ts";
import { readEnvFile } from "./boat-workers.ts";

const USAGE = "usage: pnpm sandboxes [prune]";
const ROOT = join(import.meta.dirname, "..");

export function parseCommand(argv: readonly string[]): { readonly prune: boolean } {
  const { positionals } = parseArgs({ args: [...argv], allowPositionals: true, strict: true });
  if (positionals.length > 1 || (positionals[0] !== undefined && positionals[0] !== "prune")) {
    throw new Error(USAGE);
  }
  return { prune: positionals[0] === "prune" };
}

export function report(held: Ring0Summary, plan: PrunePlan, balance?: Ring0BalanceSummary): string {
  const lines = [
    `sandboxes: ${held.session.total} for sessions (${held.session.running} running, ${held.session.hibernated} hibernated, ${held.session.stopped} stopped); ${held.templates.sandboxes} stopped template builders; ${held.otherSandboxes} other sandboxes on account (untouched)`,
    `templates: ${held.templates.snapshots} snapshots (${held.templates.deltaMib} MiB delta); ${held.otherSnapshots} other snapshots on account (untouched)`,
  ];
  if (balance) {
    const credits = balance.remaining_credits_usd ?? balance.credits_remaining_usd;
    const creditsText = typeof credits === "number" ? `$${credits.toFixed(2)} remaining, ` : "";
    lines.push(
      `ring0 balance: ${creditsText}$${balance.current_burn_rate_usd_per_hr.toFixed(4)}/hr active burn rate`,
    );
  }
  lines.push(
    `prune: deletes ${plan.removeSandboxes.length} session sandboxes (stopped or hibernated over ${sandboxSnapshotDays} days), ${plan.removeSnapshots.length} older template snapshots, and ${plan.removeTemplates.length} old template builders; keeps ${plan.keepSandboxes.length} session sandboxes and ${plan.keepSnapshots.length} newest templates`,
    "",
  );
  return lines.join("\n");
}

function loadRing0Key(env: NodeJS.ProcessEnv = process.env): string {
  if (env.RING0_API_KEY?.trim()) return env.RING0_API_KEY.trim();
  for (const name of [".env.local", ".env"]) {
    const file = join(ROOT, name);
    if (!existsSync(file)) continue;
    const key = readEnvFile(file).RING0_API_KEY?.trim();
    if (key) return key;
  }
  throw new Error("RING0_API_KEY is not set in the environment, .env.local, or .env");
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
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, lane));
  return failed;
}

async function main(): Promise<void> {
  const command = parseCommand(process.argv.slice(2));
  const api = ring0Sandboxes(loadRing0Key(), process.env.RING0_API_URL);
  const [sandboxes, snapshots, balance] = await Promise.all([
    api.listSandboxes(),
    api.listSnapshots(),
    api.getBalance?.().catch(() => undefined),
  ]);
  const plan = prunePlan(sandboxes, snapshots, Date.now());
  process.stdout.write(report(summarize(sandboxes, snapshots), plan, balance));
  if (!command.prune) return;

  const sbxFailed = await eachLimited(plan.removeSandboxes, 4, (s) => api.destroySandbox(s.id));
  const snapFailed = await eachLimited(plan.removeSnapshots, 4, (s) => api.deleteSnapshot(s.snapshot_id));
  const tplFailed = await eachLimited(plan.removeTemplates, 4, (s) => api.destroySandbox(s.id));
  process.stdout.write(
    `deleted ${plan.removeSandboxes.length - sbxFailed.length} session sandboxes, ${plan.removeSnapshots.length - snapFailed.length} template snapshots, and ${plan.removeTemplates.length - tplFailed.length} template builders.\n`,
  );
  for (const { item, error } of [...sbxFailed, ...tplFailed]) {
    process.stderr.write(`failed sandbox ${item.name ?? item.id}: ${error}\n`);
  }
  for (const { item, error } of snapFailed) {
    process.stderr.write(`failed snapshot ${item.snapshot_id}: ${error}\n`);
  }
  if (sbxFailed.length || snapFailed.length || tplFailed.length) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
