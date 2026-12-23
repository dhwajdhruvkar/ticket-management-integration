// Microsoft Graph is the only email provider. All Graph traffic here is mocked;
// nothing leaves the process.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const GRAPH_ENV = {
  MS_GRAPH_TENANT_ID: "contoso.onmicrosoft.com",
  MS_GRAPH_CLIENT_ID: "test-client",
  MS_GRAPH_CLIENT_SECRET: "test-graph-secret",
  SUPPORT_MAILBOX: "support@netlink.com",
};

/** Modules read the environment at import time, so each case loads them fresh. */
async function load(env: Record<string, string>) {
  vi.resetModules();
  for (const name of ["EMAIL_PROVIDER", ...Object.keys(GRAPH_ENV)]) vi.stubEnv(name, env[name] ?? "");
  vi.stubEnv("DATA_DIR", ".data-test/graph-email");
  return (await import("@/server/config")).config;
}

/** Stands in for login.microsoftonline.com and graph.microsoft.com. */
function fakeGraph(inbox: unknown[] = [], sendStatus = 202) {
  const calls: { url: string; method: string; body: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: String(init?.body ?? "") });
      if (url.startsWith("https://login.microsoftonline.com/")) return Response.json({ access_token: "tok", expires_in: 3600 });
      if (url.endsWith("/attachments")) {
        return Response.json({
          value: [
            { "@odata.type": "#microsoft.graph.fileAttachment", name: "error.txt", contentType: "text/plain", contentBytes: Buffer.from("trace").toString("base64") },
          ],
        });
      }
      if (url.includes("/mailFolders/inbox/messages")) return Response.json({ value: inbox });
      if (method === "PATCH") return Response.json({});
      if (url.endsWith("/sendMail")) return new Response(null, { status: sendStatus });
      throw new Error(`unexpected request: ${url}`);
    })
  );
  return calls;
}

const message = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  internetMessageId: `<${id}@graph.test>`,
  conversationId: `conv-${id}`,
  from: { emailAddress: { address: "erin@customer.example" } },
  subject: "Laptop will not boot",
  body: { contentType: "html", content: "<p>Black screen since <b>this morning</b>.</p>" },
  ...over,
});

beforeEach(async () => {
  (await import("@/server/integrations/graphToken")).clearGraphTokenCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("email provider selection", () => {
  it("uses Graph when fully configured and nothing when not", async () => {
    expect((await load(GRAPH_ENV)).emailProvider).toBe("graph");
    expect((await load({})).emailProvider).toBe("none");
    expect((await load({ ...GRAPH_ENV, SUPPORT_MAILBOX: "" })).emailProvider).toBe("none");
    expect((await load({ ...GRAPH_ENV, EMAIL_PROVIDER: "none" })).emailProvider).toBe("none");
  });

  it("fails clearly on an unsupported value or incomplete explicit Graph setup", async () => {
    await expect(load({ ...GRAPH_ENV, EMAIL_PROVIDER: "smtp" })).rejects.toThrow("EMAIL_PROVIDER must be 'graph' or 'none'.");
    const incomplete = load({ ...GRAPH_ENV, EMAIL_PROVIDER: "graph", SUPPORT_MAILBOX: "" });
    await expect(incomplete).rejects.toThrow("EMAIL_PROVIDER=graph requires SUPPORT_MAILBOX.");
    await expect(incomplete).rejects.not.toThrow(GRAPH_ENV.MS_GRAPH_CLIENT_SECRET);
  });

  it("sends and polls nothing when email is disabled", async () => {
    await load({ EMAIL_PROVIDER: "none" });
    const calls = fakeGraph();
    const { notify, sendSensitiveEmail } = await import("@/server/notify/notifier");
    const { pollMailbox } = await import("@/server/channels/graphEmail");
    const row = await notify({ tenantId: "tenant_netlink", channel: "email", to: "a@customer.example", subject: "s", body: "b" });
    expect(row.sent).toBe(false);
    expect(await sendSensitiveEmail("a@customer.example", "s", "b")).toBe(false);
    expect(await pollMailbox()).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("Graph mailbox polling", () => {
  it("creates one ticket with its attachment, appends the reply, and skips duplicates and own mail", async () => {
    await load(GRAPH_ENV);
    const { pollMailbox } = await import("@/server/channels/graphEmail");
    const { getStore } = await import("@/server/data");
    const run = `${Date.now()}`;
    const first = message(`first-${run}`, { hasAttachments: true });
    const reply = message(`reply-${run}`, {
      conversationId: first.conversationId,
      subject: "RE: Laptop will not boot",
      body: { contentType: "text", content: "Still black after charging." },
    });
    const own = message(`own-${run}`, { from: { emailAddress: { address: GRAPH_ENV.SUPPORT_MAILBOX } } });

    const calls = fakeGraph([first, first, reply, own]);
    expect(await pollMailbox()).toBe(2);

    const store = await getStore();
    const rows = await store.emails.list({ conversationId: first.conversationId });
    const ticketIds = new Set(rows.map((r) => r.ticketId).filter(Boolean));
    expect(ticketIds.size).toBe(1);
    const [ticketId] = [...ticketIds] as string[];
    expect((await store.attachments.list({ ticketId })).map((a) => a.fileName)).toEqual(["error.txt"]);
    expect((await store.messages.list({ ticketId })).map((m) => m.body).join("\n")).toContain("Still black after charging.");
    // Every message is marked read, including the skipped ones.
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(4);
  });

  it("reports a failed mailbox listing", async () => {
    await load(GRAPH_ENV);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) =>
        String(input).startsWith("https://login.") ? Response.json({ access_token: "tok", expires_in: 3600 }) : new Response(null, { status: 403 })
      )
    );
    const { pollMailbox } = await import("@/server/channels/graphEmail");
    await expect(pollMailbox()).rejects.toThrow("Graph list messages 403");
  });
});

describe("Graph outbound", () => {
  it("delivers notifications through sendMail only", async () => {
    await load(GRAPH_ENV);
    const calls = fakeGraph();
    const { notify } = await import("@/server/notify/notifier");
    const row = await notify({
      tenantId: "tenant_netlink",
      channel: "email",
      to: "a@customer.example",
      subject: "Report",
      body: "attached",
      attachments: [{ filename: "r.pdf", contentType: "application/pdf", contentBase64: "cGRm" }],
    });
    expect(row.sent).toBe(true);
    expect(calls.map((c) => new URL(c.url).host)).toEqual(["login.microsoftonline.com", "graph.microsoft.com"]);
    expect(calls[1].url).toContain("/users/support%40netlink.com/sendMail");
    expect(JSON.parse(calls[1].body).message.attachments[0]).toMatchObject({ name: "r.pdf", contentBytes: "cGRm" });
  });

  it("keeps a rejected outbox message pending for retry, then delivers it", async () => {
    await load(GRAPH_ENV);
    vi.stubEnv("APP_BASE_URL", "https://desk.example.test");
    const { drainWorkflowOutbox, queueWorkflowNotice } = await import("@/server/notify/workflowOutbox");
    const { MemoryStore } = await import("@/server/data/memoryStore");
    const store = new MemoryStore(false);
    const ticket = { id: "t", tenantId: "org" } as Parameters<typeof queueWorkflowNotice>[1];
    await store.tickets.create(ticket);
    await queueWorkflowNotice(store, ticket, "e1", "a@customer.example", "s", "b", null, Date.now() - 1000);

    fakeGraph([], 503);
    expect(await drainWorkflowOutbox(store)).toMatchObject({ sent: 0, failed: 1 });
    const [failed] = await store.notificationDeliveries.list();
    expect(failed).toMatchObject({ status: "pending", attempts: 1 });

    await store.notificationDeliveries.update(failed.id, { nextAttemptAt: new Date(0).toISOString() });
    const calls = fakeGraph();
    expect(await drainWorkflowOutbox(store)).toMatchObject({ sent: 1, failed: 0 });
    expect(calls.some((c) => c.url.endsWith("/sendMail"))).toBe(true);
  });
});
