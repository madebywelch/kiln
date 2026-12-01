/**
 * The agent's Vercel project settings a script needs: from the environment when every one is set,
 * otherwise from `vercel env pull` into a temporary file, leaving `.env.local` alone.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEnvFile } from "./boat-workers.ts";

/** Pulls the linked project's development environment, as `vercel env pull` writes it. */
export function vercelEnvPull(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "kiln-env-"));
  try {
    const file = join(dir, "pull.env");
    execFileSync("vercel", ["env", "pull", file, "--yes"], { stdio: ["ignore", "ignore", "pipe"] });
    return readEnvFile(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function projectEnv<Name extends string>(
  names: readonly Name[],
  env: NodeJS.ProcessEnv = process.env,
  pull: () => Record<string, string> = vercelEnvPull,
): Record<Name, string> {
  const pick = (from: Record<string, string | undefined>) =>
    names.every((name) => from[name])
      ? (Object.fromEntries(names.map((name) => [name, from[name]])) as Record<Name, string>)
      : undefined;
  const set = pick(env);
  if (set) return set;
  const pulled = pull();
  const found = pick(pulled);
  if (found) return found;
  const missing = names.filter((name) => !pulled[name]);
  throw new Error(`vercel env pull gave no ${missing.join(" or ")}: is this the agent's project?`);
}
