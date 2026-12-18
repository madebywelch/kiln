import { describe, expect, it } from "vitest";
import type { RepoConfig } from "../lib/deployment.ts";
import { probeModel } from "../lib/inference.ts";
import { inferHarness, resolveSelection } from "../lib/jobs.ts";
import {
  defaultSwarmVerifier,
  defaultSwarmWorker,
  estimateUsageUsd,
  isCompletionsModel,
  mergeModels,
  modelFamilyOf,
  resolveModelSpec,
} from "../lib/models.ts";
import {
  addUsage,
  decodeUsageLabel,
  encodeUsageLabel,
  parseClaudeUsage,
  parsePiSessionUsage,
} from "../lib/usage.ts";
import { harnessInvocation, PI_ENDPOINT_PROVIDER, PI_PROVIDER, piModels } from "../worker/harness.ts";

const registry: Record<string, RepoConfig> = {
  web: { github: "acme/web", description: "the website" },
};

describe("model catalog and selection", () => {
  it("resolves DeepSeek V4.1 Flash to Pi with openai-completions and picks an opposite-family verifier", () => {
    const worker = defaultSwarmWorker("change");
    expect(worker).toEqual({
      harness: "pi",
      model: "deepseek/deepseek-v4.1-flash-1214",
      effort: "high",
    });
    expect(isCompletionsModel(worker.model)).toBe(true);
    expect(modelFamilyOf(worker.model)).toBe("deepseek");

    const verifier = defaultSwarmVerifier(worker);
    expect(verifier.harness).toBe("claude");
    expect(modelFamilyOf(verifier.model)).toBe("anthropic");
    expect(modelFamilyOf(verifier.model)).not.toBe(modelFamilyOf(worker.model));

    const anthropicVerifier = defaultSwarmVerifier({ harness: "claude", model: "sonnet" });
    expect(anthropicVerifier.harness).toBe("pi");
    expect(modelFamilyOf(anthropicVerifier.model)).toBe("openai");
  });

  it("routes built-in and custom endpoint models to Pi while keeping opencode off", () => {
    expect(inferHarness("deepseek/deepseek-v4.1-flash-1214")).toBe("pi");
    expect(inferHarness("deepseek-v4.1-flash-1214")).toBe("pi");
    expect(resolveSelection("web", "change", { model: "deepseek-flash" }, registry)).toEqual({
      harness: "pi",
      model: "deepseek/deepseek-v4.1-flash-1214",
      effort: "high",
    });
    expect(
      resolveSelection("web", "investigate", { harness: "pi", model: "qwen/qwen3-coder" }, registry),
    ).toEqual({
      harness: "pi",
      model: "qwen/qwen3-coder",
      effort: "medium",
    });
    expect(() => resolveSelection("web", "change", { model: "openai/gpt-6-luna-fast" }, registry)).toThrow(
      /opencode .* is off/,
    );

    const custom = {
      "qwen/qwen3-coder": {
        label: "Qwen3 Coder",
        harness: "pi" as const,
        api: "openai-completions" as const,
        cost: { input: 0.3, output: 1.2 },
      },
    };
    expect(mergeModels(custom).some((m) => m.id === "qwen/qwen3-coder")).toBe(true);
    expect(resolveModelSpec("qwen/qwen3-coder", custom)?.api).toBe("openai-completions");
    expect(inferHarness("qwen/qwen3-coder", custom)).toBe("pi");
  });

  it("configures Pi models.json with endpoint provider for chat completions and openai provider for responses", () => {
    const endpoint = { baseURL: "https://llm.example.com/v1", apiKey: "sk-test" };

    const deepseekJson = JSON.parse(piModels(endpoint, { model: "deepseek/deepseek-v4.1-flash-1214" })) as {
      providers: Record<string, { api?: string; authHeader?: boolean; models?: { id: string }[] }>;
    };
    expect(deepseekJson.providers[PI_PROVIDER]).toBeDefined();
    expect(deepseekJson.providers[PI_ENDPOINT_PROVIDER]?.api).toBe("openai-completions");
    expect(deepseekJson.providers[PI_ENDPOINT_PROVIDER]?.authHeader).toBe(true);
    expect(deepseekJson.providers[PI_ENDPOINT_PROVIDER]?.models?.[0]?.id).toBe(
      "deepseek/deepseek-v4.1-flash-1214",
    );

    const inv = harnessInvocation(
      { harness: "pi", model: "deepseek/deepseek-v4.1-flash-1214", effort: "high" },
      "do the task",
      "/tmp/job",
      "/tmp/pi",
      { servers: {}, path: "" },
      undefined,
      undefined,
      endpoint,
    );
    expect(inv.args).toContain(PI_ENDPOINT_PROVIDER);
    expect(inv.args).toContain("deepseek/deepseek-v4.1-flash-1214");

    const gptInv = harnessInvocation(
      { harness: "pi", model: "gpt-6.2-sol", effort: "high" },
      "do the task",
      "/tmp/job",
      "/tmp/pi",
      { servers: {}, path: "" },
      undefined,
      undefined,
      endpoint,
    );
    expect(gptInv.args).toContain(PI_PROVIDER);
    expect(gptInv.args).not.toContain(PI_ENDPOINT_PROVIDER);
  });
});

describe("probeModel", () => {
  const inference = { baseURL: "https://llm.example.com", apiKey: "sk-key" };

  it("probes chat/completions for openai-completions models and surfaces 404/503 clearly", async () => {
    const urls: string[] = [];
    const okFetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ id: "cmpl_1" }), { status: 200 });
    }) as typeof fetch;

    const ok = await probeModel(
      inference,
      { harness: "pi", model: "deepseek/deepseek-v4.1-flash-1214" },
      undefined,
      okFetch,
    );
    expect(ok).toEqual({ ok: true });
    expect(urls[0]).toBe("https://llm.example.com/v1/chat/completions");

    const badFetch = (async () =>
      new Response('{"error":{"message":"Not Found","code":404}}', { status: 404 })) as typeof fetch;
    const failed = await probeModel(
      inference,
      { harness: "pi", model: "deepseek/deepseek-v4.1-flash-1214" },
      undefined,
      badFetch,
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.status).toBe(404);
      expect(failed.why).toContain("404");
    }
  });

  it("probes /v1/messages for Claude (expanding CLI aliases like sonnet) and /v1/responses for GPT models", async () => {
    const calls: { url: string; model?: string }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as { model?: string }) : {};
      calls.push({ url: String(input), model: body.model });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    await probeModel(inference, { harness: "claude", model: "sonnet" }, undefined, fetchFn);
    await probeModel(inference, { harness: "pi", model: "gpt-6.2-sol" }, undefined, fetchFn);
    expect(calls).toEqual([
      { url: "https://llm.example.com/v1/messages", model: "claude-sonnet-5-5" },
      { url: "https://llm.example.com/v1/responses", model: "gpt-6.2-sol" },
    ]);
  });
});

describe("usage parsing and encoding", () => {
  it("parses Claude stream-json result usage and prefers reported total_cost_usd", () => {
    const stdout = [
      JSON.stringify({
        type: "result",
        result: "Done.",
        total_cost_usd: 0.1425,
        usage: {
          input_tokens: 10_000,
          cache_read_input_tokens: 50_000,
          cache_creation_input_tokens: 2_000,
          output_tokens: 3_000,
        },
      }),
    ].join("\n");
    const parsed = parseClaudeUsage(stdout, "sonnet");
    expect(parsed).toEqual({
      inputTokens: 10_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 2_000,
      outputTokens: 3_000,
      estimatedUsd: 0.1425,
    });
  });

  it("parses Pi session JSONL assistant usage and estimates USD when cost is absent", () => {
    const jsonl = [
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 20_000, output: 4_000, cacheRead: 10_000, cacheWrite: 0 },
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 10_000, output: 1_000, cacheRead: 0, cacheWrite: 0 },
        },
      }),
    ].join("\n");
    const parsed = parsePiSessionUsage(jsonl, "deepseek/deepseek-v4.1-flash-1214");
    expect(parsed.inputTokens).toBe(30_000);
    expect(parsed.outputTokens).toBe(5_000);
    expect(parsed.cacheReadTokens).toBe(10_000);
    expect(parsed.estimatedUsd).toBe(
      estimateUsageUsd(
        { inputTokens: 30_000, cacheReadTokens: 10_000, cacheWriteTokens: 0, outputTokens: 5_000 },
        "deepseek/deepseek-v4.1-flash-1214",
      ),
    );
  });

  it("round-trips compact usage reply labels and sums usage", () => {
    const a = {
      inputTokens: 1_000,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 300,
      outputTokens: 500,
      estimatedUsd: 0.0123,
    };
    const b = {
      inputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 250,
      estimatedUsd: 0.005,
    };
    const encoded = encodeUsageLabel(a);
    expect(decodeUsageLabel(encoded)).toEqual(a);
    expect(decodeUsageLabel("bad")).toBeUndefined();
    expect(addUsage(a, b)).toEqual({
      inputTokens: 1_500,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 300,
      outputTokens: 750,
      estimatedUsd: 0.0173,
    });
  });
});
