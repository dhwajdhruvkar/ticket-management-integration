// What every chat provider shares: the result shape, the failure categories and
// the request limits. Errors carry a category and an HTTP status only. Provider
// response bodies are never kept, because they can echo ticket text back.

export type ProviderId = "azure-openai" | "gemini" | "groq" | "openai" | "anthropic";

export interface ChatResult {
  text: string;
  /** "<provider>:<model>", stored with each AI resolution. */
  model: string;
  /** The provider's own token count, when it reports one. */
  usage?: { inputTokens: number; outputTokens: number };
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

/** Ceiling for one reply (reasoning tokens count against it): AI_MAX_OUTPUT_TOKENS from 256 to 16000, default 4000. */
export function maxOutputTokens(): number {
  const raw = process.env.AI_MAX_OUTPUT_TOKENS?.trim() ?? "";
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  return value >= 256 && value <= 16_000 ? value : 4_000;
}

export const usageOf = (input: unknown, output: unknown): ChatResult["usage"] =>
  typeof input === "number" && typeof output === "number" ? { inputTokens: input, outputTokens: output } : undefined;

const DEFAULT_TIMEOUT_MS = 30_000;

/** LLM_TIMEOUT_MS from 1 to 120000; anything else uses 30 seconds. */
export function timeoutMs(): number {
  const raw = process.env.LLM_TIMEOUT_MS?.trim() ?? "";
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  return value >= 1 && value <= 120_000 ? value : DEFAULT_TIMEOUT_MS;
}

/**
 * One deadline for the whole exchange, response body included. The signal aborts
 * the request, and the race guarantees we stop waiting even if a library or
 * runtime ignores it once headers have arrived.
 */
export async function withDeadline<T>(provider: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ProviderError(provider, "timeout"));
      controller.abort();
    }, timeoutMs());
  });
  try {
    return await Promise.race([work(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}
