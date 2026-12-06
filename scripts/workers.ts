/**
 * Looks at the job machines on ring0.run. The agent launches and deletes them
 * (lib/machines.ts); these commands only read.
 *
 *   node scripts/workers.ts status       every job machine: its job, harness, size, state, and age
 *   node scripts/workers.ts logs <id>    a running machine's worker log, by job ID or machine ID
 *
 * Reads RING0_API_KEY from the environment, .env.local, or .env.
 */

import { machineViews, workerLog } from "../lib/machine-logs.ts";
import { createRing0Client, type Ring0Client } from "../lib/ring0.ts";
import { loadRing0Key } from "./env-file.ts";

async function status(ring0: Ring0Client): Promise<void> {
  const machines = await machineViews(ring0);
  if (machines.length === 0) process.stdout.write("no job machines: nothing is running\n");
  for (const m of machines) {
    process.stdout.write(
      `${m.machine}  ${m.harness.padEnd(8)} ${m.size.padEnd(7)} ${m.state.padEnd(10)} ${String(m.minutes).padStart(4)}m  job ${m.job}\n`,
    );
  }
}

async function logs(ring0: Ring0Client, id: string | undefined): Promise<void> {
  if (!id) throw new Error("usage: node scripts/workers.ts logs <job id | machine id>");
  const found = await workerLog(ring0, id);
  if ("missing" in found) throw new Error(found.missing);
  if ("asleep" in found)
    throw new Error(`${found.machine} is ${found.asleep}: only a running machine's log can be read`);
  process.stdout.write(`${found.log}\n`);
}

async function main(): Promise<void> {
  const ring0 = createRing0Client({ apiKey: loadRing0Key(), apiUrl: process.env.RING0_API_URL });
  const [command, argument] = process.argv.slice(2);
  if (command === "status") await status(ring0);
  else if (command === "logs") await logs(ring0, argument);
  else throw new Error("usage: node scripts/workers.ts status | logs <job id | machine id>");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
