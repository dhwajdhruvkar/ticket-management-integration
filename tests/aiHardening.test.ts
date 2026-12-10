// Production safety of the AI paths, fully offline: the real routes, gate, store
// and provider clients run against a fake fetch. No key here is real.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mockAuth } = vi.hoisted(() => ({ mockAuth: vi.fn() }));
vi.mock("@/auth", () => ({ auth: mockAuth }));

import { POST as classification } from "@/app/api/v1/tickets/classification/route";
import { POST as actions } from "@/app/api/v1/tickets/[id]/actions/route";
import { POST as messagesRoute } from "@/app/api/v1/tickets/[id]/messages/route";
import { GET as summaryRoute } from "@/app/api/v1/tickets/[id]/summary/route";
import { POST as translateRoute } from "@/app/api/v1/tickets/[id]/translate/route";
import { classifyTicket, summarizeThread } from "@/server/ai/aiService";
import { acquireAiPermit, aiLimits, asAiCaller, asAiChannel, DEMO_MESSAGE } from "@/server/ai/gate";
import { checkPublicReply, checkReplySafety } from "@/server/ai/guardrails";
import { excerpt } from "@/server/ai/limits";
import { complete, generateAnswer, TEMPLATE_MODEL } from "@/server/ai/llm";
import { anthropicChat } from "@/server/ai/providers/anthropic";
import { openaiChat } from "@/server/ai/providers/openai";
import { redact } from "@/server/ai/redact";
import { acceptSuggestion, runAiResolution } from "@/server/ai/resolver";
import type { SearchHit } from "@/server/ai/vectorSearch";
import { config } from "@/server/config";
import { getStore } from "@/server/data";
import { acquireLease } from "@/server/data/lease";
import type { TicketMessageRow, TicketRow } from "@/server/domain/models";
import { intakeTicket } from "@/server/services/intake";
import { createArticle } from "@/server/services/kbService";
import { createTicket } from "@/server/services/ticketService";

const RUN = Date.now().toString(36);
const tenants: string[] = [];
let n = 0;

interface Call { url: string; body: string }
let calls: Call[] = [];
let logs: string[] = [];
let reply: (url: string, signal?: AbortSignal | null) => Response | Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const openaiOk = (text: string) =>
  json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 11, output_tokens: 7 } });
const claudeOk = (text: string) => json({ type: "message", stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 } });
const hits = [{ article: { title: "Guide", category: "IT", content: "Do the thing." }, score: 1 }] as unknown as SearchHit[];
const modelCalls = () => calls.filter((c) => c.body.includes("KNOWLEDGE BASE CONTEXT"));

const useOpenAI = () => { vi.stubEnv("LLM_PROVIDER", "openai"); vi.stubEnv("OPENAI_API_KEY", "sk-test-not-real"); vi.stubEnv("OPENAI_MODEL", "gpt-test"); };
const useClaude = () => { vi.stubEnv("LLM_PROVIDER", "anthropic"); vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-not-real"); vi.stubEnv("ANTHROPIC_MODEL", "claude-test"); };
const original = { demoMode: config.demoMode, publicDemoAuth: config.publicDemoAuth, azure: { ...config.azureOpenAI }, azureOn: config.features.azureOpenAI };
const useAzure = () => {
  vi.stubEnv("LLM_PROVIDER", "azure-openai");
  Object.assign(config.azureOpenAI, { endpoint: "https://test.openai.azure.com", apiKey: "azure-not-real" });
  Object.assign(config.features, { azureOpenAI: true });
};

/** A tenant with live AI enabled, one agent and one matching public article. */
async function world(options: { enabled?: boolean; internal?: boolean; email?: string } = {}) {
  const tenantId = `tenant_hard_${RUN}_${++n}`;
  tenants.push(tenantId);
  const store = await getStore();
  const stamp = new Date().toISOString();
  await store.tenants.create({ id: tenantId, name: tenantId, slug: tenantId, isInternal: !!options.internal, createdAt: stamp, updatedAt: stamp } as never);
  const email = options.email ?? `agent@${tenantId}.test`;
  const actor = { id: `${tenantId}_agent`, name: "Asha Agent", email };
  await store.users.create({ ...actor, tenantId, role: "agent", active: true, createdAt: stamp, updatedAt: stamp } as never);
  mockAuth.mockResolvedValue({ user: { ...actor, role: "agent", tenantId } });
  if (options.enabled !== false) vi.stubEnv("AI_ENABLED_TENANTS", [process.env.AI_ENABLED_TENANTS, tenantId].filter(Boolean).join(","));
  const text = "Reset the office printer queue from the settings page";
  await createArticle(tenantId, { title: text, content: text, category: "Hardware", isPublic: true });
  const caller = { tenantId, actor };
  const ticket = (over: Partial<Parameters<typeof createTicket>[1]> = {}) =>
    createTicket(tenantId, { subject: text, body: text, requesterEmail: "req@hard.test", ...over });
  return { tenantId, actor, caller, ticket, store, as: <T,>(work: () => Promise<T>) => asAiCaller(caller, work) };
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (path: string, body: unknown) => new Request(`http://hard.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const sent = async (id: string) =>
  (await (await getStore()).messages.list({ ticketId: id })).filter((m) => m.visibility === "public" && m.authorKind !== "requester").map((m) => m.body);
const resolutionOf = async (id: string) => (await (await getStore()).resolutions.list({ ticketId: id }))[0];

beforeEach(() => {
  // A real deployment: demo mode (no authentication at all) never spends, which has its own case below.
  Object.assign(config, { demoMode: false, publicDemoAuth: false });
  calls = [];
  logs = [];
  reply = () => openaiOk("Open settings and reset the queue [1].");
  for (const name of ["LLM_PROVIDER", "LLM_TIMEOUT_MS", "GEMINI_API_KEY", "GROQ_API_KEY", "OPENAI_API_KEY", "OPENAI_MODEL", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL", "ANTHROPIC_WORKSPACE_ID", "AI_ENABLED_TENANTS", "AI_AUTO_SEND_ENABLED"]) vi.stubEnv(name, "");
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args) => { logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, body: String(init?.body ?? "") });
    return reply(url, init?.signal);
  }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(config, { demoMode: original.demoMode, publicDemoAuth: original.publicDemoAuth });
  Object.assign(config.azureOpenAI, original.azure);
  Object.assign(config.features, { azureOpenAI: original.azureOn });
});
beforeAll(() => { vi.stubEnv("VERCEL", ""); });
afterAll(async () => {
  const store = await getStore();
  for (const tenantId of tenants) {
    for (const t of await store.tickets.list({ tenantId })) await store.tickets.remove(t.id);
    for (const a of await store.articles.list({ tenantId })) await store.articles.remove(a.id);
    for (const u of await store.users.list({ tenantId })) await store.users.remove(u.id);
    await store.tenants.remove(tenantId);
  }
});

describe("public demo and enablement: no paid call", () => {
  it("a public demo user reaches no provider on any explicit action, and gets a clear answer", async () => {
    Object.assign(config, { publicDemoAuth: true });
    const w = await world({ email: "arjun.mehta@netlink.com" }); // even in a tenant where AI is enabled
    useOpenAI();
    vi.stubEnv("AI_AUTO_SEND_ENABLED", "true");
    const t = await w.ticket();
    await (await getStore()).messages.create({ id: `${t.id}_m`, ticketId: t.id, authorKind: "requester", authorName: "R", visibility: "public", body: "hello", createdAt: new Date().toISOString() } as TicketMessageRow);

    for (const response of [
      await translateRoute(post(`/api/v1/tickets/${t.id}/translate`, { text: "hello", targetLang: "Hindi" }), params(t.id)),
      await summaryRoute(new Request(`http://hard.test/api/v1/tickets/${t.id}/summary`), params(t.id)),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: DEMO_MESSAGE });
    }
    const preview = await classification(post("/api/v1/tickets/classification", { subject: "VPN", body: "cannot connect" }));
    expect(await preview.json()).toMatchObject({ data: { source: "rules" } });
    await actions(post(`/api/v1/tickets/${t.id}/actions`, { action: "run_ai" }), params(t.id));
    await w.as(() => intakeTicket(w.tenantId, { subject: "Printer queue", body: "Reset the printer queue", requesterEmail: "req@hard.test" }));

    expect(calls).toHaveLength(0);
    expect((await resolutionOf(t.id)).reasoning).toContain(DEMO_MESSAGE);
    expect(await sent(t.id)).toEqual([]);
  });

  it.each([
    ["no request context (an unknown path)", async () => complete("s", "u")],
    ["demo mode", async () => { Object.assign(config, { demoMode: true }); const w = await world(); return w.as(() => complete("s", "u")); }],
    ["a tenant that is not enabled", async () => { const w = await world({ enabled: false }); return w.as(() => complete("s", "u")); }],
    ["the demo organization while public demo sign-in is on", async () => { Object.assign(config, { publicDemoAuth: true }); const w = await world({ internal: true }); return w.as(() => complete("s", "u")); }],
    ["the seeded demo organization by id, whatever its flags say", async () => { Object.assign(config, { publicDemoAuth: true }); vi.stubEnv("AI_ENABLED_TENANTS", "tenant_netlink"); return asAiChannel("tenant_netlink", "email", () => complete("s", "u")); }],
    ["a channel for a tenant that is not enabled", async () => { const w = await world({ enabled: false }); return asAiChannel(w.tenantId, "email", () => complete("s", "u")); }],
  ])("sends nothing for %s", async (_label, run) => {
    useOpenAI();
    await expect(run()).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("a channel cannot replace a signed-in demo caller's context", async () => {
    Object.assign(config, { publicDemoAuth: true });
    const w = await world({ email: "dana.lee@netlink.com" });
    useOpenAI();
    await expect(w.as(() => asAiChannel(w.tenantId, "teams", () => complete("s", "u")))).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe("usage limits", () => {
  const spend = async (w: Awaited<ReturnType<typeof world>>, times: number) => {
    for (let i = 0; i < times; i++) await w.as(() => complete("s", "u"));
  };

  it.each([
    ["AI_USER_REQUESTS_PER_MINUTE", "2", 2],
    ["AI_TENANT_DAILY_REQUESTS", "3", 3],
    ["AI_TENANT_DAILY_TOKENS", "4100", 1], // each call reserves its worst case first
    ["AI_TENANT_DAILY_TOKENS", "0", 0],
  ])("%s=%s stops after %i calls", async (name, value, allowed) => {
    const w = await world();
    useOpenAI();
    vi.stubEnv(name, value);
    if (value === "4100") reply = () => json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "x" }] }], usage: { input_tokens: 3000, output_tokens: 1000 } });
    await spend(w, 5);
    expect(calls).toHaveLength(allowed);
  });

  it("limits concurrent requests and frees the slot afterwards", async () => {
    const w = await world();
    vi.stubEnv("AI_TENANT_CONCURRENCY", "2");
    const results = await w.as(() => Promise.allSettled([1, 2, 3, 4].map(() => acquireAiPermit("completion", 10))));
    const granted = results.filter((r) => r.status === "fulfilled");
    expect(granted).toHaveLength(2);
    for (const r of granted) await (r as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireAiPermit>>>).value.settle({ provider: "openai", outcome: "ok" });
    await expect(w.as(() => acquireAiPermit("completion", 10))).resolves.toBeDefined();
  });

  it("invalid limit configuration turns AI off instead of removing the limit", async () => {
    const w = await world();
    useOpenAI();
    for (const bad of ["-1", "unlimited", "1e9", "3.5"]) {
      vi.stubEnv("AI_TENANT_DAILY_REQUESTS", bad);
      expect(aiLimits()).toBeNull();
      await spend(w, 1);
    }
    expect(calls).toHaveLength(0);
  });

  it("accounts for each call without storing the prompt or the answer", async () => {
    const w = await world();
    useOpenAI();
    reply = () => openaiOk("ANSWER-NOT-TO-STORE");
    await w.as(() => complete("system", "PROMPT-NOT-TO-STORE", "summary"));
    const entry = (await w.store.audit.list({ tenantId: w.tenantId })).find((a) => a.action === "ai.call")!;
    expect(entry.payload).toMatchObject({ operation: "summary", provider: "openai", outcome: "ok", inputTokens: 11, outputTokens: 7 });
    expect(JSON.stringify(entry)).not.toMatch(/NOT-TO-STORE/);
  });
});

describe("drafts only", () => {
  it("never sends a model answer automatically by default", async () => {
    const w = await world();
    useOpenAI();
    const t = await w.ticket();
    const run = await w.as(() => runAiResolution(t.id));
    expect(run?.ticket.status).toBe("pending_agent");
    expect((await resolutionOf(t.id)).model).toBe("openai:gpt-test");
    expect(await sent(t.id)).toEqual([]);
  });

  it.each([["TRUE"], ["1"], ["yes"]])("is not switched on by %s", async (value) => {
    const w = await world();
    useOpenAI();
    vi.stubEnv("AI_AUTO_SEND_ENABLED", value);
    const t = await w.ticket();
    expect((await w.as(() => runAiResolution(t.id)))?.ticket.status).toBe("pending_agent");
  });

  it("never sends the offline template, even with automatic sending on and no provider", async () => {
    const w = await world();
    vi.stubEnv("AI_AUTO_SEND_ENABLED", "true");
    const t = await w.ticket();
    expect((await w.as(() => runAiResolution(t.id)))?.ticket.status).toBe("pending_agent");
    expect((await resolutionOf(t.id)).model).toBe(TEMPLATE_MODEL);
    expect(await sent(t.id)).toEqual([]);
  });
});

describe("incomplete provider replies are never answers", () => {
  const chatReply = (finish: unknown, content: unknown = "half an ans") => ({ choices: [{ finish_reason: finish, message: { content } }] });
  const gemini = (finishReason: unknown, text: unknown = "half") => ({ candidates: [{ finishReason, content: { parts: [{ text }] } }] });
  const cases: [string, () => void, unknown, string][] = [
    ...(["groq", "azure"] as const).flatMap((p): [string, () => void, unknown, string][] => {
      const use = p === "azure" ? useAzure : () => { vi.stubEnv("LLM_PROVIDER", "groq"); vi.stubEnv("GROQ_API_KEY", "k"); };
      return [
        [`${p} length`, use, chatReply("length"), "truncated"],
        [`${p} content filter`, use, chatReply("content_filter"), "refusal"],
        [`${p} missing finish reason`, use, chatReply(undefined), "malformed"],
        [`${p} tool call`, use, chatReply("tool_calls"), "malformed"],
        [`${p} empty`, use, chatReply("stop", "  "), "empty"],
        [`${p} no choices`, use, {}, "malformed"],
      ];
    }),
    ...[
      ["MAX_TOKENS", gemini("MAX_TOKENS"), "truncated"], ["safety", gemini("SAFETY"), "refusal"], ["missing finish reason", gemini(undefined), "malformed"],
      ["other finish reason", gemini("OTHER"), "malformed"], ["empty", gemini("STOP", ""), "empty"], ["blocked prompt", { promptFeedback: { blockReason: "SAFETY" } }, "refusal"],
    ].map(([label, body, kind]): [string, () => void, unknown, string] => [`gemini ${label}`, () => { vi.stubEnv("LLM_PROVIDER", "gemini"); vi.stubEnv("GEMINI_API_KEY", "k"); }, body, kind as string]),
  ];

  it.each(cases)("%s", async (_label, use, body, kind) => {
    const w = await world();
    use();
    reply = () => json(body);
    await expect(w.as(() => generateAnswer("s", "b", hits))).resolves.toMatchObject({ model: TEMPLATE_MODEL, providerFailure: kind });
    expect(calls.filter((c) => !c.url.includes("/embeddings"))).toHaveLength(1);
  });
});

describe("timeouts and SDK logging", () => {
  const stalled = (signal?: AbortSignal | null) =>
    new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"type":')); signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError"))); } }), { status: 200, headers: { "content-type": "application/json" } });

  it.each([["anthropic", useClaude, () => anthropicChat("s", "u")], ["openai", useOpenAI, () => openaiChat("s", "u")]] as const)(
    "%s: a body that stalls after the headers times out",
    async (_name, use, call) => {
      use();
      vi.stubEnv("LLM_TIMEOUT_MS", "50");
      for (const honoursAbort of [true, false]) {
        reply = (_url, signal) => stalled(honoursAbort ? signal : undefined);
        await expect(call()).rejects.toMatchObject({ kind: "timeout" });
      }
    }
  );

  it.each([["anthropic", useClaude, () => anthropicChat("SYSTEM-TEXT", "PROMPT-TEXT"), claudeOk], ["openai", useOpenAI, () => openaiChat("SYSTEM-TEXT", "PROMPT-TEXT"), openaiOk]] as const)(
    "%s writes nothing even with debug logging requested",
    async (_name, use, call, ok) => {
      use();
      vi.stubEnv("ANTHROPIC_LOG", "debug");
      vi.stubEnv("OPENAI_LOG", "debug");
      vi.stubEnv("ANTHROPIC_WORKSPACE_ID", "wrkspc_01DebugCheck");
      reply = () => ok("RESPONSE-TEXT");
      await call();
      expect(logs.join("\n")).not.toMatch(/SYSTEM-TEXT|PROMPT-TEXT|RESPONSE-TEXT|wrkspc_|sk-/);
    }
  );
});

describe("the model cannot lower a priority", () => {
  const low = () => openaiOk('{"category":"IT","impact":"low","urgency":"low","sentiment":"neutral"}');

  it.each([
    ["payroll", "Payroll cannot be processed", "Salaries are due today and the payroll system is failing", "critical"],
    ["security", "Phishing email", "I clicked a phishing link and entered my password", "high"],
    ["outage", "Email outage", "Email is down for everyone and nobody can work, this is urgent", "critical"],
  ])("%s ticket rated very low by the model", async (_label, subject, body, atLeast) => {
    const w = await world();
    const rules = await classifyTicket(subject, body);
    useOpenAI();
    reply = low;
    const judged = await w.as(() => classifyTicket(subject, body));
    const rank = ["critical", "high", "medium", "low"];
    expect(rank.indexOf(judged.priority)).toBeLessThanOrEqual(rank.indexOf(rules.priority));
    expect(rank.indexOf(judged.priority)).toBeLessThanOrEqual(rank.indexOf(atLeast));
  });

  it("holds a payroll emergency for a person even when stored as low priority", async () => {
    const w = await world();
    useOpenAI();
    vi.stubEnv("AI_AUTO_SEND_ENABLED", "true");
    const t = await w.ticket({ body: "Payroll cannot be processed and salaries are due today. Reset the office printer queue from the settings page", priority: "low" });
    expect((await w.as(() => runAiResolution(t.id)))?.ticket.status).toBe("pending_agent");
    expect((await resolutionOf(t.id)).reasoning).toContain("P1");
  });
});

describe("one reply, one paid call", () => {
  it("two simultaneous runs call the model once and send once", async () => {
    const w = await world();
    useOpenAI();
    vi.stubEnv("AI_AUTO_SEND_ENABLED", "true");
    reply = async () => { await new Promise((r) => setTimeout(r, 20)); return openaiOk("Open settings and reset the queue [1]."); };
    const t = await w.ticket();
    await w.as(() => Promise.all([runAiResolution(t.id), runAiResolution(t.id), runAiResolution(t.id)]));
    expect(modelCalls()).toHaveLength(1);
    expect(await sent(t.id)).toHaveLength(1);
  });

  it("simultaneous approvals send exactly one public reply", async () => {
    const w = await world();
    useOpenAI();
    const t = await w.ticket();
    await w.as(() => runAiResolution(t.id));
    const draft = await resolutionOf(t.id);
    const attempts = await Promise.allSettled([1, 2, 3, 4].map(() => acceptSuggestion(t.id, w.actor, draft.id, draft.answer)));
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(await sent(t.id)).toEqual([draft.answer]);
    await expect(acceptSuggestion(t.id, w.actor, draft.id, draft.answer)).rejects.toThrow();
    expect(await sent(t.id)).toHaveLength(1);
  });

  it("a blocked or failed send keeps the draft, and it can then be sent", async () => {
    const w = await world();
    useOpenAI();
    const t = await w.ticket();
    await w.as(() => runAiResolution(t.id));
    const draft = await resolutionOf(t.id);
    await expect(acceptSuggestion(t.id, w.actor, draft.id, "Please type your password below so we can verify you.")).rejects.toThrow(/Not sent/);
    const failing = vi.spyOn(w.store.messages, "create").mockRejectedValueOnce(new Error("db down"));
    await expect(acceptSuggestion(t.id, w.actor, draft.id, draft.answer)).rejects.toThrow("db down");
    failing.mockRestore();
    expect(await sent(t.id)).toEqual([]);
    await acceptSuggestion(t.id, w.actor, draft.id, draft.answer);
    expect(await sent(t.id)).toEqual([draft.answer]);
  });

  it("an abandoned claim expires", async () => {
    const held = await acquireLease(`abandoned-${RUN}`, 400);
    expect(held).toBeTruthy();
    expect(await acquireLease(`abandoned-${RUN}`)).toBeNull();
    await new Promise((r) => setTimeout(r, 450));
    expect(await acquireLease(`abandoned-${RUN}`)).toBeTruthy();
  });

  it.each([[1], [99]])("a database failure after the answer (%i times) does not call the model again", async (failures) => {
    const w = await world();
    useOpenAI();
    let left = failures;
    const create = w.store.citations.create.bind(w.store.citations);
    vi.spyOn(w.store.citations, "create").mockImplementation(async (row) => {
      if (left-- > 0) throw new Error("transient database error");
      return create(row);
    });
    const ticket = await w.as(() => intakeTicket(w.tenantId, { subject: "Reset the office printer queue", body: "Reset the office printer queue from the settings page", requesterEmail: "req@hard.test" }));
    expect(modelCalls()).toHaveLength(1);
    expect(!!(await resolutionOf(ticket.id))).toBe(failures === 1);
  });
});

describe("replies that ask for secrets or point to fake sign-in pages", () => {
  const blocked = [
    "Please type your password below so we can verify you.",
    "Could you let me know your current password?",
    "I will need the code shown in your authenticator app.",
    "Reply with the six digits from your authenticator.",
    "कृपया अपना पासवर्ड हमें भेजें।",
    "To finish, visit http://netlink-reset.example and sign in.",
    "अपना ओटीपी बताइए।",
    "कृपया सत्यापन कोड साझा करें।",
    "Apna password bhej do taaki hum check kar sakein.",
    "Please send me your API key.",
    "Can you share your recovery codes with us?",
    "We need your private token to continue.",
    "Please log in at netlink-support-login.com/account to keep your mailbox.",
    "Verify here: https://netlink.com.evil.top/verify",
    "Sign in at http://192.168.4.20/portal",
    "Open https://netlink.com@evil.example/reset",
  ];
  it.each(blocked)("blocks %s", (text) => expect(checkReplySafety(text).ok).toBe(false));

  it.each([
    "Never share your password or OTP with anyone.",
    "अपना पासवर्ड कभी किसी को न बताएं।",
    "Reset your password from the self-service portal at https://portal.netlink.com/reset.",
    "Enter your new password on the company sign-in page, then restart Outlook.",
    "The printer driver is available at https://www.hp.com/drivers.",
    "Email helpdesk@netlink.com if the error returns.",
    "Open the VPN client and approve the prompt in your authenticator app.",
  ])("allows %s", (text) => expect(checkPublicReply(text)).toEqual({ ok: true }));

  it("also stops an agent's own public reply and resolution, but not an internal note", async () => {
    const w = await world();
    const t = await w.ticket();
    const text = "Please send me your password.";
    const asReply = await messagesRoute(post(`/api/v1/tickets/${t.id}/messages`, { body: text, visibility: "public" }), params(t.id));
    expect(asReply.status).toBe(422);
    const asResolution = await actions(post(`/api/v1/tickets/${t.id}/actions`, { action: "resolve", resolutionNotes: text }), params(t.id));
    expect(asResolution.status).toBe(422);
    expect(await sent(t.id)).toEqual([]);
    const note = await messagesRoute(post(`/api/v1/tickets/${t.id}/messages`, { body: "Requester pasted a password; asked them to rotate it.", visibility: "internal" }), params(t.id));
    expect(note.status).toBe(200);
  });
});

describe("size limits", () => {
  it("refuses an oversized translation with a clear message", async () => {
    const w = await world();
    useOpenAI();
    const t = await w.ticket();
    const response = await translateRoute(post(`/api/v1/tickets/${t.id}/translate`, { text: "word ".repeat(180_000), targetLang: "Hindi" }), params(t.id));
    expect(response.status).toBe(422);
    expect(((await response.json()) as { error: string }).error).toMatch(/at most 10,000 characters/);
    expect(calls).toHaveLength(0);
  });

  it("uses the rules or a draft for an oversized description instead of cutting it", async () => {
    const w = await world();
    useOpenAI();
    const body = "The printer queue is stuck. ".repeat(2_000);
    await expect(w.as(() => classifyTicket("Printer", body))).resolves.toMatchObject({ source: "rules" });
    await expect(w.as(() => generateAnswer("Printer", body, hits))).resolves.toMatchObject({ model: TEMPLATE_MODEL, providerFailure: "too_large" });
    expect(calls).toHaveLength(0);
  });

  it("sends relevant excerpts of a long article", async () => {
    const w = await world();
    useOpenAI();
    const content = `${"Unrelated policy sentence. ".repeat(3_000)}To clear the printer queue open Settings and press Reset. ${"More filler. ".repeat(3_000)}`;
    await w.as(() => generateAnswer("Printer queue", "clear the printer queue", [{ article: { title: "Long", category: "IT", content }, score: 1 }] as unknown as SearchHit[]));
    const prompt = JSON.parse(modelCalls()[0].body).input as string;
    expect(prompt).toContain("To clear the printer queue open Settings and press Reset.");
    expect(prompt.length).toBeLessThan(6_000);
    expect(excerpt("short", "x")).toBe("short");
  });
});

describe("redaction before anything leaves", () => {
  const PRIVATE = [
    "Hunter2!pass", "482913", "sk-proj-abcdefghijklmnop1234", "ravi.kumar@example.com", "+91 98765 43210", "4111 1111 1111 1111",
    "GB82 WEST 1234 5698 7654 32", "123-45-6789", "ABCDE1234F", "s3cr3tquery", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
  ];
  const text = `password: ${PRIVATE[0]} otp is ${PRIVATE[1]} key ${PRIVATE[2]} mail ${PRIVATE[3]} phone ${PRIVATE[4]} card ${PRIVATE[5]} iban ${PRIVATE[6]} ssn ${PRIVATE[7]} pan ${PRIVATE[8]} https://x.test/a?token=${PRIVATE[9]} ${PRIVATE[10]}`;

  const providers: [string, () => void, () => Response][] = [
    ["openai", useOpenAI, () => openaiOk("ok")],
    ["anthropic", useClaude, () => claudeOk("ok")],
    ["groq", () => { vi.stubEnv("LLM_PROVIDER", "groq"); vi.stubEnv("GROQ_API_KEY", "k"); }, () => json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] })],
    ["gemini", () => { vi.stubEnv("LLM_PROVIDER", "gemini"); vi.stubEnv("GEMINI_API_KEY", "k"); }, () => json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] })],
    ["azure", useAzure, () => json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] })],
  ];

  it.each(providers)("%s receives none of it", async (_name, use, ok) => {
    const w = await world();
    use();
    reply = ok;
    await w.as(() => complete("s", text, "summary"));
    await w.as(() => generateAnswer("Help", text, hits));
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const secret of PRIVATE) expect(calls.map((c) => c.body).join("\n")).not.toContain(secret);
  });

  it("leaves ordinary technical text alone", () => {
    const plain = "Error 0x80070005 on build 10.0.26200 after the password reset, ticket INC-100234 at 14:05 on 2026-12-10.";
    expect(redact(plain)).toBe(plain);
  });

  it("keeps internal notes and names out of a summary prompt", async () => {
    const w = await world();
    useOpenAI();
    const note = (visibility: string, body: string) => ({ visibility, body, authorKind: "agent", authorName: "Priya Surname" }) as TicketMessageRow;
    await w.as(() => summarizeThread({ subject: "s", body: "b" } as TicketRow, [note("internal", "INTERNAL-NOTE-TEXT"), note("public", "PUBLIC-REPLY-TEXT")]));
    expect(calls[0].body).toContain("PUBLIC-REPLY-TEXT");
    expect(calls[0].body).not.toMatch(/INTERNAL-NOTE-TEXT|Priya/);
  });
});
