// OpenAI (not Azure) through the official SDK and the Responses API. Server only.

import OpenAI from "openai";
import { kindForStatus, maxOutputTokens, ProviderError, timeoutMs, usageOf, withDeadline, type ChatResult } from "./types";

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
    // logLevel "off": OPENAI_LOG=debug must never write prompts to the logs.
    const client = new OpenAI({ apiKey, timeout: timeoutMs(), maxRetries: 0, logLevel: "off" });
    // store: false keeps ticket text out of OpenAI's stored responses.
    const response = await withDeadline(NAME, (signal) =>
      client.responses.create({ model, instructions: system, input: user, max_output_tokens: maxOutputTokens(), store: false }, { signal })
    );

    if (!Array.isArray(response?.output)) throw new ProviderError(NAME, "malformed");
    if (response.status === "incomplete") {
      throw new ProviderError(NAME, response.incomplete_details?.reason === "content_filter" ? "refusal" : "truncated");
    }
    if (response.status === "failed" || response.status === "cancelled") throw new ProviderError(NAME, "unavailable");
    // Only a finished response is an answer: queued, in progress, missing or unknown statuses are not.
    if (response.status !== "completed" || response.incomplete_details) throw new ProviderError(NAME, "malformed");

    let text = "";
    for (const item of response.output) {
      if (item.type !== "message") continue; // reasoning and other items are not part of the answer
      if (item.status && item.status !== "completed") throw new ProviderError(NAME, "truncated");
      for (const part of item.content ?? []) {
        if (part.type === "refusal") throw new ProviderError(NAME, "refusal");
        if (part.type === "output_text") text += part.text;
      }
    }
    if (!text.trim()) throw new ProviderError(NAME, "empty");
    return { text: text.trim(), model: `${NAME}:${model}`, usage: usageOf(response.usage?.input_tokens, response.usage?.output_tokens) };
  } catch (error) {
    throw toProviderError(error);
  }
}
