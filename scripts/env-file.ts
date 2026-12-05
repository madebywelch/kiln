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

/** The ring0 API key: from the environment, else `.env.local`, else `.env`. */
export function loadRing0Key(env: NodeJS.ProcessEnv = process.env): string {
  if (env.RING0_API_KEY?.trim()) return env.RING0_API_KEY.trim();
  for (const name of [".env.local", ".env"]) {
    const key = readEnvFile(join(ROOT, name)).RING0_API_KEY?.trim();
    if (key) return key;
  }
  throw new Error("RING0_API_KEY is not set in the environment, .env.local, or .env");
}
