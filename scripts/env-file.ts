/** What the operator scripts read from dotenv files, without interpreting them beyond KEY=value lines. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");

export function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    const [, key, raw] = match;
    if (key && raw) out[key] = raw.replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

/**
 * Loads environment variables from `.env`, `.env.local`, and `.env.ring0` in the repo root,
 * with explicit values from `env` taking precedence.
 */
export function loadMergedEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};
  for (const name of [".env", ".env.local", ".env.ring0"]) {
    Object.assign(merged, readEnvFile(join(ROOT, name)));
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** The ring0 API key: from the environment, else `.env.ring0`, `.env.local`, or `.env`. */
export function loadRing0Key(env: NodeJS.ProcessEnv = process.env): string {
  if (env.RING0_API_KEY?.trim()) return env.RING0_API_KEY.trim();
  for (const name of [".env.ring0", ".env.local", ".env"]) {
    const key = readEnvFile(join(ROOT, name)).RING0_API_KEY?.trim();
    if (key) return key;
  }
  throw new Error("RING0_API_KEY is not set in the environment, .env.ring0, .env.local, or .env");
}
