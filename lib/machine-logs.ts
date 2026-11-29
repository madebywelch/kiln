/**
 * What the agent and the operator can see of the job machines on boat: each machine with its job, and a
 * running machine's worker log. Reading only: lib/machines.ts launches, stops, and deletes them.
 *
 * The worker's log (~/.kiln/worker.log: setup output and the worker's own events) is already masked for the
 * job's repo secrets by the worker. The coding CLI's log isn't masked until its run ends, so it is never read.
 */

import { type Boat, type Machine, STOPPED } from "./boat.ts";
import { MACHINE_LABEL, WORKER_LOG_PATH } from "./machines.ts";

export interface MachineView {
  readonly machine: string;
  /** The board ID of the job the machine was launched for. */
  readonly job: string;
  readonly harness: string;
  /** boat's state, with `stopped` for a stopped machine (boat says `archived`): its disk is saved. */
  readonly state: string;
  /** The setup script's progress: pending, running, done, or failed. */
  readonly setup: string;
  readonly setupError?: string;
  readonly minutes: number;
}

export function viewMachine(machine: Machine, now: number): MachineView {
  return {
    machine: machine.id,
    job: machine.labels?.job ?? "",
    harness: machine.labels?.harness ?? "?",
    state: machine.state === STOPPED ? "stopped" : machine.state,
    setup: machine.setupStatus ?? "?",
    ...(machine.setupError ? { setupError: machine.setupError } : {}),
    minutes: Math.round((now - Date.parse(machine.createdAt)) / 60_000),
  };
}

export async function jobMachines(boat: Boat, now: number = Date.now()): Promise<MachineView[]> {
  return (await boat.machines(MACHINE_LABEL)).map((machine) => viewMachine(machine, now));
}

export const MAX_LOG_LINES = 400;

export type WorkerLog =
  | { readonly machine: string; readonly job: string; readonly log: string }
  | { readonly machine: string; readonly job: string; readonly stopped: true }
  | { readonly missing: string };

/**
 * The last `lines` of the worker log on the machine for a job (by board ID) or a machine (by ID). A stopped
 * machine's log is on its saved disk, which can't be read until the machine runs again.
 */
export async function workerLog(boat: Boat, id: string, lines = 100): Promise<WorkerLog> {
  const machine = (await boat.machines(MACHINE_LABEL)).find((m) => m.id === id || m.labels?.job === id);
  if (!machine) return { missing: `no job machine for ${id}: it may have finished and been deleted` };
  const job = machine.labels?.job ?? "";
  if (machine.state === STOPPED) return { machine: machine.id, job, stopped: true };
  const count = Math.max(1, Math.min(MAX_LOG_LINES, Math.floor(lines)));
  const log = await boat.run(machine.id, `tail -n ${count} ~/${WORKER_LOG_PATH} 2>/dev/null || true`);
  return { machine: machine.id, job, log };
}

/** Shorter values are too likely to occur by chance; hiding them would garble a log without protecting much. */
const MIN_SECRET_CHARS = 8;

/**
 * The text with each of these values replaced by `[NAME hidden]`. For the credentials the agent itself holds
 * (its boat key, its GitHub token, the workers' settings): none belongs in a worker's log, and a log the
 * model reads must not carry one if some error ever printed it.
 */
export function hideValues(text: string, values: Readonly<Record<string, string | undefined>>): string {
  const forms = Object.entries(values)
    .filter((entry): entry is [string, string] => (entry[1]?.length ?? 0) >= MIN_SECRET_CHARS)
    .sort((a, b) => b[1].length - a[1].length);
  let out = text;
  for (const [name, value] of forms) out = out.split(value).join(`[${name} hidden]`);
  return out;
}

/** The agent's own credentials, by name, from its environment: what hideValues hides in a worker log. */
export function agentCredentials(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const names = [
    "BOAT_API_KEY",
    "KILN_GH_TOKEN",
    "INFERENCE_API_KEY",
    "AI_GATEWAY_API_KEY",
    "SLACK_BOT_TOKEN",
    "SLACK_SIGNING_SECRET",
  ];
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value && (names.includes(name) || name.startsWith("WORKER_") || name.startsWith("MCP_")))
      out[name] = value;
  }
  return out;
}
