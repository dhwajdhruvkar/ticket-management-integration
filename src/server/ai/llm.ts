// =============================================================================
// Server-side LLM generation.
//
// One provider answers each request, chosen deterministically (llmSelection):
// LLM_PROVIDER if set, otherwise the first configured of Azure OpenAI, Gemini,
// Groq, OpenAI, Anthropic. A failure is never retried on another provider: the
// answer falls back to the offline template, flagged so it is not auto-sent.
// With nothing configured the template is the normal offline mode. Keys never
// leave the server. Retrieval and safety rules live outside this file, so they
// are the same for every provider.
// =============================================================================

import { config } from "../config";
import { logger } from "../observability/logger";
import { anthropicChat, isWorkspaceId } from "./providers/anthropic";
import { openaiChat } from "./providers/openai";
import { kindForStatus, ProviderError, timeoutMs, type ChatResult, type ProviderErrorKind, type ProviderId } from "./providers/types";
import type { SearchHit } from "./vectorSearch";

export const TEMPLATE_MODEL = "helpdesk-offline-template";

export interface GeneratedAnswer {
  answer: string;
  model: string;
  /** Set when a selected provider could not answer and the offline template stands in for it. */
  providerFailure?: ProviderErrorKind;
}

const SYSTEM_PROMPT = `You are the Netlink Support Assistant, an automated agent that resolves IT and HR support tickets.
Rules:
- Answer ONLY using the provided knowledge base context. Never invent steps or policies.
- Be concise, friendly, and write numbered steps the user can follow.
- Cite the knowledge base articles you used with [#] markers matching the context.
- If the context does not contain the answer, reply exactly: "ESCALATE: insufficient knowledge base coverage."`;

function buildUserPrompt(subject: string, body: string, hits: SearchHit[]): string {
  const context = hits
    .map((h, i) => `[${i + 1}] (${h.article.category}) ${h.article.title}\n${h.article.content}`)
    .join("\n\n");
  return `KNOWLEDGE BASE CONTEXT:\n${context}\n\nTICKET\nSubject: ${subject}\nBody: ${body}\n\nWrite the resolution now.`;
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
    const result = await chat(system, user);
    if (result) return { answer: result.text.trim(), model: result.model };
  } catch (err) {
    return { answer: templateAnswer(hits), model: TEMPLATE_MODEL, providerFailure: reportFailure(err) };
  }
  return { answer: templateAnswer(hits), model: TEMPLATE_MODEL };
}

/** Free-form completion for the AI service (classification, summaries, drafts). Null means "use the rules instead". */
export async function complete(system: string, user: string): Promise<string | null> {
  try {
    return (await chat(system, user))?.text.trim() ?? null;
  } catch (err) {
    reportFailure(err);
    return null;
  }
}

/** Logs which provider failed and why, never the prompt, the response body, a key or a workspace id. */
function reportFailure(error: unknown): ProviderErrorKind {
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
  provider === "azure-openai"
    ? config.features.azureOpenAI ? [] : REQUIRED[provider]
    : REQUIRED[provider].filter((name) => !process.env[name]?.trim());

export interface LlmSelection {
  provider: ProviderId | null;
  /** Why the chosen configuration cannot be used (variable names only, never values). */
  problem?: string;
}

export function llmSelection(): LlmSelection {
  const forced = process.env.LLM_PROVIDER?.trim().toLowerCase();
  const provider = forced ? PROVIDERS.find((p) => p === forced) : PROVIDERS.find((p) => missing(p).length === 0);
  if (!provider) return forced ? { provider: null, problem: `LLM_PROVIDER must be one of: ${PROVIDERS.join(", ")}.` } : { provider: null };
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
async function chat(system: string, user: string): Promise<ChatResult | null> {
  const { provider, problem } = llmSelection();
  if (problem) {
    logger.warn("LLM configuration problem", { provider, problem });
    throw new ProviderError(provider ?? "llm", "configuration");
  }
  return provider ? CALL[provider](system, user) : null;
}

/** POST with a timeout; failures carry only a category and status. */
async function postJson<T>(provider: ProviderId, url: string, headers: Record<string, string>, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs()) });
  } catch (error) {
    throw new ProviderError(provider, (error as Error)?.name === "TimeoutError" ? "timeout" : "unavailable");
  }
  if (!res.ok) throw new ProviderError(provider, kindForStatus(res.status), res.status);
  try {
    return (await res.json()) as T;
  } catch {
    throw new ProviderError(provider, "malformed", res.status);
  }
}

function answered(provider: ProviderId, model: string, text: string | undefined): ChatResult {
  if (!text?.trim()) throw new ProviderError(provider, "empty");
  return { text: text.trim(), model };
}

type Choices = { choices?: { message?: { content?: string } }[] };

async function azureChat(system: string, user: string): Promise<ChatResult> {
  const { endpoint, apiKey, chatDeployment, apiVersion } = config.azureOpenAI;
  const json = await postJson<Choices>(
    "azure-openai",
    `${endpoint}/openai/deployments/${chatDeployment}/chat/completions?api-version=${apiVersion}`,
    { "api-key": apiKey ?? "" },
    { temperature: 0.2, messages: [{ role: "system", content: system }, { role: "user", content: user }] }
  );
  return answered("azure-openai", `azure:${chatDeployment}`, json.choices?.[0]?.message?.content);
}

async function groqChat(system: string, user: string): Promise<ChatResult> {
  const model = process.env.GROQ_MODEL?.trim() || "llama-3.3-70b-versatile";
  const json = await postJson<Choices>(
    "groq",
    "https://api.groq.com/openai/v1/chat/completions",
    { Authorization: `Bearer ${process.env.GROQ_API_KEY!.trim()}` },
    { model, temperature: 0.2, messages: [{ role: "system", content: system }, { role: "user", content: user }] }
  );
  return answered("groq", `groq:${model}`, json.choices?.[0]?.message?.content);
}

async function geminiChat(system: string, user: string): Promise<ChatResult> {
  const model = process.env.GEMINI_MODEL?.trim() || "gemini-2.0-flash";
  const json = await postJson<{ candidates?: { content?: { parts?: { text?: string }[] } }[] }>(
    "gemini",
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { "x-goog-api-key": process.env.GEMINI_API_KEY!.trim() }, // header, not the URL, so the key cannot end up in URL logs
    { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }], generationConfig: { temperature: 0.2 } }
  );
  return answered("gemini", `gemini:${model}`, (json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join(""));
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
