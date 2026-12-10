// Anthropic Claude through the official SDK and the Messages API. Server only.

import Anthropic from "@anthropic-ai/sdk";
import { kindForStatus, maxOutputTokens, ProviderError, timeoutMs, usageOf, withDeadline, type ChatResult } from "./types";

const NAME = "anthropic";

/** Workspace ids look like "wrkspc_..."; anything else (such as a pasted key) is refused before a request is made. */
export const isWorkspaceId = (value: string) => /^wrkspc_[A-Za-z0-9_-]+$/.test(value);

function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof Anthropic.APIConnectionTimeoutError) return new ProviderError(NAME, "timeout");
  if (error instanceof Anthropic.APIConnectionError) return new ProviderError(NAME, "unavailable");
  if (error instanceof Anthropic.APIError && typeof error.status === "number") return new ProviderError(NAME, kindForStatus(error.status), error.status);
  return new ProviderError(NAME, "malformed");
}

export async function anthropicChat(system: string, user: string): Promise<ChatResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  const model = process.env.ANTHROPIC_MODEL?.trim();
  const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID?.trim();
  if (!apiKey || !model || (workspaceId && !isWorkspaceId(workspaceId))) throw new ProviderError(NAME, "configuration");

  try {
    const client = new Anthropic({
      // The SDK decides how the key travels (SDK 1.x: "Authorization: Bearer <key>"). Passing it here also stops the
      // SDK reading any other credential from the environment.
      apiKey,
      timeout: timeoutMs(),
      maxRetries: 0, // a retried request can be billed twice
      logLevel: "off", // ANTHROPIC_LOG=debug must never write prompts or the workspace id to the logs
      // Needed for keys that are not tied to one workspace. It identifies the workspace; it is not a credential.
      ...(workspaceId ? { defaultHeaders: { "anthropic-workspace-id": workspaceId } } : {}),
    });
    // No temperature or thinking settings: current models reject or manage them, and the model is configurable.
    const message = await withDeadline(NAME, (signal) =>
      client.messages.create({ model, max_tokens: maxOutputTokens(), system, messages: [{ role: "user", content: user }] }, { signal })
    );

    if (!Array.isArray(message?.content)) throw new ProviderError(NAME, "malformed");
    if (message.stop_reason === "refusal") throw new ProviderError(NAME, "refusal");
    // A cut-off answer must never be treated as a complete one.
    if (message.stop_reason === "max_tokens" || (message.stop_reason as string) === "model_context_window_exceeded") throw new ProviderError(NAME, "truncated");
    if (message.stop_reason !== "end_turn" && message.stop_reason !== "stop_sequence") throw new ProviderError(NAME, "malformed");

    const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("").trim();
    if (!text) throw new ProviderError(NAME, "empty");
    return { text, model: `${NAME}:${model}`, usage: usageOf(message.usage?.input_tokens, message.usage?.output_tokens) };
  } catch (error) {
    throw toProviderError(error);
  }
}
