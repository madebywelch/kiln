import { posix } from "node:path";
import { transcribe } from "ai";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { type Inference, inferenceFrom, inferenceHost } from "../../lib/inference.ts";

/**
 * Transcribes Slack voice clips. Uses the deployment's inference endpoint (Gemini native
 * `generateContent` with inline audio data) when INFERENCE_BASE_URL and INFERENCE_API_KEY are set
 * so transcription requires no Vercel AI Gateway; falls back to AI Gateway otherwise.
 */
const DEFAULT_GATEWAY_MODEL = "openai/gpt-4o-mini-transcribe";
const DEFAULT_INFERENCE_MODEL = "gemini-3.1-flash-lite";
const ATTACHMENTS_DIR = "/workspace/.eve/attachments/";

const AUDIO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  mp3: "audio/mpeg",
  mpeg: "audio/mpeg",
  wav: "audio/wav",
  webm: "audio/webm",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
};

function audioMimeType(path: string): string {
  const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
  return AUDIO_MIME_BY_EXT[ext] ?? "audio/mp4";
}

interface GeminiResponse {
  readonly candidates?: ReadonlyArray<{
    readonly content?: {
      readonly parts?: ReadonlyArray<{ readonly text?: string; readonly thought?: boolean }>;
    };
  }>;
}

async function transcribeWithInference(
  inference: Inference,
  model: string,
  audio: Uint8Array,
  mimeType: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const url = `${inferenceHost(inference.baseURL)}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "x-goog-api-key": inference.apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            {
              text: "Transcribe this audio clip verbatim. Return only the spoken words with no commentary or timestamps.",
            },
            {
              inlineData: {
                mimeType,
                data: Buffer.from(audio).toString("base64"),
              },
            },
          ],
        },
      ],
    }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    const body = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(`inference HTTP ${response.status}${body ? `: ${body}` : ""}`);
  }
  const data = (await response.json()) as GeminiResponse;
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  return parts
    .filter((part) => !part.thought && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("")
    .trim();
}

export default defineTool({
  description:
    "Transcribe an audio attachment, such as a Slack voice clip, to text. Pass the path from its `Attached file` label.",
  inputSchema: z.object({
    path: z.string().describe(`The attachment's path, under ${ATTACHMENTS_DIR}`),
  }),
  outputSchema: z.object({ transcript: z.string() }),
  label: { start: () => "Listen to the voice note" },
  async execute({ path }, ctx) {
    const file = posix.normalize(path);
    if (!file.startsWith(ATTACHMENTS_DIR)) {
      throw new Error(`Only attachments under ${ATTACHMENTS_DIR} can be transcribed.`);
    }
    const sandbox = await ctx.getSandbox();
    const audio = await sandbox.readBinaryFile({ path: file, signal: ctx.abortSignal });
    if (!audio) throw new Error(`No attachment at ${file}. Ask them to send the voice note again.`);

    const inference = inferenceFrom(process.env);
    const useInference = Boolean(inference && typeof inference !== "string");
    const model =
      process.env.KILN_TRANSCRIPTION_MODEL?.trim() ||
      (useInference ? DEFAULT_INFERENCE_MODEL : DEFAULT_GATEWAY_MODEL);
    const started = Date.now();
    try {
      const transcript = useInference
        ? await transcribeWithInference(
            inference as Inference,
            model,
            audio,
            audioMimeType(file),
            ctx.abortSignal,
          )
        : (await transcribe({ model, audio, abortSignal: ctx.abortSignal })).text.trim();
      console.info(
        JSON.stringify({
          event: "audio.transcribed",
          model,
          bytes: audio.byteLength,
          ms: Date.now() - started,
          chars: transcript.length,
        }),
      );
      return { transcript };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({ event: "audio.transcribe_failed", model, bytes: audio.byteLength, error: reason }),
      );
      throw new Error(
        `Transcription failed (${reason}). Tell them you couldn't make out the voice note and ask them to type it.`,
      );
    }
  },
});
