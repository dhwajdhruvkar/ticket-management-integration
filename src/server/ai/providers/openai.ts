// OpenAI (not Azure) through the official SDK and the Responses API. Server only.

import OpenAI from "openai";
import { kindForStatus, MAX_OUTPUT_TOKENS, ProviderError, timeoutMs, type ChatResult } from "./types";

const NAME = "openai";

function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof OpenAI.APIConnectionTimeoutError) return new ProviderError(NAME, "timeout");
  if (error instanceof OpenAI.APIConnectionError) return new ProviderError(NAME, "unavailable");
  if (error instanceof OpenAI.APIError && typeof error.status === "number") return new ProviderError(NAME, kindForStatus(error.status), error.status);
  return new ProviderError(NAME, "malformed");
}

export async function openaiChat(system: string, user: string): Promise<ChatResult> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const model = process.env.OPENAI_MODEL?.trim();
  if (!apiKey || !model) throw new ProviderError(NAME, "configuration");

  try {
    // No SDK retries: a retried request can be billed twice.
    const client = new OpenAI({ apiKey, timeout: timeoutMs(), maxRetries: 0 });
    // store: false keeps ticket text out of OpenAI's stored responses.
    const response = await client.responses.create({ model, instructions: system, input: user, max_output_tokens: MAX_OUTPUT_TOKENS, store: false });

    if (!Array.isArray(response?.output)) throw new ProviderError(NAME, "malformed");
    if (response.status === "incomplete") {
      throw new ProviderError(NAME, response.incomplete_details?.reason === "content_filter" ? "refusal" : "truncated");
    }
    if (response.status === "failed") throw new ProviderError(NAME, "unavailable");

    let text = "";
    for (const item of response.output) {
      if (item.type !== "message") continue; // reasoning and other items are not part of the answer
      for (const part of item.content ?? []) {
        if (part.type === "refusal") throw new ProviderError(NAME, "refusal");
        if (part.type === "output_text") text += part.text;
      }
    }
    if (!text.trim()) throw new ProviderError(NAME, "empty");
    return { text: text.trim(), model: `${NAME}:${model}` };
  } catch (error) {
    throw toProviderError(error);
  }
}
