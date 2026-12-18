import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import {
  defaultMachine,
  describeMachine,
  EFFORTS,
  enabledHarnesses,
  type Harness,
  MACHINE_SIZES,
  type Selection,
} from "../../lib/config.ts";
import { configuredProjects, deployment } from "../../lib/deployment.ts";
import { writeFile } from "../../lib/drive.ts";
import { askerOfSession, KINDS, MAX_TITLE_CHARS, resolveMachine, resolveSelection } from "../../lib/jobs.ts";
import { defaultSwarmVerifier, defaultSwarmWorker } from "../../lib/models.ts";
import { JOB_SECRETS, secretNames } from "../../lib/secrets.ts";
import {
  createSwarmProposal,
  DEFAULT_SWARM_UNIT_USD,
  MAX_SWARM_CONCURRENT,
  MAX_SWARM_GOAL_CHARS,
  MAX_SWARM_TITLE_CHARS,
  MAX_SWARM_UNITS,
  SWARM_VERIFY_MODES,
  type SwarmUnitSpec,
} from "../../lib/swarms.ts";
import { readWork, resolveWorkId, WorkError } from "../../lib/work.ts";
import { team } from "../lib/board.ts";
import { drive } from "../lib/drive.ts";
import { ring0Client } from "../lib/machines.ts";
import { reportsTo, reportThread, slackHere } from "../lib/slack.ts";
import { sendSwarmCard } from "../lib/swarm-cards.ts";

const UnitInputSchema = z.object({
  key: z
    .string()
    .min(1)
    .max(48)
    .describe("Short unique unit slug (letters, digits, ., _, -), e.g. auth-routes, billing-webhook."),
  title: z
    .string()
    .min(1)
    .max(MAX_TITLE_CHARS)
    .describe("Short imperative title for this unit (also its PR title if change)."),
  kind: z
    .enum(KINDS)
    .optional()
    .describe("Overrides the swarm's default kind (`change` or `investigate`) for this unit."),
  brief: z
    .string()
    .min(1)
    .describe(
      "Self-contained brief for this unit: exact scope, files/areas it owns, constraints, and acceptance checks.",
    ),
  machine: z
    .enum(MACHINE_SIZES)
    .optional()
    .describe(
      "Optional per-unit machine override. Omit by default (`small`, 2 vCPU / 4 GiB); only pass `medium` (4 vCPU / 8 GiB) if a unit hits OOM or build-performance limits on `small`.",
    ),
  depends_on: z
    .array(z.string())
    .optional()
    .describe("Keys of earlier units in this swarm that must complete before this unit starts."),
});

export default defineDynamic(() => {
  const repos = configuredProjects();
  if (!repos) return null;
  const repoKeys = Object.keys(repos) as [string, ...string[]];
  const dep = deployment();
  const customModels = typeof dep === "string" ? undefined : dep.models;
  const repoLines = Object.entries(repos).map(([key, repo]) => `- ${key}: ${repo.description}`);

  return defineTool({
    description: [
      "Propose a Kiln Swarm: a coordinated multi-worker fan-out with a rich interactive Slack Block Kit approval card.",
      "This NEVER launches machines automatically — it posts an interactive card with [Run pilot], [Approve all],",
      "[Customize], and [Decline] buttons so a human decides whether to run it and can adjust models or caps.",
      "",
      "When to proactively use `propose_swarm` (even if the user didn't explicitly say 'swarm'):",
      "- The user asks for an ambitious multi-part objective that splits cleanly into 3+ independent, disjoint units",
      "  (separate routes, packages, modules, services, audit surfaces, test suites, or hypotheses) with a clear",
      "  shared goal and verification bar.",
      "- Or the user explicitly asks to run a swarm / fan out in parallel.",
      "",
      "When NOT to use `propose_swarm` (use `start_job` instead):",
      "- Single bug fixes, single-PR features, tightly coupled edits touching the same files, or 1-2 quick jobs.",
      "",
      "Defaults:",
      "- Workers default to a cheap, fast model (`deepseek/deepseek-v4.1-flash-1214` on `pi`), unless you or the user pick another.",
      "- Verification defaults to `blind`: a separate model family (e.g. `sonnet` on `claude`) independently verifies completed units without seeing the worker's narrative and writes a structured verdict.",
      "- Proposals with 4+ units default to a 2-unit pilot before expanding, `small` (2 vCPU, 4 GiB) machines, and all approved units launching in parallel (no artificial 2-VM throttle).",
      "- After calling `propose_swarm`, the interactive card is already posted in Slack — reply concisely in 1-2 sentences explaining why a swarm fits and pointing to the card buttons instead of repeating the whole plan.",
      "",
      "Repos and projects:",
      ...repoLines,
    ].join("\n"),
    inputSchema: z.object({
      repo: z.enum(repoKeys),
      kind: z
        .enum(KINDS)
        .describe(
          "Default unit kind: `change` (draft PR per unit) or `investigate` (parallel findings/audits).",
        ),
      title: z.string().min(1).max(MAX_SWARM_TITLE_CHARS).describe("Short imperative title for the swarm."),
      goal: z
        .string()
        .min(1)
        .max(MAX_SWARM_GOAL_CHARS)
        .describe("Overall objective, acceptance criteria, and why parallelizing across units helps."),
      units: z
        .array(UnitInputSchema)
        .min(1)
        .max(MAX_SWARM_UNITS)
        .describe("Disjoint units of work. Keep scopes non-overlapping so parallel PRs don't conflict."),
      shared_notes: z
        .string()
        .optional()
        .describe("Shared rules, coding conventions, or verification commands included in every unit brief."),
      worker_model: z
        .string()
        .optional()
        .describe("Optional worker model override (default: `deepseek/deepseek-v4.1-flash-1214` on pi)."),
      worker_harness: z.enum(enabledHarnesses as [Harness, ...Harness[]]).optional(),
      worker_effort: z.enum(EFFORTS).optional(),
      verify: z
        .enum(SWARM_VERIFY_MODES)
        .default("blind")
        .describe("`blind` (independent cross-model verifier, recommended), `self`, or `off`."),
      verifier_model: z
        .string()
        .optional()
        .describe(
          "Optional verifier model override when verify=`blind` (default: opposite model family, e.g. sonnet).",
        ),
      machine: z
        .enum(MACHINE_SIZES)
        .optional()
        .describe(
          `Default worker machine size (${MACHINE_SIZES.map(describeMachine).join(" or ")}). ` +
            "Leave it out to default to `small` (2 vCPU, 4 GiB) unless the repo config specifies `medium`, " +
            "the user asks for a larger machine, or earlier runs hit OOM or performance issues on `small`.",
        ),
      secrets: z.enum(JOB_SECRETS).default("none"),
      pilot_count: z
        .number()
        .int()
        .min(1)
        .max(MAX_SWARM_UNITS)
        .optional()
        .describe("Units to run in the initial pilot before human review (default: 2 when 4+ units)."),
      budget_usd: z.number().min(0.5).max(500).optional().describe("Total USD budget cap across all units."),
      unit_usd: z
        .number()
        .min(0.25)
        .max(100)
        .optional()
        .describe(`Per-unit USD soft cap (default $${DEFAULT_SWARM_UNIT_USD}).`),
      max_concurrent: z
        .number()
        .int()
        .min(1)
        .max(MAX_SWARM_CONCURRENT)
        .optional()
        .describe(
          "Optional cap on parallel VMs. Leave unset so all approved units launch in parallel (Ring0 capacity and budget caps govern scaling); only set if the user asks to throttle parallelism.",
        ),
      work: z.string().optional().describe("Optional durable work item reference (e.g. #a1b2c3d4) to link."),
      channel_id: z.string().optional(),
      thread_ts: z.string().optional(),
    }),
    label: { start: ({ repo, title }) => `Propose swarm on ${repo}: ${title}` },
    async execute(input, ctx) {
      if (input.secrets !== "none") {
        const ring0 = ring0Client();
        if (typeof ring0 !== "string") {
          const names = await secretNames(ring0, input.repo, input.secrets);
          if (names.length === 0) {
            throw new Error(
              `${input.repo}'s ${input.secrets} secret group has no secrets saved in ring0; save what it needs with request_secret first or propose with secrets: "none"`,
            );
          }
        }
      }

      const worker: Selection =
        input.worker_model || input.worker_harness || input.worker_effort
          ? resolveSelection(
              input.repo,
              input.kind,
              {
                ...(input.worker_model ? { model: input.worker_model } : {}),
                ...(input.worker_harness ? { harness: input.worker_harness } : {}),
                ...(input.worker_effort ? { effort: input.worker_effort } : {}),
              },
              repos,
              enabledHarnesses,
              customModels,
            )
          : defaultSwarmWorker(input.kind, customModels);

      const verifier: Selection | undefined =
        input.verify === "blind"
          ? input.verifier_model
            ? resolveSelection(
                input.repo,
                "investigate",
                { model: input.verifier_model },
                repos,
                enabledHarnesses,
                customModels,
              )
            : defaultSwarmVerifier(worker, customModels)
          : undefined;

      let workId: string | undefined;
      if (input.work) {
        workId = await resolveWorkId(team, input.work);
        const { work } = await readWork(team, workId);
        if (work.state === "canceled") throw new WorkError(`work item #${work.ref} is canceled`);
      }

      const here = slackHere(ctx);
      const asker = askerOfSession(ctx.session.auth);
      const thread = await reportThread(
        { channelId: input.channel_id, threadTs: input.thread_ts },
        here,
        `Swarm proposal on ${input.repo}: ${input.title}.`,
      );

      const units: SwarmUnitSpec[] = input.units.map((unit) => ({
        key: unit.key,
        title: unit.title,
        kind: unit.kind ?? input.kind,
        brief: unit.brief,
        ...(unit.machine ? { machine: unit.machine } : {}),
        ...(unit.depends_on?.length ? { dependsOn: unit.depends_on } : {}),
      }));

      const d = await drive();
      const swarmDrive = {
        read: (path: string) => d.read(path),
        write: (path: string, content: Uint8Array) => writeFile(d, path, content),
      };
      const machine = resolveMachine(input.repo, input.machine, repos);

      const { swarm } = await createSwarmProposal(team, swarmDrive, {
        repo: input.repo,
        kind: input.kind,
        title: input.title,
        goal: input.goal,
        units,
        ...(input.shared_notes ? { sharedNotes: input.shared_notes } : {}),
        worker,
        ...(verifier ? { verifier } : {}),
        verify: input.verify,
        machine: machine ?? defaultMachine,
        secrets: input.secrets,
        ...(input.pilot_count !== undefined ? { pilotCount: input.pilot_count } : {}),
        caps: {
          ...(input.budget_usd !== undefined ? { usd: input.budget_usd } : {}),
          ...(input.unit_usd !== undefined ? { unitUsd: input.unit_usd } : {}),
          ...(input.max_concurrent !== undefined ? { maxConcurrent: input.max_concurrent } : {}),
        },
        origin: thread ? { ...thread, ...(asker ? { asker } : {}) } : undefined,
        ...(workId ? { work: workId } : {}),
        customModels,
      });

      let cardPosted = false;
      if (thread) {
        await sendSwarmCard(swarm, thread.channelId, thread.threadTs);
        cardPosted = true;
      }

      return {
        swarm: `#${swarm.ref}`,
        phase: swarm.phase,
        units: swarm.totalUnits,
        pilotCount: swarm.pilotCount,
        worker: `${swarm.worker.harness} ${swarm.worker.model ?? "default"}/${swarm.worker.effort}`,
        ...(swarm.verifier
          ? {
              verifier: `${swarm.verifier.harness} ${swarm.verifier.model ?? "default"}/${swarm.verifier.effort}`,
            }
          : {}),
        verify: swarm.verify,
        machine: swarm.machine,
        caps: swarm.caps,
        cardPosted,
        reportsTo: reportsTo(swarm.origin, here),
        note: "Interactive approval card posted in Slack. Wait for a human to click Run pilot, Approve all, Customize, or Decline.",
      };
    },
  });
});
