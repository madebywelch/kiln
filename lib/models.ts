/**
 * Built-in and deployment-configured model specs for jobs and swarms: which harness and API wire
 * protocol each model speaks on the deployment's inference endpoint, its model family (so blind
 * cross-model verification picks an independent model), and USD-per-million-token estimates for
 * budget accounting.
 */

import type { Effort, Harness, JobKind, Selection } from "./config.ts";

/** Wire API a model uses on the deployment's inference endpoint (INFERENCE_BASE_URL). */
export const MODEL_APIS = ["anthropic-messages", "openai-responses", "openai-completions"] as const;
export type ModelApi = (typeof MODEL_APIS)[number];

/** Broad model lineage, used to pick an independent cross-model verifier. */
export const MODEL_FAMILIES = ["anthropic", "openai", "deepseek", "google", "other"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

/** Estimated USD cost per 1,000,000 tokens. */
export interface ModelCost {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface ModelSpec {
  /** Canonical model ID sent to the coding CLI and inference endpoint. */
  readonly id: string;
  /** Exact wire model ID sent to the inference endpoint when `id` is a CLI alias (such as `sonnet`). */
  readonly apiModel?: string | undefined;
  /** Short human-friendly label for Slack UI menus and cards. */
  readonly label: string;
  readonly harness: Harness;
  readonly api: ModelApi;
  readonly family: ModelFamily;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly reasoning: boolean;
  readonly cost: ModelCost;
  /** Alternative names (such as versioned IDs or short nicknames) that resolve to this spec. */
  readonly aliases?: readonly string[];
  /** Good default for high-fan-out swarm workers (cheap and fast). */
  readonly swarmWorker?: boolean;
  /** Good candidate for blind cross-model verification. */
  readonly swarmVerifier?: boolean;
}

/** Built-in models kiln knows how to run on the deployment's inference endpoint. */
export const BUILTIN_MODELS: readonly ModelSpec[] = [
  {
    id: "deepseek/deepseek-v4.1-flash-1214",
    label: "DeepSeek V4.1 Flash (cheap, fast)",
    harness: "pi",
    api: "openai-completions",
    family: "deepseek",
    contextWindow: 163_840,
    maxTokens: 32_768,
    reasoning: true,
    cost: { input: 0.25, output: 0.85, cacheRead: 0.05, cacheWrite: 0.25 },
    aliases: ["deepseek-v4.1-flash-1214", "deepseek-v4.1-flash", "deepseek-flash"],
    swarmWorker: true,
  },
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol (Pi)",
    harness: "pi",
    api: "openai-responses",
    family: "openai",
    contextWindow: 400_000,
    maxTokens: 65_536,
    reasoning: true,
    cost: { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.0 },
    swarmWorker: true,
    swarmVerifier: true,
  },
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3 Astra (Pi)",
    harness: "pi",
    api: "openai-responses",
    family: "openai",
    contextWindow: 400_000,
    maxTokens: 65_536,
    reasoning: true,
    cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.0 },
    swarmVerifier: true,
  },
  {
    id: "sonnet",
    apiModel: "claude-sonnet-5-5",
    label: "Claude Sonnet",
    harness: "claude",
    api: "anthropic-messages",
    family: "anthropic",
    contextWindow: 200_000,
    maxTokens: 64_000,
    reasoning: true,
    cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
    aliases: ["claude-sonnet-5-5"],
    swarmWorker: true,
    swarmVerifier: true,
  },
  {
    id: "haiku",
    apiModel: "claude-haiku-5-5",
    label: "Claude Haiku (fast)",
    harness: "claude",
    api: "anthropic-messages",
    family: "anthropic",
    contextWindow: 200_000,
    maxTokens: 64_000,
    reasoning: true,
    cost: { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
    aliases: ["claude-haiku-5-5"],
    swarmWorker: true,
  },
  {
    id: "opus",
    apiModel: "claude-opus-5-5",
    label: "Claude Opus (heavy)",
    harness: "claude",
    api: "anthropic-messages",
    family: "anthropic",
    contextWindow: 200_000,
    maxTokens: 64_000,
    reasoning: true,
    cost: { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
    aliases: ["claude-opus-5-5"],
    swarmVerifier: true,
  },
  {
    id: "claude-fable-5-2",
    label: "Claude Fable 5.2",
    harness: "claude",
    api: "anthropic-messages",
    family: "anthropic",
    contextWindow: 200_000,
    maxTokens: 64_000,
    reasoning: true,
    cost: { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
    aliases: ["fable"],
    swarmVerifier: true,
  },
];

/** Default conservative pricing when a model has no catalog entry (per 1M tokens). */
export const FALLBACK_MODEL_COST: ModelCost = {
  input: 3.0,
  output: 15.0,
  cacheRead: 0.3,
  cacheWrite: 3.75,
};

/** Optional custom model definition in kiln.config.yaml (`models` map). */
export interface CustomModelConfig {
  readonly label?: string | undefined;
  readonly harness: Harness;
  readonly api: ModelApi;
  readonly family?: ModelFamily | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly reasoning?: boolean | undefined;
  readonly cost?: Partial<ModelCost> | undefined;
  readonly aliases?: readonly string[] | undefined;
  readonly swarmWorker?: boolean | undefined;
  readonly swarmVerifier?: boolean | undefined;
}

/** Merges built-in models with deployment-configured overrides or additions. */
export function mergeModels(custom?: Readonly<Record<string, CustomModelConfig>>): ModelSpec[] {
  const byId = new Map<string, ModelSpec>();
  for (const spec of BUILTIN_MODELS) byId.set(spec.id.toLowerCase(), spec);
  if (!custom) return [...byId.values()];
  for (const [id, entry] of Object.entries(custom)) {
    const existing = byId.get(id.toLowerCase());
    const baseCost = existing?.cost ?? FALLBACK_MODEL_COST;
    byId.set(id.toLowerCase(), {
      id,
      label: entry.label ?? existing?.label ?? id,
      harness: entry.harness,
      api: entry.api,
      family: entry.family ?? existing?.family ?? modelFamilyOf(id),
      contextWindow: entry.contextWindow ?? existing?.contextWindow ?? 128_000,
      maxTokens: entry.maxTokens ?? existing?.maxTokens ?? 16_384,
      reasoning: entry.reasoning ?? existing?.reasoning ?? true,
      cost: {
        input: entry.cost?.input ?? baseCost.input,
        output: entry.cost?.output ?? baseCost.output,
        cacheRead: entry.cost?.cacheRead ?? baseCost.cacheRead,
        cacheWrite: entry.cost?.cacheWrite ?? baseCost.cacheWrite,
      },
      ...(entry.aliases
        ? { aliases: entry.aliases }
        : existing?.aliases
          ? { aliases: existing.aliases }
          : {}),
      ...(entry.swarmWorker !== undefined
        ? { swarmWorker: entry.swarmWorker }
        : existing?.swarmWorker !== undefined
          ? { swarmWorker: existing.swarmWorker }
          : {}),
      ...(entry.swarmVerifier !== undefined
        ? { swarmVerifier: entry.swarmVerifier }
        : existing?.swarmVerifier !== undefined
          ? { swarmVerifier: existing.swarmVerifier }
          : {}),
    });
  }
  return [...byId.values()];
}

/** Finds a model spec by canonical ID or alias (case-insensitive). */
export function resolveModelSpec(
  model: string | undefined,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): ModelSpec | undefined {
  if (!model) return undefined;
  const needle = model.trim().toLowerCase();
  if (!needle) return undefined;
  for (const spec of mergeModels(custom)) {
    if (spec.id.toLowerCase() === needle) return spec;
    if (spec.aliases?.some((alias) => alias.toLowerCase() === needle)) return spec;
  }
  return undefined;
}

/** Infers a model's lineage family from its catalog spec or name. */
export function modelFamilyOf(
  model: string | undefined,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): ModelFamily {
  const known = resolveModelSpec(model, custom);
  if (known) return known.family;
  const name = (model ?? "").toLowerCase();
  if (/(claude|opus|sonnet|haiku|fable|mythos|anthropic)/.test(name)) return "anthropic";
  if (/(deepseek)/.test(name)) return "deepseek";
  if (/(gemini|google)/.test(name)) return "google";
  if (/(gpt|codex|openai|^o\d)/.test(name)) return "openai";
  return "other";
}

/**
 * Whether a Pi job should speak OpenAI Chat Completions (`/v1/chat/completions`, Pi's `openai-completions`)
 * through a custom `endpoint` provider rather than Pi's built-in OpenAI Responses provider.
 */
export function isCompletionsModel(
  model: string | undefined,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): boolean {
  if (!model) return false;
  const known = resolveModelSpec(model, custom);
  if (known) return known.api === "openai-completions";
  return model.includes("/") || /deepseek/i.test(model);
}

/** Resolves the model spec Pi needs to register a custom OpenAI-compatible model in `models.json`. */
export function piEndpointModelSpec(
  model: string,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): ModelSpec {
  const known = resolveModelSpec(model, custom);
  if (known) return known;
  return {
    id: model,
    label: model,
    harness: "pi",
    api: "openai-completions",
    family: modelFamilyOf(model),
    contextWindow: 128_000,
    maxTokens: 16_384,
    reasoning: true,
    cost: FALLBACK_MODEL_COST,
  };
}

/** Default cheap, competent worker selection for a swarm. */
export function defaultSwarmWorker(
  kind: JobKind,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): Selection {
  const catalog = mergeModels(custom);
  const deepseek = catalog.find((item) => item.id === "deepseek/deepseek-v4.1-flash-1214");
  const pick = deepseek ?? catalog.find((item) => item.swarmWorker) ?? catalog[0];
  const effort: Effort = kind === "investigate" ? "medium" : "high";
  return {
    harness: pick?.harness ?? "pi",
    model: pick?.id ?? "deepseek/deepseek-v4.1-flash-1214",
    effort,
  };
}

/**
 * Picks a verifier selection from a different model family than the worker, so blind verification does not
 * share the worker's correlated failure modes.
 */
export function defaultSwarmVerifier(
  worker: Pick<Selection, "harness" | "model">,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): Selection {
  const workerFamily = modelFamilyOf(worker.model, custom);
  if (workerFamily === "anthropic") {
    return { harness: "pi", model: "gpt-6.2-sol", effort: "high" };
  }
  return { harness: "claude", model: "sonnet", effort: "high" };
}

/** Estimates USD cost from token counts using the model's catalog rates (or conservative fallback). */
export function estimateUsageUsd(
  tokens: {
    readonly inputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly outputTokens: number;
  },
  model: string | undefined,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): number {
  const cost = resolveModelSpec(model, custom)?.cost ?? FALLBACK_MODEL_COST;
  const usd =
    (tokens.inputTokens * cost.input +
      tokens.cacheReadTokens * cost.cacheRead +
      tokens.cacheWriteTokens * cost.cacheWrite +
      tokens.outputTokens * cost.output) /
    1_000_000;
  return Math.round(usd * 10_000) / 10_000;
}

/** Model choices shown in Slack's Customize modal, keeping the current model selected even if custom. */
export function modelMenuOptions(
  role: "worker" | "verifier",
  currentModel: string | undefined,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): { readonly id: string; readonly label: string; readonly harness: Harness }[] {
  const catalog = mergeModels(custom);
  const preferred = catalog.filter((item) => (role === "worker" ? item.swarmWorker : item.swarmVerifier));
  const list = [...preferred];
  if (currentModel && !list.some((item) => item.id === currentModel)) {
    const known = resolveModelSpec(currentModel, custom);
    list.unshift(
      known ?? {
        id: currentModel,
        label: currentModel,
        harness: isCompletionsModel(currentModel, custom) ? "pi" : "claude",
        api: isCompletionsModel(currentModel, custom) ? "openai-completions" : "anthropic-messages",
        family: modelFamilyOf(currentModel, custom),
        contextWindow: 128_000,
        maxTokens: 16_384,
        reasoning: true,
        cost: FALLBACK_MODEL_COST,
      },
    );
  }
  return list.map(({ id, label, harness }) => ({ id, label, harness }));
}
