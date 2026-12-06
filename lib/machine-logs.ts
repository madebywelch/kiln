/**
 * What the agent and the operator can see of the job machines on ring0: each machine with its job, and a
 * running machine's worker log. Reading only: lib/machines.ts launches, hibernates, and deletes them.
 *
 * The worker's log (~/.kiln/worker.log: the start script's output and the worker's own events) is already
 * masked for the job's repo secrets by the worker. The coding CLI's log isn't masked until its run ends, so
 * it is never read.
 */

import {
  jobMachines,
  MACHINE_HOME,
  type Machine,
  type MachineApi,
  runOn,
  WORKER_LOG_PATH,
} from "./machines.ts";

export interface MachineView {
  readonly machine: string;
  /** The board ID of the job the machine was launched for. */
  readonly job: string;
  readonly harness: string;
  /** small or medium (lib/config.ts, machineSizes). */
  readonly size: string;
  /** ring0's state: `hibernated` holds a job's kept work, its memory and disk saved. */
  readonly state: string;
  /** Minutes since the machine was created. */
  readonly minutes: number;
}

export function viewMachine(machine: Machine, now: number): MachineView {
  return {
    machine: machine.id,
    job: machine.job,
    harness: machine.harness,
    size: machine.size,
    state: machine.state,
    minutes: Math.round((now - Date.parse(machine.createdAt)) / 60_000),
  };
}

export async function machineViews(
  ring0: Pick<MachineApi, "listSandboxes">,
  now: number = Date.now(),
): Promise<MachineView[]> {
  return (await jobMachines(ring0)).map((machine) => viewMachine(machine, now));
}

export const MAX_LOG_LINES = 400;

export type WorkerLog =
  | { readonly machine: string; readonly job: string; readonly log: string }
  | { readonly machine: string; readonly job: string; readonly asleep: string }
  | { readonly missing: string };

/**
 * The last `lines` of the worker log on the machine for a job (by board ID) or a machine (by ID). Only a
 * running machine answers: a hibernated one's log is in its saved memory and disk until its job resumes, and
 * reading it would mean waking a machine the job isn't ready for.
 */
export async function workerLog(
  ring0: Pick<MachineApi, "listSandboxes" | "exec">,
  id: string,
  lines = 100,
): Promise<WorkerLog> {
  const machine = (await jobMachines(ring0)).find((m) => m.id === id || m.job === id);
  if (!machine) return { missing: `no job machine for ${id}: it may have finished and been deleted` };
  if (machine.state !== "running") return { machine: machine.id, job: machine.job, asleep: machine.state };
  const count = Math.max(1, Math.min(MAX_LOG_LINES, Math.floor(lines)));
  const log = await runOn(
    ring0,
    machine.id,
    `tail -n ${count} ${MACHINE_HOME}/${WORKER_LOG_PATH} 2> /dev/null || true`,
  );
  return { machine: machine.id, job: machine.job, log };
}

/** Shorter values are too likely to occur by chance; hiding them would garble a log without protecting much. */
const MIN_SECRET_CHARS = 8;

/**
 * The text with each of these values replaced by `[NAME hidden]`. For the credentials the agent itself holds
 * (its ring0 key, its GitHub token, the workers' settings): none belongs in a worker's log, and a log the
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
    "RING0_API_KEY",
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
