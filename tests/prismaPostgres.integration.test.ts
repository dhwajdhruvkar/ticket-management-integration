// Runs the REAL PrismaStore (real Prisma client, real migrations) against a
// PostgreSQL engine and checks it against the MemoryStore on the same data.
//
// Needs PGLITE_DIR: a directory with @electric-sql/pglite, pglite-socket and
// pglite-pgvector installed (none are project dependencies). Without it the
// suite is skipped; it is never run against a hosted database.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaStore } from "@/server/data/prismaStore";
import { MemoryStore } from "@/server/data/memoryStore";
import type { TicketSearchSpec } from "@/server/data/store";
import { ticketSearchQueries } from "@/server/data/ticketSql";
import { TICKET_VIEW_RULES, type TicketViewId } from "@/lib/ticketViews";
import { slaStateOf, type TicketFilters } from "@/lib/ticketFilters";
import { getWorkflowAlerts } from "@/server/services/workflowBoard";
import { defaultWorkflowSettings } from "@/shared/workflow";
import type { TicketRow, UserRow } from "@/server/domain/models";
import { buildFixture } from "./helpers/ticketFixture";
import { acceptSuggestion, runAiResolution } from "@/server/ai/resolver";
import { acquireAiPermit, asAiChannel } from "@/server/ai/gate";
import { acquireLease } from "@/server/data/lease";
import { createTicket } from "@/server/services/ticketService";
import { createArticle } from "@/server/services/kbService";
import { config } from "@/server/config";

const DIR = process.env.PGLITE_DIR;
const PORT = 54331;
const STAMP = "2026-09-30T09:00:00.000Z";

async function importFrom(pkg: string, file: string) {
  return import(pathToFileURL(path.join(DIR!, "node_modules", pkg, file)).href);
}

describe.skipIf(!DIR)("PrismaStore on real PostgreSQL vs MemoryStore", () => {
  let prisma: PrismaClient;
  let pg: PrismaStore;
  let mem: MemoryStore;
  let stop: () => Promise<void>;
  let fixtureNow: Date;

  beforeAll(async () => {
    const { PGlite } = await importFrom("@electric-sql/pglite", "dist/index.js");
    const { vector } = await importFrom("@electric-sql/pglite-pgvector", "dist/index.js");
    const { pgcrypto } = await importFrom("@electric-sql/pglite", "dist/contrib/pgcrypto.js");
    const { PGLiteSocketServer } = await importFrom("@electric-sql/pglite-socket", "dist/index.js");
    const db = await PGlite.create({ extensions: { vector, pgcrypto } });
    const migrations = path.join(process.cwd(), "prisma/migrations");
    for (const m of fs.readdirSync(migrations).sort()) {
      const file = path.join(migrations, m, "migration.sql");
      if (fs.existsSync(file)) await db.exec(fs.readFileSync(file, "utf8"));
    }
    const server = new PGLiteSocketServer({ db, port: PORT, host: "127.0.0.1" });
    await server.start();
    prisma = new PrismaClient({ datasources: { db: { url: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres?connection_limit=1&sslmode=disable` } } });
    pg = new PrismaStore(prisma);
    mem = new MemoryStore(false);
    stop = async () => { await prisma.$disconnect(); await server.stop(); await db.close(); };

    // Same tenants/users/groups in both stores.
    for (const store of [pg, mem]) {
      for (const id of ["org", "other"]) await store.tenants.create({ id, name: id, slug: id, isInternal: false, createdAt: STAMP, updatedAt: STAMP, workflowSettings: id === "org" ? { ...defaultWorkflowSettings(), enabled: true } : undefined } as never);
      for (const [id, role] of [["u1", "agent"], ["u2", "agent"], ["admin", "tenant_admin"], ["mgr", "manager"], ["solo", "agent"]]) {
        await store.users.create({ id, tenantId: "org", name: id, email: `${id}@example.test`, role, active: true, createdAt: STAMP, updatedAt: STAMP } as UserRow);
      }
      for (const [id, memberIds] of [["g1", ["u1"]], ["g2", ["u2"]]] as const) await store.groups.create({ id, tenantId: "org", name: id, memberIds: [...memberIds], categories: [], createdAt: STAMP, updatedAt: STAMP });
    }
    fixtureNow = new Date();
    // A foreign-keyed '' assignee cannot exist in PostgreSQL, so normalise it away in both stores.
    const rows = buildFixture(fixtureNow).map((t) => ({ ...t, assigneeId: t.assigneeId || null, body: "b", tenantId: t.tenantId === "other" ? "other" : "org" }));
    for (const t of rows) {
      const { workflow, ...rest } = t;
      await prisma.ticket.create({ data: { ...rest, workflow: workflow ?? Prisma.DbNull } as never });
      await mem.tickets.create(t as TicketRow);
    }
    // A JSON-null workflow (distinct from SQL NULL) in Postgres; plain null in memory.
    const jn = { ...rows[1], id: "jsonnull", reference: "NL-JSONNULL", tenantId: "org", deletedAt: null, status: "open", workflow: null };
    await prisma.ticket.create({ data: { ...jn, workflow: Prisma.JsonNull } as never });
    await mem.tickets.create(jn as unknown as TicketRow);
  }, 120_000);

  afterAll(async () => { await stop?.(); });

  const FILTERS: TicketFilters[] = [
    {}, { priority: "high" }, { groupId: "g1" }, { assigneeId: "unassigned" }, { assigneeId: "u1" }, { category: "IT" }, { assigned: true },
    { phase: "department" }, { escalated: true }, { overdue: true }, { slaState: "breached" }, { slaState: "at_risk" },
    { slaState: "on_track" }, { slaState: "paused" }, { slaState: "met" }, { category: "Network", overdue: true, assigned: true },
  ];

  async function expectSame(spec: TicketSearchSpec, label: string) {
    const [a, b] = [await pg.searchTickets("org", spec), await mem.searchTickets("org", spec)];
    expect(a.data.map((t) => t.id), label).toEqual(b.data.map((t) => t.id));
    expect(a.total, label).toBe(b.total);
    expect(a.counts, label).toEqual(b.counts);
    return a;
  }

  it("matches the MemoryStore for every view x filter x search through the real Prisma client", async () => {
    let nonEmpty = 0;
    for (const view of Object.keys(TICKET_VIEW_RULES) as TicketViewId[]) {
      for (const filters of FILTERS) {
        for (const q of [undefined, "vpn", "B@X.COM", "nl-1002", "50%", "slower_login", "zzz-none"]) {
          const res = await expectSame({ scope: {}, meId: "u1", view, filters, q, skip: 0, take: 1000 }, JSON.stringify({ view, filters, q }));
          if (res.total > 0) nonEmpty++;
        }
      }
    }
    expect(nonEmpty).toBeGreaterThan(100); // not vacuous
  }, 120_000);

  it("pages consistently, honours scope, excludes deleted and foreign tickets, omits body", async () => {
    const seen: string[] = [];
    for (let skip = 0; ; skip += 7) {
      const page = await pg.searchTickets("org", { scope: {}, meId: "u1", view: "all", filters: {}, skip, take: 7 });
      if (!page.data.length) break;
      seen.push(...page.data.map((t) => t.id));
      expect(page.data.every((t) => t.tenantId === "org" && !t.deletedAt)).toBe(true);
      expect(page.data.every((t) => !("body" in t))).toBe(true);
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength((await pg.searchTickets("org", { scope: {}, meId: "u1", view: "all", filters: {}, skip: 0, take: 1 })).total);
    for (const scope of [{ requesterEmail: "a@x.com" }, { assigneeId: null }, { status: "open" as const }, { assignmentGroupId: "g1" }, { status: "bogus" as never }]) {
      await expectSame({ scope, meId: "u1", view: "all_unsolved", filters: {}, skip: 0, take: 100 }, JSON.stringify(scope));
    }
    expect((await pg.searchTickets("org", { scope: {}, meId: "u1", view: "all", filters: {}, skip: 10_000, take: 10 })).data).toEqual([]);
  });

  it("is unaffected by SQL-injection attempts in search, filters and scope", async () => {
    const before = await prisma.ticket.count();
    const evil = [`'; DROP TABLE "Ticket"; --`, `" OR 1=1 --`, "%", "_", "\\", `x') OR ('1'='1`, "\u0000", "Robert'); DELETE FROM \"Ticket\";--"];
    for (const text of evil) {
      const spec: TicketSearchSpec = { scope: { requesterEmail: text }, meId: text, view: "all", filters: { priority: text, groupId: text, assigneeId: text, category: text, phase: text }, q: text, skip: 0, take: 10 };
      const res = await pg.searchTickets("org", { ...spec, scope: {}, meId: "u1" }).catch((e) => e as Error);
      // NUL bytes are rejected by PostgreSQL itself; anything else must simply match nothing.
      if (res instanceof Error) expect(text).toBe("\u0000");
      else expect(res.total).toBe(0);
      for (const f of [{ q: text }, { filters: { phase: text } }, { filters: { priority: text } }, { scope: { status: text as never } }]) {
        const r = await pg.searchTickets("org", { scope: {}, meId: "u1", view: "all", filters: {}, skip: 0, take: 10, ...f }).catch((e) => e as Error);
        if (r instanceof Error) continue;
        // "%", "_" and "\\" appear literally in some fixture subjects; they must match exactly those rows (no wildcard behaviour), same as the JS rules.
        const m = await mem.searchTickets("org", { scope: {}, meId: "u1", view: "all", filters: {}, skip: 0, take: 10, ...f });
        expect(r.total, JSON.stringify(f)).toBe(m.total);
        if (!["%", "_", "\\"].includes(text)) expect(r.total, JSON.stringify(f)).toBe(0);
      }
    }
    expect(await prisma.ticket.count()).toBe(before);
  });

  it("gives the same answers under a non-UTC session time zone", async () => {
    await prisma.$executeRawUnsafe(`SET TIME ZONE 'Asia/Kolkata'`);
    try {
      for (const filters of [{ slaState: "breached" as const }, { slaState: "at_risk" as const }, { overdue: true }, { slaState: "met" as const }]) {
        await expectSame({ scope: {}, meId: "u1", view: "all", filters, skip: 0, take: 1000 }, `tz ${JSON.stringify(filters)}`);
      }
    } finally { await prisma.$executeRawUnsafe(`SET TIME ZONE 'UTC'`); }
  });

  it("evaluates SLA at-risk / breached boundaries exactly like slaStateOf (millisecond precision)", async () => {
    const at = new Date("2027-01-01T00:00:00.000Z");
    const created = at.getTime() - 800_000; // 1,000,000 ms lifetime -> 80% elapsed exactly at `at`
    const mk = (id: string, createdMs: number, dueMs: number, extra: Partial<TicketRow> = {}) => ({
      id, reference: `NL-B-${id}`, tenantId: "boundary", subject: id, body: "b", requesterEmail: "b@x.com", status: "open", priority: "low", category: "IT", type: "incident",
      createdAt: new Date(createdMs).toISOString(), updatedAt: new Date(createdMs).toISOString(), dueResponseAt: new Date(dueMs).toISOString(), slaPausedMins: 0, workflowVersion: 0, ...extra,
    });
    await prisma.tenant.create({ data: { id: "boundary", name: "b", slug: "boundary", isInternal: false } as never });
    const cases = [
      mk("exact80", created, created + 1_000_000),
      mk("just-under80", created + 1, created + 1_000_001), // elapsed 799,999 / 1,000,000
      mk("just-over80", created - 1, created + 999_999),
      mk("due-equals-now", created - 100, at.getTime()),
      mk("due-1ms-ago", created - 100, at.getTime() - 1),
      mk("due-1ms-ahead", created - 100, at.getTime() + 1),
      mk("zero-window", at.getTime(), at.getTime()),
      mk("due-before-created", at.getTime() + 5, at.getTime()),
      mk("paused", created, at.getTime() - 5, { slaPausedAt: new Date(created).toISOString() }),
      mk("responded-uses-resolve-due", created, at.getTime() + 9_999_999, { firstRespondedAt: new Date(created + 10).toISOString(), dueResolveAt: new Date(at.getTime() - 1).toISOString() }),
    ];
    for (const c of cases) await prisma.ticket.create({ data: c as never });
    for (const state of ["on_track", "at_risk", "breached", "paused", "met"] as const) {
      const q = ticketSearchQueries("boundary", { scope: {}, meId: "x", view: "all", filters: { slaState: state }, skip: 0, take: 100 }, at);
      const got = ((await prisma.$queryRaw(q.rows)) as { id: string }[]).map((r) => r.id).sort();
      const want = cases.filter((c) => slaStateOf(c as unknown as TicketRow, at.getTime()) === state).map((c) => c.id).sort();
      expect(got, state).toEqual(want);
    }
  });

  it("recentResolvedTickets returns the same newest-first, limited rows as the MemoryStore (projection honoured)", async () => {
    for (const take of [3, 10, 1000]) {
      const [a, b] = [await pg.recentResolvedTickets("org", take, ["id", "tenantId", "resolvedAt", "deletedAt"]), await mem.recentResolvedTickets("org", take)];
      expect(a.map((t) => t.id), String(take)).toEqual(b.map((t) => t.id));
      expect(a.every((t) => t.tenantId === "org" && !t.deletedAt && !!t.resolvedAt)).toBe(true);
    }
    expect(Object.keys((await pg.recentResolvedTickets("org", 1, ["id", "resolvedAt"]))[0]).sort()).toEqual(["id", "resolvedAt"]);
  });

  it("workflowAlertTickets matches the MemoryStore, incl. SQL NULL vs JSON null workflow", async () => {
    for (const visibleTo of [null, { userId: "u1", groupIds: ["g1"] }, { userId: "u2", groupIds: [] }, { userId: "nobody", groupIds: ["g2", "g1"] }]) {
      const [a, b] = [await pg.workflowAlertTickets("org", visibleTo), await mem.workflowAlertTickets("org", visibleTo)];
      // Same set AND same order on both stores (ids in byte order).
      expect(a.tickets.map((t) => t.id), JSON.stringify(visibleTo)).toEqual(b.tickets.map((t) => t.id));
      expect(a.workflowCount).toBe(b.workflowCount);
    }
    const all = await pg.workflowAlertTickets("org", null);
    expect(all.tickets.some((t) => t.id === "jsonnull")).toBe(false);
    expect(all.tickets.every((t) => t.tenantId === "org" && !t.deletedAt && !["closed", "cancelled"].includes(t.status))).toBe(true);
    expect(Object.keys(all.tickets[0]).sort()).toEqual(["assigneeId", "assignmentGroupId", "deletedAt", "dueResolveAt", "id", "priority", "reference", "slaPausedAt", "slaPausedMins", "status", "subject", "tenantId", "workflow"]);
    expect((await pg.workflowAlertTickets("other", null)).tickets.every((t) => t.tenantId === "other")).toBe(true);
  });

  it("requesterTickets matches the MemoryStore for every bucket, sort, search and page (order, totals, counts)", async () => {
    const emails = [...new Set((await mem.tickets.list({ tenantId: "org" })).map((t) => t.requesterEmail))];
    expect(emails.length).toBeGreaterThan(0);
    for (const email of emails.slice(0, 3)) {
      for (const bucket of ["all", "open", "waiting", "resolved", "escalated", "closed"] as const) {
        for (const sort of ["recent", "oldest", "priority"] as const) {
          for (const q of [undefined, "a", "%", "_", "it"]) {
            for (const [skip, take] of [[0, 5], [3, 4]]) {
              const spec = { bucket, sort, q, skip, take };
              const [a, b] = [await pg.requesterTickets("org", email, spec), await mem.requesterTickets("org", email, spec)];
              const label = JSON.stringify({ email, ...spec });
              expect(a.data.map((t) => t.id), label).toEqual(b.data.map((t) => t.id));
              expect(a.total, label).toBe(b.total);
              expect(a.counts, label).toEqual(b.counts);
            }
          }
        }
      }
    }
    expect((await pg.requesterTickets("other", emails[0], { bucket: "all", sort: "recent", skip: 0, take: 5 })).data.every((t) => t.tenantId === "other")).toBe(true);
  });

  it("requester email matching is case-insensitive and identical on both stores, tenant-scoped", async () => {
    const base = (await mem.tickets.list({ tenantId: "org" }, { take: 1 }))[0];
    const mk = (id: string, email: string, tenantId = "org", status = "open") => ({ ...base, id, reference: `CI-${id}`, requesterEmail: email, tenantId, status, deletedAt: null, workflow: null, assigneeId: null, assignmentGroupId: null, resolvedAt: null, resolvedById: null });
    for (const t of [
      mk("ci1", "Case.Owner@Example.com"), mk("ci2", "case.owner@example.com", "org", "resolved"), mk("ci3", "CASE.OWNER@EXAMPLE.COM", "org", "pending"),
      mk("ci4", "someone.else@example.com"), mk("ci5", "case.owner@example.com", "other"),
    ]) {
      await prisma.ticket.create({ data: { ...t, workflow: Prisma.DbNull } as never });
      await mem.tickets.create(t as unknown as TicketRow);
    }
    for (const asked of ["case.owner@example.com", "Case.Owner@Example.com", "  CASE.OWNER@example.com "]) {
      for (const bucket of ["all", "open", "waiting", "resolved"] as const) {
        const spec = { bucket, sort: "recent" as const, skip: 0, take: 10 };
        const [a, b] = [await pg.requesterTickets("org", asked, spec), await mem.requesterTickets("org", asked, spec)];
        expect(a.data.map((t) => t.id).sort(), `${asked}/${bucket}`).toEqual(b.data.map((t) => t.id).sort());
        expect(a.counts).toEqual(b.counts);
        expect(a.total).toBe(b.total);
      }
    }
    const all = await pg.requesterTickets("org", "CASE.owner@example.com", { bucket: "all", sort: "recent", skip: 0, take: 10 });
    expect(all.data.map((t) => t.id).sort()).toEqual(["ci1", "ci2", "ci3"]); // legacy mixed case included; ci4 and the other tenant's ci5 are not
    expect(all.counts).toMatchObject({ all: 3, open: 1, waiting: 1, resolved: 1 });
    // The Collection and explorer paths use the same rule.
    const where = { tenantId: "org", requesterEmail: "Case.Owner@example.com" } as Partial<TicketRow>;
    expect((await pg.tickets.list(where)).map((t) => t.id).sort()).toEqual(["ci1", "ci2", "ci3"]);
    expect((await mem.tickets.list(where)).map((t) => t.id).sort()).toEqual(["ci1", "ci2", "ci3"]);
    expect(await pg.tickets.count(where)).toBe(3);
    expect(await mem.tickets.count(where)).toBe(3);
    const spec: TicketSearchSpec = { scope: { requesterEmail: "CASE.OWNER@example.com" }, meId: "u1", view: "all", filters: {}, skip: 0, take: 10 };
    const [x, y] = [await pg.searchTickets("org", spec), await mem.searchTickets("org", spec)];
    expect(x.data.map((t) => t.id).sort()).toEqual(y.data.map((t) => t.id).sort());
    expect(x.total).toBe(3);
  });

  it("an AI draft can be claimed exactly once (resolutions.updateIf compare-and-set)", async () => {
    const ticketId = (await mem.tickets.list({ tenantId: "org" }, { take: 1 }))[0].id;
    for (const store of [pg, mem]) {
      await store.resolutions.create({ id: "res_claim", ticketId, answer: "a", confidence: 0.6, decision: "suggest", reasoning: "r", model: "m", embeddingModel: "e", latencyMs: 1, createdAt: STAMP });
      const expected = { decision: "suggest" as const, reasoning: "r" };
      expect(await store.resolutions.updateIf("res_claim", expected, { reasoning: "r approved" })).toBeTruthy();
      expect(await store.resolutions.updateIf("res_claim", expected, { decision: "escalate" })).toBeFalsy();
      await store.resolutions.remove("res_claim");
    }
  });

  it("activeWorkloads (grouped in SQL) matches the MemoryStore, incl. unaccepted workflow tickets and JSON null", async () => {
    const [a, b] = [await pg.activeWorkloads("org"), await mem.activeWorkloads("org")];
    expect(a).toEqual(b);
    expect(Object.keys(a).length).toBeGreaterThan(0);
    expect(await pg.activeWorkloads("nobody")).toEqual({});
    const rows = (await pg.workflowAlertTickets("org", null, ["id", "body", "workflow"])).tickets;
    expect(Object.keys(rows[0]).sort()).toEqual(["body", "id", "workflow"]); // board projection honoured
  });

  it("getWorkflowAlerts returns identical output on PrismaStore and MemoryStore for every role", async () => {
    // bucketHealth() needs queuedAt, so give every workflow ticket a well-formed workflow with varied ages.
    let n = 0;
    for (const t of await mem.tickets.list({ tenantId: "org" })) {
      if (!t.workflow) continue;
      const workflow = { ...t.workflow, visitId: "v", queuedAt: new Date(fixtureNow.getTime() - (1 + (n++ % 14)) * 60_000).toISOString(), queuedPauseMins: 0 };
      await prisma.ticket.update({ where: { id: t.id }, data: { workflow } as never });
      await mem.tickets.update(t.id, { workflow });
    }
    const g = globalThis as unknown as { __netlinkStore?: Promise<unknown> };
    try {
      for (const id of ["admin", "mgr", "u1", "u2", "solo"]) {
        g.__netlinkStore = Promise.resolve(pg);
        const fromPg = await getWorkflowAlerts("org", { id } as never);
        g.__netlinkStore = Promise.resolve(mem);
        const fromMem = await getWorkflowAlerts("org", { id } as never);
        // R2: alert order is now deterministic (severity, due date, id), so the two stores agree exactly, including order.
        expect(fromPg, id).toEqual(fromMem);
        if (id === "admin") expect(new Set(fromMem.alerts.map((a) => a.level)).size).toBeGreaterThan(1); // several severities exercised
      }
    } finally { delete g.__netlinkStore; }
  });


  describe("AI safety claims on PostgreSQL (simultaneous requests)", () => {
    const g = globalThis as unknown as { __netlinkStore?: Promise<unknown> };
    const agent = { id: "ai_agent", name: "Asha Agent" };
    const demoMode = config.demoMode;
    let modelCalls = 0;

    beforeAll(async () => {
      g.__netlinkStore = Promise.resolve(pg);
      Object.assign(config, { demoMode: false });
      await pg.tenants.create({ id: "ai", name: "ai", slug: "ai", isInternal: false, createdAt: STAMP, updatedAt: STAMP } as never);
      await pg.users.create({ id: agent.id, tenantId: "ai", name: agent.name, email: "agent@ai.test", role: "agent", active: true, createdAt: STAMP, updatedAt: STAMP } as UserRow);
      const text = "Reset the office printer queue from the settings page";
      await createArticle("ai", { title: text, content: text, category: "Hardware", isPublic: true });
      vi.stubEnv("LLM_PROVIDER", "openai");
      vi.stubEnv("OPENAI_API_KEY", "sk-test-not-real");
      vi.stubEnv("OPENAI_MODEL", "gpt-test");
      vi.stubEnv("AI_ENABLED_TENANTS", "ai");
      vi.stubEnv("AI_AUTO_SEND_ENABLED", "true");
      vi.stubGlobal("fetch", vi.fn(async () => {
        modelCalls++;
        return new Response(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Open settings and reset the queue [1]." }] }] }), { headers: { "content-type": "application/json" } });
      }));
    });
    afterAll(() => { Object.assign(config, { demoMode }); vi.unstubAllEnvs(); vi.unstubAllGlobals(); delete g.__netlinkStore; });

    const ticket = () => createTicket("ai", { subject: "Reset the office printer queue", body: "Reset the office printer queue from the settings page", requesterEmail: "req@ai.test" });
    const replies = async (ticketId: string) => (await pg.messages.list({ ticketId })).filter((m) => m.visibility === "public" && m.authorKind !== "requester");

    it("only one of many simultaneous claims wins", async () => {
      const claims = await Promise.all(Array.from({ length: 6 }, () => acquireLease("pg-claim")));
      expect(claims.filter(Boolean)).toHaveLength(1);
      await claims.find(Boolean)!();
      expect(await acquireLease("pg-claim")).toBeTruthy();
    });

    it("simultaneous AI runs call the model once and send once", async () => {
      const t = await ticket();
      modelCalls = 0;
      await asAiChannel("ai", "test", () => Promise.all([runAiResolution(t.id), runAiResolution(t.id), runAiResolution(t.id)]));
      expect(modelCalls).toBe(1);
      expect(await replies(t.id)).toHaveLength(1);
    });

    it("simultaneous approvals produce exactly one public reply", async () => {
      const t = await ticket();
      await pg.resolutions.create({ id: "res_pg_send", ticketId: t.id, answer: "Reset the queue from settings.", confidence: 0.6, decision: "suggest", reasoning: "r", model: "m", embeddingModel: "e", latencyMs: 1, createdAt: STAMP });
      const attempts = await Promise.allSettled(Array.from({ length: 4 }, () => acceptSuggestion(t.id, agent, "res_pg_send", "Reset the queue from settings.")));
      expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
      expect(await replies(t.id)).toHaveLength(1);
    });

    it("simultaneous requests cannot exceed the daily limit", async () => {
      vi.stubEnv("AI_TENANT_DAILY_REQUESTS", "5");
      vi.stubEnv("AI_USER_REQUESTS_PER_MINUTE", "100");
      vi.stubEnv("AI_TENANT_CONCURRENCY", "20");
      const used = (await pg.publicRateLimits.list()).find((r) => r.id.startsWith("ai:requests:ai:"))?.count ?? 0;
      const results = await asAiChannel("ai", "test", () => Promise.allSettled(Array.from({ length: 8 }, () => acquireAiPermit("completion", 10))));
      expect(results.filter((r) => r.status === "fulfilled").length).toBeLessThanOrEqual(5 - used);
      const row = (await pg.publicRateLimits.list()).find((r) => r.id.startsWith("ai:requests:ai:"))!;
      expect(row.count).toBeLessThanOrEqual(5);
    });
  });
});
