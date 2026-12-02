import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { type Inference, messagesRoot } from "../../lib/inference.ts";
import { searchSafeFetch } from "./search-history.ts";

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.info(JSON.stringify({ event, ...fields }));

export const DEFAULT_INFERENCE_MODEL = "gpt-6.2-astra";

/**
 * A load-balanced endpoint may switch accounts between turns. GPT requests carry their own
 * history; Claude retries account-bound search results as text (search-history.ts).
 */
export function inferenceModel(inference: Inference, model?: string, fetch?: typeof globalThis.fetch) {
  const id = model || DEFAULT_INFERENCE_MODEL;
  const settings = { baseURL: messagesRoot(inference.baseURL), apiKey: inference.apiKey };
  if (id.startsWith("gpt-")) {
    return wrapLanguageModel({
      model: createOpenAI({ ...settings, fetch }).responses(id),
      middleware: defaultSettingsMiddleware({ settings: { providerOptions: { openai: { store: false } } } }),
    });
  }
  const provider = createAnthropic({
    ...settings,
    fetch: searchSafeFetch(fetch ?? globalThis.fetch, log),
  });
  return provider(id);
}
