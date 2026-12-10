// =============================================================================
// Server-side LLM generation.
//
// One provider answers each request, chosen deterministically (llmSelection):
// LLM_PROVIDER if set, otherwise the first configured of Azure OpenAI, Gemini,
// Groq, OpenAI, Anthropic. A failure is never retried on another provider: the
// answer falls back to the offline template, which only ever becomes a draft.
// Every external request passes the same steps here: redact, size check, the
// usage gate (gate.ts), one call, accounting. Keys never leave the server.
// =============================================================================

import { config } from "../config";
import { logger } from "../observability/logger";
import { acquireAiPermit, AiUnavailableError, type AiDenial } from "./gate";
import { excerpt, PROMPT_LIMITS, PromptTooLargeError, type AiOperation } from "./limits";
import { redact, redactSecrets } from "./redact";
import { anthropicChat, isWorkspaceId } from "./providers/anthropic";
import { openaiChat } from "./providers/openai";
import { kindForStatus, maxOutputTokens, ProviderError, usageOf, withDeadline, type ChatResult, type ProviderErrorKind, type ProviderId } from "./providers/types";
import type { SearchHit } from "./vectorSearch";

export const TEMPLATE_MODEL = "helpdesk-offline-template";

export interface GeneratedAnswer {
  answer: string;
  model: string;
  /** Set when a selected provider did not answer (it failed, or was not allowed to) and the offline template stands in. */
  providerFailure?: ProviderErrorKind | AiDenial | "too_large";
}

const SYSTEM_PROMPT = `You are the Netlink Support Assistant, an automated agent that resolves IT and HR support tickets.
Rules:
- Answer ONLY using the provided knowledge base context. Never invent steps or policies.
- Be concise, friendly, and write numbered steps the user can follow.
- Cite the knowledge base articles you used with [#] markers matching the context.
- If the context does not contain the answer, reply exactly: "ESCALATE: insufficient knowledge base coverage."`;

function buildUserPrompt(subject: string, body: string, hits: SearchHit[]): string {
  const query = `${subject}\n${body}`;
  // Public articles keep their support contacts; the requester's own text is fully redacted.
  const context = hits
    .map((h, i) => `[${i + 1}] (${h.article.category}) ${redactSecrets(h.article.title)}\n${redactSecrets(excerpt(h.article.content, query))}`)
    .join("\n\n");
  return `KNOWLEDGE BASE CONTEXT:\n${context}\n\nTICKET\nSubject: ${redact(subject)}\nBody: ${redact(body)}\n\nWrite the resolution now.`;
}

export async function generateAnswer(
  subject: string,
  body: string,
  hits: SearchHit[]
): Promise<GeneratedAnswer> {
  if (hits.length === 0) {
    return { answer: "ESCALATE: insufficient knowledge base coverage.", model: TEMPLATE_MODEL };
  }
  const system = SYSTEM_PROMPT;
  const user = buildUserPrompt(subject, body, hits);

  try {
    const result = await chat(system, user, "resolution", true);
    if (result) return { answer: result.text.trim(), model: result.model };
  } catch (err) {
    return { answer: templateAnswer(hits), model: TEMPLATE_MODEL, providerFailure: reportFailure(err) };
  }
  return { answer: templateAnswer(hits), model: TEMPLATE_MODEL };
}

/** Free-form completion for the AI service (classification, summaries, drafts). Null means "use the rules instead". */
export async function complete(system: string, user: string, operation: AiOperation = "completion"): Promise<string | null> {
  try {
    return (await chat(system, user, operation))?.text.trim() ?? null;
  } catch (err) {
    reportFailure(err);
    return null;
  }
}

/**
 * For actions a person explicitly asked for (translate, summarize, root cause):
 * like `complete`, but a refusal by the gate or an oversized input is thrown so
 * the caller can say why. Null still means no provider is configured or it failed.
 */
export async function completeOrExplain(system: string, user: string, operation: AiOperation): Promise<string | null> {
  try {
    return (await chat(system, user, operation))?.text.trim() ?? null;
  } catch (err) {
    if (err instanceof AiUnavailableError || err instanceof PromptTooLargeError) throw err;
    reportFailure(err);
    return null;
  }
}

/** Logs which provider failed and why, never the prompt, the response body, a key or a workspace id. */
function reportFailure(error: unknown): NonNullable<GeneratedAnswer["providerFailure"]> {
  if (error instanceof AiUnavailableError) return error.code;
  if (error instanceof PromptTooLargeError) return "too_large";
  const failure = error instanceof ProviderError ? error : new ProviderError("llm", "unavailable");
  logger.error("LLM provider failed", { provider: failure.provider, kind: failure.kind, status: failure.status });
  return failure.kind;
}

// ---------------------------------------------------------------------------
// Provider selection
// ---------------------------------------------------------------------------

/** Automatic order. New providers are last, so adding their keys never moves an existing deployment off its provider. */
const PROVIDERS: ProviderId[] = ["azure-openai", "gemini", "groq", "openai", "anthropic"];

const REQUIRED: Record<ProviderId, string[]> = {
  "azure-openai": ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY"],
  gemini: ["GEMINI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  openai: ["OPENAI_API_KEY", "OPENAI_MODEL"],
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"],
};

const missing = (provider: ProviderId) =>
  provider === "azure-openai" && config.features.azureOpenAI ? [] : REQUIRED[provider].filter((name) => !process.env[name]?.trim());

export interface LlmSelection {
  provider: ProviderId | null;
  /** Why the chosen configuration cannot be used (variable names only, never values). */
  problem?: string;
}

export function llmSelection(): LlmSelection {
  const forced = process.env.LLM_PROVIDER?.trim().toLowerCase();
  const provider = forced ? PROVIDERS.find((p) => p === forced) : PROVIDERS.find((p) => missing(p).length === 0);
  if (!provider) {
    if (forced) return { provider: null, problem: `LLM_PROVIDER must be one of: ${PROVIDERS.join(", ")}.` };
    // A key with its model (or endpoint) missing is a mistake to report, not a quiet switch to offline mode.
    const partial = PROVIDERS.find((p) => missing(p).length > 0 && missing(p).length < REQUIRED[p].length && !(p === "azure-openai" && config.features.azureOpenAI));
    return partial ? { provider: partial, problem: `${partial} needs ${missing(partial).join(" and ")}.` } : { provider: null };
  }
  const absent = missing(provider);
  if (absent.length) return { provider, problem: `${provider} needs ${absent.join(" and ")}.` };
  const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID?.trim();
  if (provider === "anthropic" && workspaceId && !isWorkspaceId(workspaceId)) return { provider, problem: "ANTHROPIC_WORKSPACE_ID is not a workspace id (wrkspc_...)." };
  return { provider };
}

const CALL: Record<ProviderId, (system: string, user: string) => Promise<ChatResult>> = {
  "azure-openai": azureChat,
  gemini: geminiChat,
  groq: groqChat,
  openai: openaiChat,
  anthropic: anthropicChat,
};

/** One request to one provider. Null when no provider is configured at all. */
async function chat(system: string, user: string, operation: AiOperation, alreadyRedacted = false): Promise<ChatResult | null> {
  const { provider, problem } = llmSelection();
  if (problem) {
    logger.warn("LLM configuration problem", { provider, problem });
    throw new ProviderError(provider ?? "llm", "configuration");
  }
  if (!provider) return null;
  const prompt = alreadyRedacted ? user : redact(user);
  if (prompt.length > PROMPT_LIMITS[operation]) throw new PromptTooLargeError(operation);
  // About three characters per token, plus the most the reply may use. Corrected with the provider's own count.
  const permit = await acquireAiPermit(operation, Math.ceil((system.length + prompt.length) / 3) + maxOutputTokens());
  try {
    const result = await CALL[provider](system, prompt);
    await permit.settle({ provider, model: result.model, outcome: "ok", usage: result.usage });
    return result;
  } catch (error) {
    await permit.settle({ provider, outcome: error instanceof ProviderError ? error.kind : "unavailable" });
    throw error;
  }
}

/** POST with one deadline over headers and body; failures carry only a category and status. */
async function postJson<T>(provider: ProviderId, url: string, headers: Record<string, string>, body: unknown): Promise<T> {
  return withDeadline(provider, async (signal) => {
    let res: Response;
    try {
      res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal });
    } catch {
      throw new ProviderError(provider, signal.aborted ? "timeout" : "unavailable");
    }
    if (!res.ok) throw new ProviderError(provider, kindForStatus(res.status), res.status);
    try {
      return (await res.json()) as T;
    } catch {
      throw new ProviderError(provider, signal.aborted ? "timeout" : "malformed", res.status);
    }
  });
}

function answered(provider: ProviderId, model: string, text: unknown, usage?: ChatResult["usage"]): ChatResult {
  if (typeof text !== "string") throw new ProviderError(provider, "malformed");
  if (!text.trim()) throw new ProviderError(provider, "empty");
  return { text: text.trim(), model, usage };
}

type Choices = {
  choices?: { finish_reason?: string | null; message?: { content?: string | null; refusal?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

/** Azure OpenAI and Groq: only a reply that finished normally ("stop") is an answer. */
function chatCompletion(provider: ProviderId, model: string, json: Choices): ChatResult {
  const choice = json.choices?.[0];
  if (!choice) throw new ProviderError(provider, "malformed");
  if (choice.message?.refusal || choice.finish_reason === "content_filter") throw new ProviderError(provider, "refusal");
  if (choice.finish_reason === "length") throw new ProviderError(provider, "truncated");
  if (choice.finish_reason !== "stop") throw new ProviderError(provider, "malformed");
  return answered(provider, model, choice.message?.content, usageOf(json.usage?.prompt_tokens, json.usage?.completion_tokens));
}

async function azureChat(system: string, user: string): Promise<ChatResult> {
  const { endpoint, apiKey, chatDeployment, apiVersion } = config.azureOpenAI;
  const json = await postJson<Choices>(
    "azure-openai",
    `${endpoint}/openai/deployments/${chatDeployment}/chat/completions?api-version=${apiVersion}`,
    { "api-key": apiKey ?? "" },
    { temperature: 0.2, max_tokens: maxOutputTokens(), messages: [{ role: "system", content: system }, { role: "user", content: user }] }
  );
  return chatCompletion("azure-openai", `azure:${chatDeployment}`, json);
}

async function groqChat(system: string, user: string): Promise<ChatResult> {
  const model = process.env.GROQ_MODEL?.trim() || "llama-3.3-70b-versatile";
  const json = await postJson<Choices>(
    "groq",
    "https://api.groq.com/openai/v1/chat/completions",
    { Authorization: `Bearer ${process.env.GROQ_API_KEY!.trim()}` },
    { model, temperature: 0.2, max_tokens: maxOutputTokens(), messages: [{ role: "system", content: system }, { role: "user", content: user }] }
  );
  return chatCompletion("groq", `groq:${model}`, json);
}

type GeminiReply = {
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
};

async function geminiChat(system: string, user: string): Promise<ChatResult> {
  const model = process.env.GEMINI_MODEL?.trim() || "gemini-2.0-flash";
  const json = await postJson<GeminiReply>(
    "gemini",
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { "x-goog-api-key": process.env.GEMINI_API_KEY!.trim() }, // header, not the URL, so the key cannot end up in URL logs
    { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }], generationConfig: { temperature: 0.2, maxOutputTokens: maxOutputTokens() } }
  );
  if (json.promptFeedback?.blockReason) throw new ProviderError("gemini", "refusal");
  const candidate = json.candidates?.[0];
  if (!candidate) throw new ProviderError("gemini", "malformed");
  const reason = candidate.finishReason;
  if (reason === "MAX_TOKENS") throw new ProviderError("gemini", "truncated");
  if (reason && ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"].includes(reason)) throw new ProviderError("gemini", "refusal");
  if (reason !== "STOP") throw new ProviderError("gemini", "malformed");
  const text = candidate.content?.parts?.filter((p) => !p.thought).map((p) => p.text ?? "").join("");
  return answered("gemini", `gemini:${model}`, text, usageOf(json.usageMetadata?.promptTokenCount, json.usageMetadata?.candidatesTokenCount));
}

// ---------------------------------------------------------------------------
// Offline grounded template
// ---------------------------------------------------------------------------

function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function templateAnswer(hits: SearchHit[]): string {
  const top = hits[0];
  const greeting = "Hi there — thanks for reaching out. Here's how to resolve this:";
  const steps: string[] = [];
  hits.slice(0, 2).forEach((hit, idx) => {
    splitSentences(hit.article.content)
      .slice(0, 4)
      .forEach((s) => {
        if (steps.length < 6) steps.push(`${s} [${idx + 1}]`);
      });
  });
  const stepBlock = steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
  const closer =
    "If this doesn't fully resolve your issue, just reply to this ticket and a specialist will take over.";
  return `${greeting}\n\n${stepBlock}\n\nThis guidance is based primarily on "${top.article.title}". ${closer}`;
}
