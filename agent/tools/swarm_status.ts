import { defineTool } from "eve/tools";
import { z } from "zod";
import { jobRef } from "../../lib/jobs.ts";
import {
  listSwarmJobs,
  listSwarms,
  readSwarm,
  readSwarmLedger,
  resolveSwarmId,
  swarmFolder,
} from "../../lib/swarms.ts";
import { team } from "../lib/board.ts";
import { drive } from "../lib/drive.ts";

export default defineTool({
  description:
    "Check the status of one Kiln Swarm (phase, progress, spend, blind verification verdicts, Ring0 hold, and units) or list active/recent swarms.",
  inputSchema: z.object({
    swarm: z.string().optional().describe("Swarm reference, e.g. #a1b2c3d4. Leave out to list swarms."),
    state: z.enum(["open", "all"]).default("open").describe("When listing: open swarms or all."),
    limit: z.number().int().min(1).max(50).default(15),
  }),
  label: { start: ({ swarm }) => (swarm ? `Check swarm ${swarm}` : "List swarms") },
  async execute(input) {
    if (!input.swarm) {
      const swarms = await listSwarms(team, { state: input.state, limit: input.limit });
      return {
        swarms: swarms.map((s) => ({
          swarm: `#${s.ref}`,
          title: s.title,
          repo: s.repo,
          phase: s.phase,
          progress: `${s.counts.completed + s.counts.failed}/${s.dispatchedUnits || s.totalUnits}`,
          spend: `$${s.spentUsd.toFixed(2)} / $${s.caps.usd.toFixed(2)}`,
          ...(s.hold ? { hold: `${s.hold.kind}: ${s.hold.message}` } : {}),
          ...(s.parkedReason ? { parkedReason: s.parkedReason } : {}),
        })),
      };
    }

    const id = await resolveSwarmId(team, input.swarm);
    const d = await drive();
    const swarmDrive = {
      read: (path: string) => d.read(path),
      write: async () => {},
    };
    const [swarm, ledger, children] = await Promise.all([
      readSwarm(team, id),
      readSwarmLedger(swarmDrive, id),
      listSwarmJobs(team, id),
    ]);
    return {
      swarm: `#${swarm.ref}`,
      title: swarm.title,
      repo: swarm.repo,
      phase: swarm.phase,
      wave: swarm.wave,
      worker: `${swarm.worker.harness} ${swarm.worker.model ?? "default"}/${swarm.worker.effort}`,
      ...(swarm.verifier
        ? {
            verifier: `${swarm.verifier.harness} ${swarm.verifier.model ?? "default"}/${swarm.verifier.effort}`,
          }
        : {}),
      verify: swarm.verify,
      machine: swarm.machine,
      spendUsd: swarm.spentUsd,
      caps: swarm.caps,
      counts: swarm.counts,
      ...(swarm.hold ? { hold: swarm.hold } : {}),
      ...(swarm.parkedReason ? { parkedReason: swarm.parkedReason } : {}),
      driveFolder: swarmFolder(swarm.id),
      jobs: children.slice(0, 30).map((child) => ({
        job: `#${jobRef(child.id)}`,
        state: child.task?.state ?? "unknown",
        result: child.task?.result ?? null,
        reason: child.task?.reason ?? null,
      })),
      ledgerEntries: Object.values(ledger.entries)
        .slice(-20)
        .map((e) => ({
          unit: e.unit,
          role: e.role,
          job: `#${e.ref}`,
          state: e.state,
          usd: e.estimatedUsd,
          prs: e.prs,
          ...(e.verdict ? { verdict: e.verdict } : {}),
        })),
    };
  },
});
