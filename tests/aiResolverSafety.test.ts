// End-to-end behaviour of the resolver, the agent review actions and KB
// visibility, offline: the model and embeddings are mocked and fetch is blocked.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const { mockAuth, llm } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  llm: { answer: "Open the portal and follow the steps in the article.", contexts: [] as string[], calls: 0 },
}));
vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/server/ai/llm", () => ({
  TEMPLATE_MODEL: "test-template",
  complete: async () => null,
  generateAnswer: async (_s: string, _b: string, hits: { article: { title: string; content: string } }[]) => {
    llm.calls++;
    llm.contexts.push(hits.map((h) => `${h.article.title}\n${h.article.content}`).join("\n"));
    return { answer: hits.length ? llm.answer : "ESCALATE: insufficient knowledge base coverage.", model: "test-model" };
  },
}));
// Articles sit at [1,0]; a query containing "score:X" has cosine X with them. Retrieval strength is therefore exact.
vi.mock("@/server/ai/embeddings", async (actual) => ({
  ...(await actual<typeof import("@/server/ai/embeddings")>()),
  embed: async (text: string) => {
    const m = /score:([0-9.]+)/.exec(text);
    const s = m ? Number(m[1]) : 1;
    return { vector: [s, Math.sqrt(Math.max(0, 1 - s * s))], model: "test-embed" };
  },
}));

import { POST as actions } from "@/app/api/v1/tickets/[id]/actions/route";
import { GET as ticketDetail } from "@/app/api/v1/tickets/[id]/route";
import { GET as ticketSummary } from "@/app/api/v1/tickets/[id]/summary/route";
import { GET as kbSearch } from "@/app/api/v1/kb/search/route";
import { PATCH as kbPatch } from "@/app/api/v1/kb/[id]/route";
import { POST as kbCreate } from "@/app/api/v1/kb/route";
import { runAiResolution } from "@/server/ai/resolver";
import { getStore } from "@/server/data";
import { createArticle } from "@/server/services/kbService";
import { createTicket, mutateTicket } from "@/server/services/ticketService";
import type { TicketRow } from "@/server/domain/models";

const REQUESTER = "req@safety.test";
const SECRET = "INTERNAL-ONLY-vault-path-ops-root";
let n = 0;
// The memory driver persists to the test data directory: use ids unique to this run, and remove what was made.
const RUN = Date.now().toString(36);
const tenants: string[] = [];

beforeAll(() => { vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("tests must stay offline"); })); });
afterAll(async () => {
  const store = await getStore();
  for (const tenantId of tenants) {
    for (const t of await store.tickets.list({ tenantId })) await store.tickets.remove(t.id);
    for (const a of await store.articles.list({ tenantId })) await store.articles.remove(a.id);
    for (const u of await store.users.list({ tenantId })) await store.users.remove(u.id);
    await store.tenants.remove(tenantId);
  }
});
afterEach(() => { vi.unstubAllEnvs(); llm.answer = "Open the portal and follow the steps in the article."; llm.contexts = []; });

const stamp = () => new Date().toISOString();

/** A fresh tenant with one agent, one requester, one public and (optionally) one internal article. */
async function world(options: { publicArticle?: boolean; internalArticle?: boolean } = {}) {
  const tenant = `tenant_safety_${RUN}_${++n}`;
  tenants.push(tenant);
  const store = await getStore();
  await store.tenants.create({ id: tenant, name: tenant, slug: tenant, isInternal: false, createdAt: stamp(), updatedAt: stamp() } as never);
  await store.users.create({ id: `${tenant}_agent`, tenantId: tenant, name: "Asha Agent", email: `agent@${tenant}.test`, role: "agent", active: true, createdAt: stamp(), updatedAt: stamp() } as never);
  const pub = options.publicArticle === false ? null : await createArticle(tenant, { title: "Public reset guide", content: "Open the portal and reset it.", category: "Access", isPublic: true });
  const internal = options.internalArticle ? await createArticle(tenant, { title: "Internal runbook", content: `Use ${SECRET}.`, category: "IT", isPublic: false }) : null;
  const asAgent = () => mockAuth.mockResolvedValue({ user: { id: `${tenant}_agent`, name: "Asha Agent", email: `agent@${tenant}.test`, role: "agent", tenantId: tenant } });
  const asRequester = (email = REQUESTER) => mockAuth.mockResolvedValue({ user: { id: `${tenant}_req`, name: "Ravi Requester", email, role: "requester", tenantId: tenant } });
  const ticket = (over: Partial<Parameters<typeof createTicket>[1]> = {}) =>
    createTicket(tenant, { subject: "Reset help score:0.9", body: "I need help", requesterEmail: REQUESTER, ...over });
  return { tenant, store, pub, internal, asAgent, asRequester, ticket };
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const act = async (id: string, body: Record<string, unknown>) => {
  const res = await actions(new Request(`http://safety.test/api/v1/tickets/${id}/actions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), params(id));
  return { status: res.status, json: (await res.json()) as { ok: boolean; error?: string; data?: TicketRow & { aiOutcome?: { status: string } } } };
};
type View = TicketRow & { resolution: null | { id: string; answer: string; decision: string; citations: { title: string; snippet: string }[]; review: { state: string; sendable: boolean } }; messages: { body: string; visibility: string; authorKind: string }[] };
const view = async (id: string) => {
  const res = await ticketDetail(new Request(`http://safety.test/api/v1/tickets/${id}`), params(id));
  const text = await res.text();
  return { status: res.status, text, data: (JSON.parse(text) as { data: View }).data };
};
const sent = async (id: string) => (await (await getStore()).messages.list({ ticketId: id })).filter((m) => m.visibility === "public" && m.authorKind !== "requester").map((m) => m.body);
const auditActions = async (id: string) => (await (await getStore()).audit.list({ ticketId: id })).map((a) => a);

describe("knowledge-base privacy", () => {
  it("uses only public articles of this tenant in the prompt and in citations", async () => {
    const other = await world({ internalArticle: false });
    await createArticle(other.tenant, { title: "Other tenant article", content: "OTHER-TENANT-TEXT", category: "IT", isPublic: true });
    const w = await world({ internalArticle: true });
    const t = await w.ticket();
    await runAiResolution(t.id);
    expect(llm.contexts.at(-1)).toContain("Public reset guide");
    expect(llm.contexts.at(-1)).not.toContain(SECRET);
    expect(llm.contexts.at(-1)).not.toContain("OTHER-TENANT-TEXT");
    const [resolution] = await w.store.resolutions.list({ ticketId: t.id });
    const citations = await w.store.citations.list({ resolutionId: resolution.id });
    expect(citations.map((c) => c.title)).toEqual(["Public reset guide"]);
    expect((await sent(t.id)).join()).not.toContain(SECRET);
  });

  it("escalates, sending nothing, when only internal documentation matches", async () => {
    const w = await world({ publicArticle: false, internalArticle: true });
    const t = await w.ticket();
    const run = await runAiResolution(t.id);
    expect(run?.outcome.status).toBe("escalated");
    expect(run?.ticket.status).toBe("escalated");
    expect(llm.contexts.at(-1)).toBe("");
    expect(await sent(t.id)).toEqual([]);
  });

  it("gives the agent the draft and sources, and the requester neither", async () => {
    const w = await world({ internalArticle: true });
    const t = await w.ticket({ subject: "Reset help score:0.3" });
    llm.answer = "DRAFT-TEXT: open the portal.";
    await runAiResolution(t.id);

    w.asAgent();
    const agent = await view(t.id);
    expect(agent.data.resolution?.answer).toBe("DRAFT-TEXT: open the portal.");
    expect(agent.data.resolution?.citations[0].title).toBe("Public reset guide");
    expect(agent.data.resolution?.review).toEqual({ state: "pending", sendable: true });

    w.asRequester();
    const mine = await view(t.id);
    expect(mine.status).toBe(200);
    expect(mine.data.subject).toBe(t.subject);
    expect(mine.data.resolution).toBeNull();
    for (const hidden of ["DRAFT-TEXT", "Public reset guide", "Open the portal and reset it.", SECRET]) expect(mine.text).not.toContain(hidden);

    const summary = await ticketSummary(new Request(`http://safety.test/api/v1/tickets/${t.id}/summary`), params(t.id));
    expect(await summary.text()).not.toContain("DRAFT-TEXT");
    w.asRequester("someone.else@safety.test");
    expect((await view(t.id)).status).toBe(404);
  });

  it("requester knowledge search never returns internal articles", async () => {
    const w = await world({ internalArticle: true });
    w.asRequester();
    const res = await kbSearch(new Request("http://safety.test/api/v1/kb/search?q=runbook"));
    const text = await res.text();
    expect(text).not.toContain("Internal runbook");
    expect(text).not.toContain(SECRET);
  });
});

describe("resolver decisions", () => {
  it.each([
    ["high", "0.9", "auto_resolved"],
    ["medium", "0.3", "pending_agent"],
    ["low", "0.1", "escalated"],
  ])("%s retrieval strength (%s) -> %s", async (_label, score, status) => {
    vi.stubEnv("AI_AUTO_SEND_ENABLED", "true"); // off by default; the thresholds are tested as if an operator had enabled it
    const w = await world();
    const t = await w.ticket({ subject: `Reset help score:${score}` });
    expect((await runAiResolution(t.id))?.ticket.status).toBe(status);
    expect((await sent(t.id)).length).toBe(status === "auto_resolved" ? 1 : 0);
  });

  it("follows a configured threshold, and an empty or invalid one never makes it more aggressive", async () => {
    const w = await world();
    const run = async (env?: string) => {
      vi.unstubAllEnvs();
      if (env !== undefined) vi.stubEnv("RESOLVE_AUTO_THRESHOLD", env);
      const t = await w.ticket({ subject: "Reset help score:0.1" });
      return (await runAiResolution(t.id))?.ticket.status;
    };
    expect(await run("")).toBe("escalated");
    expect(await run("   ")).toBe("escalated");
    for (const bad of ["abc", "-1", "5"]) {
      vi.stubEnv("RESOLVE_AUTO_THRESHOLD", bad);
      const t = await w.ticket(); // a perfect match
      expect((await runAiResolution(t.id))?.ticket.status, bad).toBe("pending_agent");
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["P1", { priority: "critical" as const }],
    ["P2 security", { priority: "high" as const, body: "I clicked a phishing link" }],
    ["P3 security", { priority: "medium" as const, body: "There is malware on my laptop" }],
    ["P4 security", { priority: "low" as const, body: "My account was hacked" }],
    ["change request", { type: "change" as const, typeDetails: { risk: "low", impact: "low", implementationPlan: "x", rollbackPlan: "y", maintenanceStart: "2026-12-20T10:00:00Z", maintenanceEnd: "2026-12-20T11:00:00Z" } as never }],
  ])("never auto-resolves a %s ticket", async (_label, over) => {
    const w = await world();
    const t = await w.ticket(over);
    const run = await runAiResolution(t.id);
    expect(run?.ticket.status).toBe("pending_agent");
    expect(run?.ticket.priority).toBe(t.priority); // priority is not changed to express the concern
    expect(await sent(t.id)).toEqual([]);
  });

  it("detects a security concern added later in the conversation", async () => {
    const w = await world();
    const t = await w.ticket();
    await w.store.messages.create({ id: `m_${t.id}`, ticketId: t.id, authorKind: "requester", authorName: "R", visibility: "public", body: "Also I think my password was stolen", createdAt: stamp() });
    expect((await runAiResolution(t.id))?.ticket.status).toBe("pending_agent");
  });

  it("leaves an approval-held ticket completely unchanged, including through run_ai", async () => {
    const w = await world();
    const t = await w.ticket({ type: "service_request" });
    await w.store.approvals.create({ id: `apr_${t.id}`, ticketId: t.id, changeId: null, approverId: null, approverName: "Manager", state: "pending", comment: null, decidedAt: null, createdAt: stamp() });
    await mutateTicket(t.id, { status: "pending" });
    const calls = llm.calls;
    w.asAgent();
    const res = await act(t.id, { action: "run_ai" });
    expect(res.status).toBe(200);
    expect(res.json.data?.aiOutcome?.status).toBe("skipped");
    expect(res.json.data?.status).toBe("pending");
    expect(llm.calls).toBe(calls);
    expect(await sent(t.id)).toEqual([]);
    expect(await w.store.resolutions.list({ ticketId: t.id })).toEqual([]);
    expect((await w.store.approvals.list({ ticketId: t.id }))[0].state).toBe("pending");
  });

  it("does not act on an on-hold ticket, and keeps an escalated ticket escalated", async () => {
    const w = await world();
    const held = await w.ticket();
    await mutateTicket(held.id, { status: "pending" });
    expect((await runAiResolution(held.id))?.outcome.status).toBe("skipped");

    const escalated = await w.ticket();
    await mutateTicket(escalated.id, { status: "escalated" });
    const run = await runAiResolution(escalated.id);
    expect(run?.ticket.status).toBe("escalated");
    expect(run?.outcome.status).toBe("drafted");
    expect(await sent(escalated.id)).toEqual([]);
  });

  it("only drafts for a workflow ticket and leaves its queue state alone", async () => {
    const w = await world();
    const t = await w.ticket();
    await w.store.tickets.update(t.id, { workflow: { phase: "service_desk", queuedAt: stamp(), visitId: "v" } as never });
    const run = await runAiResolution(t.id);
    expect(run?.outcome.status).toBe("drafted");
    expect(run?.ticket.status).toBe("open");
    expect(await sent(t.id)).toEqual([]);
    // Not yet accepted by an agent: the draft can be read and rejected, not sent.
    w.asAgent();
    const draft = (await view(t.id)).data.resolution!;
    expect(draft.review.sendable).toBe(false);
    expect((await act(t.id, { action: "accept_suggestion", resolutionId: draft.id, reply: "Some reply text" })).status).toBe(409);
    expect(await sent(t.id)).toEqual([]);
  });

  it.each([
    ["an escalation instruction", "ESCALATE: insufficient knowledge base coverage."],
    ["a password request", "Please send me your password to finish."],
    ["an MFA code request", "Reply with your MFA code."],
    ["an empty answer", "   "],
  ])("withholds %s even on a perfect match", async (_label, answer) => {
    const w = await world();
    llm.answer = answer;
    const t = await w.ticket();
    expect((await runAiResolution(t.id))?.ticket.status).toBe("escalated");
    expect(await sent(t.id)).toEqual([]);
    w.asAgent();
    const [resolution] = await w.store.resolutions.list({ ticketId: t.id });
    const accept = await act(t.id, { action: "accept_suggestion", resolutionId: resolution.id, reply: answer.trim() || "x" });
    expect(accept.status).toBe(409); // an escalation is not a suggestion
    expect(await sent(t.id)).toEqual([]);
  });
});

describe("agent review of a draft", () => {
  async function drafted() {
    const w = await world();
    const t = await w.ticket({ subject: "Reset help score:0.3" });
    llm.answer = "Original AI draft text.";
    await runAiResolution(t.id);
    const [resolution] = await w.store.resolutions.list({ ticketId: t.id });
    return { w, t, resolution };
  }

  it("sends exactly the edited text the agent submits, once, and audits it without storing the text", async () => {
    const { w, t, resolution } = await drafted();
    w.asAgent();
    const reply = "Hello Ravi,\n\nUse the self-service portal — EDITED by the agent.";
    const res = await act(t.id, { action: "accept_suggestion", resolutionId: resolution.id, reply });
    expect(res.status).toBe(200);
    expect(res.json.data?.status).toBe("resolved");
    expect(await sent(t.id)).toEqual([reply]);

    const accepted = (await auditActions(t.id)).find((a) => a.action === "ticket.suggestion.accepted");
    expect(accepted?.actor).toBe("agent:Asha Agent");
    expect(accepted?.payload).toMatchObject({ resolutionId: resolution.id, edited: true, sent: true, finalAction: "resolved" });
    expect(JSON.stringify(accepted?.payload)).not.toContain("EDITED");

    expect((await act(t.id, { action: "accept_suggestion", resolutionId: resolution.id, reply })).status).toBe(409);
    expect(await sent(t.id)).toEqual([reply]);
  });

  it("records an unedited approval as unedited", async () => {
    const { w, t, resolution } = await drafted();
    w.asAgent();
    await act(t.id, { action: "accept_suggestion", resolutionId: resolution.id, reply: resolution.answer });
    expect((await auditActions(t.id)).find((a) => a.action === "ticket.suggestion.accepted")?.payload).toMatchObject({ edited: false });
    expect(await sent(t.id)).toEqual(["Original AI draft text."]);
  });

  it("two simultaneous approvals send one reply", async () => {
    const { w, t, resolution } = await drafted();
    w.asAgent();
    const both = await Promise.all([1, 2].map(() => act(t.id, { action: "accept_suggestion", resolutionId: resolution.id, reply: "Only once please." })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await sent(t.id)).toEqual(["Only once please."]);
  });

  it.each([
    ["no reply", {}, 400],
    ["a blank reply", { reply: "   " }, 400],
    ["an escalation line", { reply: "ESCALATE: insufficient knowledge base coverage." }, 422],
    ["a request for a password", { reply: "Please email me your password." }, 422],
  ])("refuses to send %s", async (_label, extra, status) => {
    const { w, t, resolution } = await drafted();
    w.asAgent();
    expect((await act(t.id, { action: "accept_suggestion", resolutionId: resolution.id, ...extra })).status).toBe(status);
    expect(await sent(t.id)).toEqual([]);
    expect((await view(t.id)).data.resolution?.review.state).toBe("pending"); // still reviewable
  });

  it("refuses a stale draft id, and a draft whose article has since become internal", async () => {
    const { w, t, resolution } = await drafted();
    w.asAgent();
    expect((await act(t.id, { action: "accept_suggestion", resolutionId: "res_old", reply: "text here" })).status).toBe(409);
    await w.store.articles.update(w.pub!.id, { isPublic: false });
    expect((await view(t.id)).data.resolution?.review.sendable).toBe(false);
    expect((await act(t.id, { action: "accept_suggestion", resolutionId: resolution.id, reply: "text here" })).status).toBe(409);
    expect(await sent(t.id)).toEqual([]);
  });

  it("rejection sends nothing, returns the ticket to the open queue, blocks later sending and is audited", async () => {
    const { w, t, resolution } = await drafted();
    w.asAgent();
    const res = await act(t.id, { action: "reject_suggestion", resolutionId: resolution.id });
    expect(res.status).toBe(200);
    expect(res.json.data?.status).toBe("open");
    expect(await sent(t.id)).toEqual([]);
    expect((await view(t.id)).data.resolution?.review.state).toBe("none");
    expect((await act(t.id, { action: "accept_suggestion", resolutionId: resolution.id, reply: resolution.answer })).status).toBe(409);
    expect((await auditActions(t.id)).find((a) => a.action === "ticket.suggestion.rejected")?.payload).toMatchObject({ resolutionId: resolution.id, sent: false });

    // A later run (even a perfect match) drafts only: a person already said no once.
    await w.store.tickets.update(t.id, { subject: "Reset help score:0.9" });
    expect((await runAiResolution(t.id))?.ticket.status).toBe("pending_agent");
    expect(await sent(t.id)).toEqual([]);
  });

  it("only staff of the same organization may approve or reject", async () => {
    const { w, t, resolution } = await drafted();
    const body = { resolutionId: resolution.id, reply: "text here" };
    w.asRequester();
    expect((await act(t.id, { action: "accept_suggestion", ...body })).status).toBe(403);
    expect((await act(t.id, { action: "reject_suggestion", resolutionId: resolution.id })).status).toBe(403);
    const outsider = await world();
    outsider.asAgent();
    expect((await act(t.id, { action: "accept_suggestion", ...body })).status).toBe(404);
    expect((await act(t.id, { action: "reject_suggestion", resolutionId: resolution.id })).status).toBe(404);
    expect(await sent(t.id)).toEqual([]);
  });
});

describe("knowledge-base visibility on edit", () => {
  const patch = (id: string, body: unknown) => kbPatch(new Request(`http://safety.test/api/v1/kb/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), params(id));

  it("keeps an internal article internal through ordinary edits", async () => {
    const w = await world({ internalArticle: true });
    w.asAgent();
    const res = await patch(w.internal!.id, { title: "Renamed", content: "New content", category: "Software", tags: ["a"] });
    expect(res.status).toBe(200);
    expect((await w.store.articles.get(w.internal!.id))?.isPublic).toBe(false);
  });

  it("changes visibility only when staff ask for it explicitly", async () => {
    const w = await world({ internalArticle: true });
    w.asRequester();
    expect((await patch(w.internal!.id, { isPublic: true })).status).toBe(403);
    w.asAgent();
    expect((await patch(w.internal!.id, { isPublic: "false" })).status).toBe(400);
    expect((await w.store.articles.get(w.internal!.id))?.isPublic).toBe(false);
    expect((await patch(w.internal!.id, { isPublic: true })).status).toBe(200);
    expect((await w.store.articles.get(w.internal!.id))?.isPublic).toBe(true);
  });

  it("rejects a non-boolean visibility on create", async () => {
    const w = await world();
    w.asAgent();
    const res = await kbCreate(new Request("http://safety.test/api/v1/kb", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "T", content: "C", category: "IT", isPublic: "false" }) }));
    expect(res.status).toBe(400);
  });
});
