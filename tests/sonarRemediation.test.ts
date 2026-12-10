// Regression tests for the SonarQube remediation: behaviour must be unchanged,
// and text from outside must not be able to make a pattern run for seconds.
import { createHash } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const { pageCalls } = vi.hoisted(() => ({ pageCalls: [] as unknown[] }));
vi.mock("@/server/services/ticketService", async (actual) => ({
  ...(await actual<typeof import("@/server/services/ticketService")>()),
  getTicket: async () => ({ id: "t" }), // attachments are listed only for a ticket that exists
}));
vi.mock("@/server/data/store", async (actual) => ({
  ...(await actual<typeof import("@/server/data/store")>()),
  pageCollection: async (_collection: unknown, _where: unknown, options: unknown) => {
    pageCalls.push(options);
    return { data: [], total: 0 };
  },
}));

import { alphabetical } from "@/lib/alphabetical";
import { apiGetAll } from "@/lib/api";
import { avatarHash } from "@/lib/avatarHash";
import { checkReplySafety, checkPublicReply } from "@/server/ai/guardrails";
import { redact } from "@/server/ai/redact";
import { appendAudit, verifyChain } from "@/server/audit/auditChain";
import { listApiKeys } from "@/server/auth/apiKeys";
import { bareAddress, htmlToText } from "@/server/channels/emailText";
import { getStore } from "@/server/data";
import type { UserRow } from "@/server/domain/models";
import { redactLogMeta } from "@/server/observability/logger";
import { listTicketApprovals } from "@/server/services/approvalService";
import { listAssets, listCIs } from "@/server/services/assetService";
import { listAutomations } from "@/server/services/automationService";
import { listCalendars } from "@/server/services/calendarService";
import { listChanges } from "@/server/services/changeService";
import { listCustomFields } from "@/server/services/customFieldService";
import { listDepartments } from "@/server/services/departmentService";
import { listGroups, pickReassignee } from "@/server/services/groupService";
import { listAttachments } from "@/server/services/attachmentService";
import { listArticles } from "@/server/services/kbService";
import { listMacros } from "@/server/services/macroService";
import { listOrganizations } from "@/server/services/organizationService";
import { listProblems } from "@/server/services/problemService";
import { listUsers } from "@/server/services/userService";

afterEach(() => vi.unstubAllGlobals());

describe("apiGetAll URL handling (S5332)", () => {
  const requested = async (path: string, totalPages = 1) => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ ok: true, data: [urls.length], meta: { total: totalPages, page: urls.length, pageSize: 100, limit: 100, totalPages } }));
    }));
    return { rows: await apiGetAll<number>(path), urls };
  };

  it.each([
    ["/tickets", "/api/v1/tickets?pageSize=100&page=1"],
    ["/tickets/", "/api/v1/tickets/?pageSize=100&page=1"],
    ["/tickets?type=incident&limit=5", "/api/v1/tickets?type=incident&pageSize=100&page=1"],
    ["/kb?q=a%20b%26c", "/api/v1/kb?q=a+b%26c&pageSize=100&page=1"],
    ["https://evil.example/steal", "/api/v1/steal?pageSize=100&page=1"],
    ["//evil.example/steal", "/api/v1/steal?pageSize=100&page=1"],
    ["http://evil.example:8080/a/../b", "/api/v1/b?pageSize=100&page=1"],
  ])("%s stays a same-origin request", async (path, expected) => {
    expect((await requested(path)).urls).toEqual([expected]);
  });

  it("follows every page", async () => {
    const { rows, urls } = await requested("/users", 3);
    expect(rows).toEqual([1, 2, 3]);
    expect(urls.map((u) => u.slice(-6))).toEqual(["page=1", "page=2", "page=3"]);
  });

  it("rejects a malformed address without sending anything", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(apiGetAll("http://[")).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("ordering (S2871)", () => {
  it("sorts labels for people without changing the source", () => {
    const source = ["ticket.b", "Ticket.a", "ábc", "abc", "_x", "abc"];
    const before = [...source];
    expect(alphabetical(source)).toEqual([...source].sort((a, b) => a.localeCompare(b)));
    expect(alphabetical(["b", "a", "C"])).toEqual(["a", "b", "C"]);
    expect(source).toEqual(before);
  });

  const TENANT = `tenant_sonar_audit_${Date.now().toString(36)}`;
  afterAll(async () => {
    const store = await getStore();
    for (const row of await store.audit.list({ tenantId: TENANT })) await store.audit.remove(row.id);
  });

  /** The serialisation existing records were hashed with (a bare sort of the keys). */
  const legacy = (value: unknown): string => {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(legacy).join(",")}]`;
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${legacy(o[k])}`).join(",")}}`;
  };

  it("hashes audit payloads exactly as before, whatever order the keys arrive in", async () => {
    const payload = { b: 1, B: 2, a: { "é": 1, e: 2, Z: [{ y: 1, x: 2 }] }, _: null, "10": 1, "9": 2, "😀": 1, "～": 2 };
    const reversed = Object.fromEntries(Object.entries(payload).reverse());
    const first = await appendAudit({ tenantId: TENANT, actor: "t", action: "sonar.check", payload });
    const second = await appendAudit({ tenantId: TENANT, actor: "t", action: "sonar.check", payload: reversed });
    const expected = createHash("sha256").update(legacy(payload), "utf8").digest("hex");
    expect(first.payloadHash).toBe(expected);
    expect(second.payloadHash).toBe(expected);
    await expect(verifyChain(TENANT)).resolves.toMatchObject({ valid: true });
  });
});

describe("pickReassignee (S6959)", () => {
  const user = (id: string, name: string, extra: Partial<UserRow> = {}) => ({ id, name, active: true, available: true, ...extra }) as UserRow;
  const load = new Map([["a", 3], ["b", 1], ["c", 1]]);

  it("returns null, the only candidate, or the least loaded with ties by name", () => {
    expect(pickReassignee([], load)).toBeNull();
    expect(pickReassignee([user("a", "Zed")], load)?.id).toBe("a");
    expect(pickReassignee([user("a", "Zed"), user("c", "Carl"), user("b", "Bea")], load)?.id).toBe("b");
    expect(pickReassignee([user("b", "Bea"), user("a", "Al")], load, "b")?.id).toBe("a");
    expect(pickReassignee([user("a", "Al", { active: false })], load)).toBeNull();
  });
});

describe("list defaults (object default parameters)", () => {
  const cases: [string, (options?: object) => Promise<unknown>, string, string][] = [
    ["approvals", (o) => listTicketApprovals("t", o), "createdAt", "asc"],
    ["assets", (o) => listAssets("t", o), "tag", "asc"],
    ["configuration items", (o) => listCIs("t", o), "name", "asc"],
    ["attachments", (o) => listAttachments("t", "t1", o), "createdAt", "asc"],
    ["API keys", (o) => listApiKeys("t", o), "createdAt", "desc"],
    ["automations", (o) => listAutomations("t", o), "name", "asc"],
    ["calendars", (o) => listCalendars("t", o), "name", "asc"],
    ["changes", (o) => listChanges("t", o), "createdAt", "desc"],
    ["custom fields", (o) => listCustomFields("t", o), "order", "asc"],
    ["departments", (o) => listDepartments("t", o), "name", "asc"],
    ["groups", (o) => listGroups("t", o), "name", "asc"],
    ["macros", (o) => listMacros("t", o), "name", "asc"],
    ["problems", (o) => listProblems("t", {}, o), "updatedAt", "desc"],
    ["users", (o) => listUsers("t", {}, o), "name", "asc"],
    ["articles", (o) => listArticles("t", {}, o), "title", "asc"],
    ["organizations", (o) => listOrganizations(undefined, o), "name", "asc"],
  ];

  it.each(cases)("%s: default when omitted, a fresh object each time, explicit values untouched", async (_name, list, field, dir) => {
    pageCalls.length = 0;
    await list();
    await list();
    expect(pageCalls[0]).toEqual({ orderBy: { field, dir } });
    expect(pageCalls[1]).not.toBe(pageCalls[0]);
    const empty = {};
    const partial = { take: 5 };
    await list(empty);
    await list(partial);
    expect(pageCalls[2]).toBe(empty);
    expect(pageCalls[3]).toBe(partial);
  });
});

describe("avatar colour hash (| 0)", () => {
  it("matches the previous 32-bit arithmetic, including wrap-around", () => {
    const old = (name: string) => {
      let hash = 0;
      for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
      return hash;
    };
    for (const name of ["", "A", "Arjun Mehta", "प्रिया शर्मा", "😀 Zed", "z".repeat(5_000), "￿".repeat(200)]) expect(avatarHash(name)).toBe(old(name));
  });
});

describe("rewritten text handling matches the old patterns", () => {
  const samples = [
    "", "plain", "<p>a</p>", "a <> b", "a <<b>> c", "x < y and z > w", "<unclosed", "a>b<c>", "<a title='x'>t</a><br/>",
    "Name <User@Example.com>", "<>", "<<>>", "a <b <c> d",
  ];

  it("strips tags and reads addresses the same way", () => {
    for (const s of samples) {
      const old = /<([^>]+)>/.exec(s);
      expect(bareAddress(s), s).toBe((old ? old[1] : s).trim().toLowerCase());
    }
    expect(htmlToText("a <> b <i>c</i> <unclosed")).toBe("a <> b c <unclosed");
  });

  it("removes script, style, head and comments, closed or not", () => {
    expect(htmlToText("<head><title>x</title></head><STYLE>p{}</style>Hello<!-- hidden --> there<script>bad()</SCRIPT>")).toBe("Hello there");
    expect(htmlToText("keep <!-- never closed")).toBe("keep <!-- never closed");
    expect(htmlToText("<script>x</head>y</script>z")).toBe("z");
  });

  it("still redacts URL credentials in logs and prompts", () => {
    expect(JSON.stringify(redactLogMeta({ url: "postgres://admin:hunter2@db.example/x" }))).not.toContain("hunter2");
    expect(redact("see https://admin:hunter2@db.example/x")).not.toContain("hunter2");
    expect(redact("mail .ravi@example.com now")).not.toContain("ravi@");
  });

  it("still blocks the escalation line and disguised links, wherever they sit", () => {
    expect(checkPublicReply("Hello\n\n   ESCALATE: no coverage")).toMatchObject({ ok: false, code: "escalation" });
    expect(checkPublicReply("Please escalate: call us if it recurs, we are happy to help").ok).toBe(true);
    for (const text of ["Sign in at a.a.a.a.a.a.a.a.a.a.a.a.evil.com/login", "verify at netlink.com-account.top", "Reset your password at evil.com."]) {
      expect(checkReplySafety(text), text).toMatchObject({ ok: false, code: "suspicious_link" });
    }
  });
});

describe("faster patterns are no weaker than the old ones", () => {
  const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.dozjgNryP4J3jVmNHl0w5N";

  it("redacts a signed token wherever the old pattern did", () => {
    for (const text of [JWT, `token-${JWT}`, `auth=${JWT};`, `x.${JWT}`]) expect(redact(text), text).not.toContain("dozjgNry");
    expect(redact("eyJustAWord and eyJ.short.x")).toBe("eyJustAWord and eyJ.short.x");
  });

  it("still sees a link glued to punctuation, and sign-in words far from it", () => {
    for (const text of [
      "Reset your password -https://evil.de/x",
      "Reset your password.https://evil.de/x",
      `Please sign in ${"and then wait a little ".repeat(40)} at https://evil.de/x`,
      `Open https://evil.de/x ${"and then wait a little ".repeat(40)} to sign in`,
    ]) {
      expect(checkReplySafety(text), text.slice(0, 40)).toMatchObject({ ok: false, code: "suspicious_link" });
    }
    expect(checkReplySafety("Please sign in on your laptop. The release notes are at https://vendor.de/notes").ok).toBe(true);
  });
});

describe("hostile input stays fast (S5852)", () => {
  const SIZE = 200_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length));
  const inputs = ["<", "-", "_", "a.", "a-", "!", "\n", "\r", " ", "1 ", "<script", "<!--", "://", "eyJ-", "send your ", "see a.com sign in "].map(fill);

  it.each([
    ["htmlToText", htmlToText],
    ["bareAddress", bareAddress],
    ["log redaction", (s: string) => redactLogMeta({ s })],
    ["prompt redaction", redact],
    ["reply checks", checkPublicReply],
  ] as [string, (s: string) => unknown][])("%s", (_name, run) => {
    for (const input of inputs) {
      for (const text of [input, `${input}a`]) {
        const start = performance.now();
        run(text);
        // The old patterns took tens of seconds at this size; the allowance is generous for slow machines.
        expect(performance.now() - start, JSON.stringify(text.slice(0, 20))).toBeLessThan(1_500);
      }
    }
  }, 120_000);
});
