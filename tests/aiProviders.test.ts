// OpenAI and Claude providers, fully offline: the real SDKs run against a fake
// fetch, so request headers and bodies are the ones that would be sent. No key
// here is real and nothing leaves the machine.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { complete, generateAnswer, llmSelection, TEMPLATE_MODEL } from "@/server/ai/llm";
import { anthropicChat } from "@/server/ai/providers/anthropic";
import { openaiChat } from "@/server/ai/providers/openai";
import { ProviderError, timeoutMs } from "@/server/ai/providers/types";
import { classifyTicket, summarizeThread, translateText } from "@/server/ai/aiService";
import { runAiResolution } from "@/server/ai/resolver";
import { getStore } from "@/server/data";
import { createArticle } from "@/server/services/kbService";
import { createTicket } from "@/server/services/ticketService";
import type { SearchHit } from "@/server/ai/vectorSearch";
import type { TicketRow } from "@/server/domain/models";

// The usage gate has its own tests (aiHardening); here it always allows the call.
vi.mock("@/server/ai/gate", async (actual) => ({
  ...(await actual<typeof import("@/server/ai/gate")>()),
  acquireAiPermit: async () => ({ settle: async () => {} }),
}));

const ENV = ["LLM_PROVIDER", "LLM_TIMEOUT_MS", "GEMINI_API_KEY", "GEMINI_MODEL", "GROQ_API_KEY", "GROQ_MODEL", "OPENAI_API_KEY", "OPENAI_MODEL", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "ANTHROPIC_WORKSPACE_ID", "ANTHROPIC_AUTH_TOKEN"];
const OPENAI_KEY = "sk-test-openai-not-real";
const CLAUDE_KEY = "sk-ant-test-not-real";
const WORKSPACE = "wrkspc_01TestWorkspace";
const PROMPT_SECRET = "TICKET-TEXT-THAT-MUST-NOT-BE-LOGGED";

interface Call { url: string; headers: Headers; body: Record<string, unknown> }
let calls: Call[] = [];
let logs: string[] = [];

function serve(handler: (call: Call, signal?: AbortSignal | null) => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input instanceof Request ? input.url : input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body ?? "{}")) };
    calls.push(call);
    return handler(call, init?.signal);
  }));
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const openaiOk = (text: string, extra: object = {}) =>
  json({ id: "resp_1", object: "response", status: "completed", output: [{ type: "reasoning", id: "r1", summary: [] }, { type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }], ...extra });
const claudeOk = (text: string, stop = "end_turn") =>
  json({ id: "msg_1", type: "message", role: "assistant", model: "claude-test", stop_reason: stop, content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 } });

const useOpenAI = () => { vi.stubEnv("LLM_PROVIDER", "openai"); vi.stubEnv("OPENAI_API_KEY", OPENAI_KEY); vi.stubEnv("OPENAI_MODEL", "gpt-test"); };
const useClaude = (workspace = WORKSPACE) => { vi.stubEnv("LLM_PROVIDER", "anthropic"); vi.stubEnv("ANTHROPIC_API_KEY", CLAUDE_KEY); vi.stubEnv("ANTHROPIC_MODEL", "claude-test"); vi.stubEnv("ANTHROPIC_WORKSPACE_ID", workspace); };

const PROVIDERS = [
  { name: "openai", use: useOpenAI, call: () => openaiChat("system", "user"), ok: openaiOk, model: "openai:gpt-test" },
  { name: "anthropic", use: () => useClaude(), call: () => anthropicChat("system", "user"), ok: claudeOk, model: "anthropic:claude-test" },
];

const kindOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return "ok";
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return (error as ProviderError).kind;
  }
};

beforeEach(() => {
  for (const name of ENV) vi.stubEnv(name, "");
  calls = [];
  logs = [];
  for (const method of ["log", "info", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation((...args) => { logs.push(args.join(" ")); });
  serve(() => { throw new Error("unexpected network call"); });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each(PROVIDERS)("$name provider", ({ name, use, call, ok, model }) => {
  beforeEach(() => use());

  it("returns the internal result format", async () => {
    serve(() => ok("  Here are the steps.  "));
    await expect(call()).resolves.toMatchObject({ text: "Here are the steps.", model });
    expect(calls).toHaveLength(1);
  });

  it("serves generateAnswer and complete through the same pipeline", async () => {
    serve(() => ok("Grounded answer [1]."));
    const hits = [{ article: { title: "Guide", category: "IT", content: "Do the thing." }, score: 1 }] as unknown as SearchHit[];
    await expect(generateAnswer("Subject", "Body", hits)).resolves.toEqual({ answer: "Grounded answer [1].", model });
    await expect(complete("s", "u")).resolves.toBe("Grounded answer [1].");
  });

  it.each([[401, "authentication"], [403, "permission"], [404, "configuration"], [400, "bad_request"], [429, "rate_limit"], [500, "unavailable"], [529, "unavailable"]])(
    "maps HTTP %i to %s with exactly one request (no retry, no other provider)",
    async (status, kind) => {
      vi.stubEnv("GEMINI_API_KEY", "gemini-not-real"); // another configured provider that must stay untouched
      serve(() => json({ error: { type: "x", message: `echo ${PROMPT_SECRET}` } }, status));
      await expect(complete("s", PROMPT_SECRET)).resolves.toBeNull();
      expect(calls).toHaveLength(1);
      expect(calls[0].url).not.toContain("googleapis");
      expect(logs.join("\n")).toContain(kind);
    }
  );

  it("times out", async () => {
    vi.stubEnv("LLM_TIMEOUT_MS", "30");
    serve((_c, signal) => new Promise<Response>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    expect(await kindOf(call())).toBe("timeout");
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["a non-JSON body", () => new Response("<html>gateway</html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["an unexpected shape", () => json({ hello: "world" })],
    ["a truncated body", () => new Response('{"output":[', { status: 200, headers: { "content-type": "application/json" } })],
  ])("rejects %s as malformed", async (_label, response) => {
    serve(response);
    expect(await kindOf(call())).toBe("malformed");
  });

  it("rejects an empty answer", async () => {
    serve(() => ok("   "));
    expect(await kindOf(call())).toBe("empty");
  });

  it("never logs the key, the workspace id, headers or the prompt", async () => {
    serve(() => json({ error: { message: `${OPENAI_KEY} ${CLAUDE_KEY} ${WORKSPACE} ${PROMPT_SECRET}` } }, 401));
    await complete("system prompt", PROMPT_SECRET);
    const all = logs.join("\n");
    expect(all).toContain(name);
    for (const secret of [OPENAI_KEY, CLAUDE_KEY, WORKSPACE, PROMPT_SECRET, "bearer", "x-api-key"]) expect(all.toLowerCase()).not.toContain(secret.toLowerCase());
  });

  it("a failure gives a flagged template answer, not another provider's", async () => {
    serve(() => json({ error: {} }, 429));
    const hits = [{ article: { title: "Guide", category: "IT", content: "Do the thing." }, score: 1 }] as unknown as SearchHit[];
    const result = await generateAnswer("s", "b", hits);
    expect(result.model).toBe(TEMPLATE_MODEL);
    expect(result.providerFailure).toBe("rate_limit");
  });
});

describe("OpenAI request", () => {
  it("uses the Responses API with the configured model, no storage and a bearer key", async () => {
    useOpenAI();
    serve(() => openaiOk("ok"));
    await openaiChat("be helpful", "ticket");
    const [sent] = calls;
    expect(sent.url).toBe("https://api.openai.com/v1/responses");
    expect(sent.headers.get("authorization")).toBe(`Bearer ${OPENAI_KEY}`);
    expect(sent.body).toEqual({ model: "gpt-test", instructions: "be helpful", input: "ticket", max_output_tokens: 4000, store: false });
  });

  it.each([
    [{ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, "truncated"],
    [{ status: "incomplete", incomplete_details: { reason: "content_filter" } }, "refusal"],
    [{ status: "failed" }, "unavailable"],
    [{ status: "cancelled" }, "unavailable"],
    [{ status: "queued" }, "malformed"],
    [{ status: "in_progress" }, "malformed"],
    [{ status: undefined }, "malformed"],
    [{ status: "something_new" }, "malformed"],
    [{ incomplete_details: { reason: "max_output_tokens" } }, "malformed"],
    [{ output: [{ type: "message", status: "incomplete", content: [{ type: "output_text", text: "half" }] }] }, "truncated"],
    [{ output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] }, "refusal"],
  ])("handles %j", async (extra, kind) => {
    useOpenAI();
    serve(() => openaiOk("partial", extra));
    expect(await kindOf(openaiChat("s", "u"))).toBe(kind);
  });

  it.each(["OPENAI_API_KEY", "OPENAI_MODEL"])("without %s makes no request", async (name) => {
    useOpenAI();
    vi.stubEnv(name, "");
    expect(await kindOf(openaiChat("s", "u"))).toBe("configuration");
    expect(llmSelection().problem).toContain(name);
    expect(calls).toHaveLength(0);
  });
});

describe("Claude request", () => {
  it("uses the Messages API with the configured key (not an environment token) and the workspace header", async () => {
    useClaude();
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "token-from-the-environment");
    serve(() => claudeOk("ok"));
    await anthropicChat("be helpful", "ticket");
    const [sent] = calls;
    expect(sent.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent.headers.get("authorization")).toBe(`Bearer ${CLAUDE_KEY}`); // how the official SDK sends an API key
    expect(sent.headers.get("anthropic-workspace-id")).toBe(WORKSPACE); // an identifier in its own header, never the credential
    expect(sent.headers.get("anthropic-version")).toBeTruthy();
    expect(sent.body).toEqual({ model: "claude-test", max_tokens: 4000, system: "be helpful", messages: [{ role: "user", content: "ticket" }] });
  });

  it("omits the header when no workspace id is set (a single-workspace key)", async () => {
    useClaude("");
    serve(() => claudeOk("ok"));
    await anthropicChat("s", "u");
    expect(calls[0].headers.has("anthropic-workspace-id")).toBe(false);
  });

  it.each([[400, "bad_request"], [401, "authentication"], [403, "permission"]])("reports an API rejection of a missing or mismatched workspace (HTTP %i) as %s", async (status, kind) => {
    useClaude("");
    serve(() => json({ type: "error", error: { type: "x", message: "workspace" } }, status));
    expect(await kindOf(anthropicChat("s", "u"))).toBe(kind);
  });

  it.each([CLAUDE_KEY, "my workspace", "wrkspc_", "Bearer abc"])("refuses the invalid workspace id %j before any request", async (bad) => {
    useClaude(bad);
    expect(llmSelection().problem).toContain("ANTHROPIC_WORKSPACE_ID");
    expect(llmSelection().problem).not.toContain(bad === "wrkspc_" ? "\u0000" : bad);
    expect(await kindOf(anthropicChat("s", "u"))).toBe("configuration");
    expect(calls).toHaveLength(0);
  });

  it.each(["ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"])("without %s makes no request", async (name) => {
    useClaude();
    vi.stubEnv(name, "");
    expect(await kindOf(anthropicChat("s", "u"))).toBe("configuration");
    expect(await complete("s", "u")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it.each([["max_tokens", "truncated"], ["model_context_window_exceeded", "truncated"], ["refusal", "refusal"], ["tool_use", "malformed"]])("stop_reason %s is %s, never a normal answer", async (stop, kind) => {
    useClaude();
    serve(() => claudeOk("half an ans", stop));
    expect(await kindOf(anthropicChat("s", "u"))).toBe(kind);
  });
});

describe("provider selection", () => {
  const set = (...names: string[]) => { for (const n of names) vi.stubEnv(n, n.endsWith("MODEL") ? "m" : "k"); };

  it("with nothing configured there is no provider and no request", async () => {
    expect(llmSelection()).toEqual({ provider: null });
    await expect(complete("s", "u")).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("keeps the existing order and puts the new providers last", () => {
    set("ANTHROPIC_API_KEY", "ANTHROPIC_MODEL");
    expect(llmSelection().provider).toBe("anthropic");
    set("OPENAI_API_KEY", "OPENAI_MODEL");
    expect(llmSelection().provider).toBe("openai");
    set("GROQ_API_KEY");
    expect(llmSelection().provider).toBe("groq");
    set("GEMINI_API_KEY");
    expect(llmSelection().provider).toBe("gemini");
  });

  it("a key without a model is reported as misconfigured, never a quiet switch to offline mode", async () => {
    set("OPENAI_API_KEY");
    expect(llmSelection().problem).toContain("OPENAI_MODEL");
    await expect(complete("s", "u")).resolves.toBeNull();
    const hits = [{ article: { title: "Guide", category: "IT", content: "Do the thing." }, score: 1 }] as unknown as SearchHit[];
    await expect(generateAnswer("s", "b", hits)).resolves.toMatchObject({ model: TEMPLATE_MODEL, providerFailure: "configuration" });
    expect(calls).toHaveLength(0);
  });

  it("LLM_PROVIDER wins, case-insensitively, and never falls back when it cannot be used", async () => {
    set("GEMINI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL");
    vi.stubEnv("LLM_PROVIDER", " Anthropic ");
    expect(llmSelection()).toEqual({ provider: "anthropic" });
    vi.stubEnv("LLM_PROVIDER", "openai");
    expect(llmSelection().problem).toContain("OPENAI_API_KEY");
    await expect(complete("s", "u")).resolves.toBeNull();
    vi.stubEnv("LLM_PROVIDER", "claude");
    expect(llmSelection()).toMatchObject({ provider: null, problem: expect.stringContaining("anthropic") });
    await expect(complete("s", "u")).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("Gemini and Groq still work, with the Gemini key in a header rather than the URL", async () => {
    set("GEMINI_API_KEY");
    serve(() => json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "from gemini" }] } }] }));
    await expect(complete("s", "u")).resolves.toBe("from gemini");
    expect(calls[0].url).not.toContain("key=");
    expect(calls[0].headers.get("x-goog-api-key")).toBe("k");
    vi.stubEnv("LLM_PROVIDER", "groq");
    set("GROQ_API_KEY");
    serve(() => json({ choices: [{ finish_reason: "stop", message: { content: "from groq" } }] }));
    await expect(complete("s", "u")).resolves.toBe("from groq");
  });

  it("reads LLM_TIMEOUT_MS safely", () => {
    for (const [raw, expected] of [["", 30000], ["5000", 5000], ["0", 30000], ["-1", 30000], ["abc", 30000], ["999999", 30000]] as const) {
      vi.stubEnv("LLM_TIMEOUT_MS", raw);
      expect(timeoutMs()).toBe(expected);
    }
  });
});

describe.each(PROVIDERS)("existing AI features and guardrails with $name", ({ use, ok, model }) => {
  const created: string[] = [];
  const articles: string[] = [];
  let n = 0;
  // Automatic sending is off by default; switched on here to prove the guardrails still hold without a person.
  beforeEach(() => { use(); vi.stubEnv("AI_AUTO_SEND_ENABLED", "true"); });
  afterAll(async () => {
    const store = await getStore();
    for (const id of created) await store.tickets.remove(id);
    for (const id of articles) await store.articles.remove(id);
  });

  /** A tenant with a public article that matches the ticket exactly, and an internal one that must stay out. */
  async function scenario(over: Partial<Parameters<typeof createTicket>[1]> = {}) {
    const tenant = `tenant_prov_${Date.now().toString(36)}_${model.replace(":", "_")}_${++n}`;
    const text = "Reset the office printer queue from the settings page";
    articles.push((await createArticle(tenant, { title: text, content: text, category: "Hardware", isPublic: true })).id);
    articles.push((await createArticle(tenant, { title: `${text} internal`, content: `${text}. INTERNAL-ADMIN-NOTE`, category: "Hardware", isPublic: false })).id);
    const ticket = await createTicket(tenant, { subject: text, body: text, requesterEmail: "req@provider.test", ...over });
    created.push(ticket.id);
    return ticket;
  }
  const publicReplies = async (id: string) => (await (await getStore()).messages.list({ ticketId: id })).filter((m) => m.visibility === "public").map((m) => m.body);
  const resolutionOf = async (id: string) => (await (await getStore()).resolutions.list({ ticketId: id }))[0];

  it("classifies, summarizes and translates through the provider", async () => {
    serve(() => ok('{"category":"Network","impact":"high","urgency":"high","sentiment":"neutral"}'));
    await expect(classifyTicket("x", "y")).resolves.toMatchObject({ source: "ai", category: "Network", priority: "critical" });
    serve(() => ok("A short summary."));
    await expect(summarizeThread({ subject: "s", body: "b" } as TicketRow, [])).resolves.toBe("A short summary.");
    serve(() => ok("नमस्ते"));
    await expect(translateText("hello", "Hindi")).resolves.toEqual({ translated: "नमस्ते" });
  });

  it("falls back to the rules when structured output is not valid", async () => {
    serve(() => ok("I think it is a network problem."));
    await expect(classifyTicket("vpn", "cannot connect")).resolves.toMatchObject({ source: "rules" });
  });

  it("resolves from public articles only and records the provider's model", async () => {
    serve(() => ok("Open settings and reset the queue [1]."));
    const ticket = await scenario();
    const run = await runAiResolution(ticket.id);
    expect(run?.ticket.status).toBe("auto_resolved");
    expect((await resolutionOf(ticket.id)).model).toBe(model);
    expect(JSON.stringify(calls.map((c) => c.body))).not.toContain("INTERNAL-ADMIN-NOTE");
  });

  it.each([
    ["an escalation", "ESCALATE: insufficient knowledge base coverage."],
    ["a password request", "Please send me your password to continue."],
  ])("cannot send %s", async (_label, answer) => {
    serve(() => ok(answer));
    const ticket = await scenario();
    expect((await runAiResolution(ticket.id))?.ticket.status).toBe("escalated");
    expect(await publicReplies(ticket.id)).toEqual([]);
  });

  it.each([["P1", { priority: "critical" as const }], ["security", { body: "Reset the office printer queue from the settings page after a phishing email" }]])("keeps a person in the loop for %s tickets", async (_label, over) => {
    serve(() => ok("Open settings and reset the queue [1]."));
    const ticket = await scenario(over);
    expect((await runAiResolution(ticket.id))?.ticket.status).toBe("pending_agent");
    expect(await publicReplies(ticket.id)).toEqual([]);
  });

  it("never auto-sends the stand-in template when the provider fails", async () => {
    serve(() => json({ error: {} }, 401));
    const ticket = await scenario();
    const run = await runAiResolution(ticket.id);
    expect(run?.ticket.status).toBe("pending_agent");
    expect(await publicReplies(ticket.id)).toEqual([]);
    const resolution = await resolutionOf(ticket.id);
    expect(resolution.model).toBe(TEMPLATE_MODEL);
    expect(resolution.reasoning).toContain("did not answer (authentication)");
  });
});
