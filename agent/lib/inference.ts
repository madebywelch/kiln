import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { type Inference, messagesRoot } from "../../lib/inference.ts";
import { searchSafeFetch } from "./search-history.ts";

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.info(JSON.stringify({ event, ...fields }));

export const DEFAULT_INFERENCE_MODEL = "gemini-4-neon-xhigh";

/**
 * A load-balanced endpoint may switch accounts between turns. Gemini and GPT requests go through
 * OpenAI Responses with their own history (Gemini sets forceReasoning so the SDK forwards reasoning
 * effort and requests encrypted reasoning items); Claude retries account-bound search results as
 * text (search-history.ts).
 */
export function inferenceModel(inference: Inference, model?: string, fetch?: typeof globalThis.fetch) {
  const id = model || DEFAULT_INFERENCE_MODEL;
  const settings = { baseURL: messagesRoot(inference.baseURL), apiKey: inference.apiKey };
  if (id.startsWith("gpt-") || id.startsWith("gemini-")) {
    return wrapLanguageModel({
      model: createOpenAI({ ...settings, fetch }).responses(id),
      middleware: defaultSettingsMiddleware({
        settings: {
          providerOptions: {
            openai: {
              store: false,
              ...(id.startsWith("gemini-") ? { forceReasoning: true } : {}),
            },
          },
        },
      }),
    });
  }
  const provider = createAnthropic({
    ...settings,
    fetch: searchSafeFetch(fetch ?? globalThis.fetch, log),
  });
  return provider(id);
}
