import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { MACHINE_SIZES } from "../../lib/config.ts";
import { configuredProjects } from "../../lib/deployment.ts";
import { drivePath, writeFile } from "../../lib/drive.ts";
import { KINDS, MAX_TITLE_CHARS } from "../../lib/jobs.ts";
import {
  dispatchSwarmWave,
  MAX_SWARM_UNITS,
  readSwarm,
  resolveSwarmId,
  type SwarmUnitSpec,
} from "../../lib/swarms.ts";
import { team } from "../lib/board.ts";
import { drive } from "../lib/drive.ts";
import { launchNow } from "../lib/machines.ts";
import { refreshSwarmCard } from "../lib/swarm-cards.ts";

const WaveUnitSchema = z.object({
  key: z.string().min(1).max(48),
  title: z.string().min(1).max(MAX_TITLE_CHARS),
  kind: z.enum(KINDS).optional(),
  brief: z.string().min(1),
  machine: z
    .enum(MACHINE_SIZES)
    .optional()
    .describe(
      "Optional per-unit machine override. Omit by default (`small`, 2 vCPU / 4 GiB); only use `medium` (4 vCPU / 8 GiB) if earlier runs hit OOM or performance issues on `small`.",
    ),
  depends_on: z.array(z.string()).optional(),
  model: z.string().optional(),
});

export default defineDynamic(() => {
  const repos = configuredProjects();
  if (!repos) return null;

  return defineTool({
    description: [
      "Dispatch an additional wave of units onto an ALREADY-APPROVED `running` swarm.",
      "Strictly bounded by the swarm's human-approved caps (maxUnits, budget USD) and model allowlist.",
      "Cannot start a `proposed` swarm or expand a `review` pilot — a human must click Approve/Expand in Slack.",
      "Pass units inline or via `manifest_path` (a JSON file in the drive or sandbox containing `{ units: [...] }`).",
    ].join("\n"),
    inputSchema: z.object({
      swarm: z.string().min(1).describe("Swarm reference, e.g. #a1b2c3d4."),
      units: z.array(WaveUnitSchema).min(1).max(MAX_SWARM_UNITS).optional(),
      manifest_path: z
        .string()
        .optional()
        .describe(
          "Drive path (e.g. swarms/a1b2c3d4/wave2.json) or sandbox path holding JSON `{ units: [...] }`.",
        ),
      shared_notes: z.string().optional().describe("Optional updated shared notes for this wave."),
    }),
    label: { start: ({ swarm }) => `Dispatch wave on swarm ${swarm}` },
    async execute(input, ctx) {
      const id = await resolveSwarmId(team, input.swarm);
      const current = await readSwarm(team, id);
      let rawUnits = input.units;
      if (!rawUnits && input.manifest_path) {
        const d = await drive();
        let text: string | undefined;
        if (input.manifest_path.startsWith("/")) {
          const bytes = await (await ctx.getSandbox()).readBinaryFile({ path: input.manifest_path });
          text = bytes ? new TextDecoder().decode(bytes) : undefined;
        } else {
          const found = await d.read(drivePath(input.manifest_path));
          text = found ? new TextDecoder().decode(found.bytes) : undefined;
        }
        if (!text) throw new Error(`manifest not found at "${input.manifest_path}"`);
        const parsed = JSON.parse(text) as { units?: unknown };
        rawUnits = z
          .array(WaveUnitSchema)
          .min(1)
          .max(MAX_SWARM_UNITS)
          .parse(parsed.units ?? parsed);
      }
      if (!rawUnits?.length) throw new Error("pass either `units` or `manifest_path`");

      const units: SwarmUnitSpec[] = rawUnits.map((unit) => ({
        key: unit.key,
        title: unit.title,
        kind: unit.kind ?? current.kind,
        brief: unit.brief,
        ...(unit.machine ? { machine: unit.machine } : {}),
        ...(unit.depends_on?.length ? { dependsOn: unit.depends_on } : {}),
        ...(unit.model ? { model: unit.model } : {}),
      }));

      const d = await drive();
      const swarmDrive = {
        read: (path: string) => d.read(path),
        write: (path: string, content: Uint8Array) => writeFile(d, path, content),
      };
      const { swarm, dispatched } = await dispatchSwarmWave(team, swarmDrive, id, units, {
        ...(input.shared_notes ? { sharedNotes: input.shared_notes } : {}),
      });
      await refreshSwarmCard(id);
      await launchNow();
      return {
        swarm: `#${swarm.ref}`,
        wave: swarm.wave,
        dispatched: dispatched.length,
        totalDispatched: swarm.dispatchedUnits,
        maxUnits: swarm.caps.maxUnits,
        phase: swarm.phase,
      };
    },
  });
});
