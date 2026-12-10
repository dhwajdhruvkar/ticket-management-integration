// What every chat provider shares: the result shape, the failure categories and
// the request limits. Errors carry a category and an HTTP status only. Provider
// response bodies are never kept, because they can echo ticket text back.

export type ProviderId = "azure-openai" | "gemini" | "groq" | "openai" | "anthropic";

export interface ChatResult {
  text: string;
  /** "<provider>:<model>", stored with each AI resolution. */
  model: string;
}

export type ProviderErrorKind =
  | "configuration"
  | "authentication"
  | "permission"
  | "rate_limit"
  | "timeout"
  | "bad_request"
  | "unavailable"
  | "malformed"
  | "empty"
  | "truncated"
  | "refusal";

export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    readonly kind: ProviderErrorKind,
    readonly status?: number
  ) {
    super(`${provider}: ${kind}${status ? ` (HTTP ${status})` : ""}`);
    this.name = "ProviderError";
  }
}

export function kindForStatus(status: number): ProviderErrorKind {
  if (status === 401) return "authentication";
  if (status === 403) return "permission";
  if (status === 404) return "configuration"; // unknown model, deployment or workspace
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "unavailable" : "bad_request";
}

/** Ceiling for one reply; billed only for what is used. Reasoning tokens count against it. */
export const MAX_OUTPUT_TOKENS = 16_000;

const DEFAULT_TIMEOUT_MS = 30_000;

/** LLM_TIMEOUT_MS from 1 to 120000; anything else uses 30 seconds. */
export function timeoutMs(): number {
  const raw = process.env.LLM_TIMEOUT_MS?.trim() ?? "";
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  return value >= 1 && value <= 120_000 ? value : DEFAULT_TIMEOUT_MS;
}
