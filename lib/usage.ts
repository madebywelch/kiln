/**
 * Token usage and estimated USD spend parsed from Claude Code stream-json output and Pi session JSONL
 * files, carried from the worker back to the agent on the job's settle reply (never consuming a label on
 * the job root).
 */

import { type CustomModelConfig, estimateUsageUsd } from "./models.ts";

/** Label placed on the worker's settle reply carrying compact JSON usage stats (0 job-root labels). */
export const USAGE_REPLY_LABEL = "usage";

export interface UsageSummary {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly estimatedUsd: number;
}

export const EMPTY_USAGE: UsageSummary = {
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  estimatedUsd: 0,
};

const nonNeg = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * Extracts token usage and USD spend from `claude -p --output-format stream-json` output.
 * Prefers Claude's reported `total_cost_usd` when present; otherwise estimates from token counts.
 */
export function parseClaudeUsage(
  stdout: string,
  model: string | undefined,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): UsageSummary {
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reportedUsd = 0;
  let sawResultUsage = false;

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "result") {
      const cost = nonNeg(event.total_cost_usd);
      if (cost > 0) reportedUsd += cost;
      const usage = event.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === "object") {
        sawResultUsage = true;
        inputTokens += nonNeg(usage.input_tokens);
        cacheReadTokens += nonNeg(usage.cache_read_input_tokens);
        cacheWriteTokens += nonNeg(usage.cache_creation_input_tokens);
        outputTokens += nonNeg(usage.output_tokens);
      }
    }
  }

  if (!sawResultUsage) {
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (event.type !== "assistant") continue;
      const message = event.message as Record<string, unknown> | undefined;
      const usage = message?.usage as Record<string, unknown> | undefined;
      if (!usage || typeof usage !== "object") continue;
      inputTokens += nonNeg(usage.input_tokens);
      cacheReadTokens += nonNeg(usage.cache_read_input_tokens);
      cacheWriteTokens += nonNeg(usage.cache_creation_input_tokens);
      outputTokens += nonNeg(usage.output_tokens);
    }
  }

  const estimatedUsd =
    reportedUsd > 0
      ? Math.round(reportedUsd * 10_000) / 10_000
      : estimateUsageUsd({ inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }, model, custom);
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, estimatedUsd };
}

/**
 * Extracts token usage and estimated USD spend from a Pi session `.jsonl` file (where assistant message
 * entries carry `message.usage` with `{ input, output, cacheRead, cacheWrite, cost?: { total } }`).
 */
export function parsePiSessionUsage(
  jsonl: string,
  model: string | undefined,
  custom?: Readonly<Record<string, CustomModelConfig>>,
): UsageSummary {
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reportedUsd = 0;

  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    let usage: Record<string, unknown> | undefined;
    if (entry.type === "message") {
      const message = entry.message as Record<string, unknown> | undefined;
      if (message?.role === "assistant") {
        usage = message.usage as Record<string, unknown> | undefined;
      }
    } else if (entry.type === "usage") {
      usage = entry.usage as Record<string, unknown> | undefined;
    }
    if (!usage || typeof usage !== "object") continue;
    inputTokens += nonNeg(usage.input ?? usage.input_tokens ?? usage.prompt_tokens);
    cacheReadTokens += nonNeg(usage.cacheRead ?? usage.cache_read_input_tokens);
    cacheWriteTokens += nonNeg(usage.cacheWrite ?? usage.cache_creation_input_tokens);
    outputTokens += nonNeg(usage.output ?? usage.output_tokens ?? usage.completion_tokens);
    const cost = usage.cost as Record<string, unknown> | undefined;
    if (cost && typeof cost === "object") reportedUsd += nonNeg(cost.total);
  }

  const estimatedUsd =
    reportedUsd > 0
      ? Math.round(reportedUsd * 10_000) / 10_000
      : estimateUsageUsd({ inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }, model, custom);
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, estimatedUsd };
}

/** Sums two usage summaries. */
export function addUsage(a: UsageSummary, b: UsageSummary): UsageSummary {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    estimatedUsd: Math.round((a.estimatedUsd + b.estimatedUsd) * 10_000) / 10_000,
  };
}

/** Compact label encoding (`i/cr/cw/o/$`) guaranteed well under Board's 256-byte label limit. */
export function encodeUsageLabel(usage: UsageSummary): string {
  return `${Math.round(usage.inputTokens)}/${Math.round(usage.cacheReadTokens)}/${Math.round(usage.cacheWriteTokens)}/${Math.round(usage.outputTokens)}/${usage.estimatedUsd.toFixed(4)}`;
}

/** Decodes a reply's `usage` label back into a UsageSummary, or undefined if absent/malformed. */
export function decodeUsageLabel(value: string | undefined): UsageSummary | undefined {
  if (!value) return undefined;
  const match = /^(\d+)\/(\d+)\/(\d+)\/(\d+)\/(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!match) return undefined;
  return {
    inputTokens: Number(match[1]),
    cacheReadTokens: Number(match[2]),
    cacheWriteTokens: Number(match[3]),
    outputTokens: Number(match[4]),
    estimatedUsd: Math.round(Number(match[5]) * 10_000) / 10_000,
  };
}
