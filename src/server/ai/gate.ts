// The one door to a paid external model. Nothing is sent unless ALL of these hold,
// checked here on the server whatever route, job or automation asked:
//   1. the work runs inside an AI context (who is asking, for which organization);
//   2. the caller is not a public-demo or demo-mode user;
//   3. the organization is listed in AI_ENABLED_TENANTS (empty by default) and is
//      not the public demo organization;
//   4. the usage limits are valid and not exhausted (per user per minute, per
//      organization per day for requests and tokens, and concurrent requests).
// Counters live in the database, so every server instance shares them. No prompt,
// reply or credential is ever stored in them or in the audit entry.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendAudit } from "../audit/auditChain";
import { config } from "../config";
import { getStore } from "../data";
import { fail } from "../http";
import { PromptTooLargeError } from "./limits";
import { acquireLease } from "../data/lease";
import { NETLINK_TENANT_ID } from "../data/seed";
import type { DataStore } from "../data/store";
import { logger } from "../observability/logger";
import { isPublicDemoEmail } from "@/shared/publicDemoUsers";

export interface AiContext {
  tenantId: string;
  /** Who is asking, for the per-user limit. Hashed before it is stored. */
  userKey: string;
  publicDemo: boolean;
}

const context = new AsyncLocalStorage<AiContext>();

export const DEMO_MESSAGE = "AI features are unavailable in the public demo.";

type Caller = { id?: string; email?: string | null; name?: string; apiKeyId?: string };

/** A passwordless public-demo identity. Used to answer explicit AI requests clearly. */
export const isPublicDemoCaller = (actor: Caller): boolean => config.publicDemoAuth && isPublicDemoEmail(actor.email ?? "");

/** Runs `work` on behalf of a signed-in user or API key. */
export function asAiCaller<T>(request: { tenantId: string; actor: Caller }, work: () => Promise<T>): Promise<T> {
  const { actor, tenantId } = request;
  return context.run(
    { tenantId, userKey: actor.id ?? actor.apiKeyId ?? actor.email ?? actor.name ?? "unknown", publicDemo: config.demoMode || isPublicDemoCaller(actor) },
    work
  );
}

/** For routes: runs `work` as the caller and turns "AI not allowed" or "too long" into a clear response. */
export async function aiRequest(request: { tenantId: string; actor: Caller }, work: () => Promise<Response>): Promise<Response> {
  try {
    return await asAiCaller(request, work);
  } catch (error) {
    if (error instanceof AiUnavailableError || error instanceof PromptTooLargeError) return fail(error.message, error.status);
    throw error;
  }
}

/** Runs `work` for a verified inbound channel or scheduled job. A signed-in caller's context is never replaced. */
export function asAiChannel<T>(tenantId: string, channel: string, work: () => Promise<T>): Promise<T> {
  if (context.getStore()) return work();
  return context.run({ tenantId, userKey: `channel:${channel}`, publicDemo: config.demoMode }, work);
}

export type AiDenial = "public_demo" | "no_context" | "not_enabled" | "limit_config" | "user_rate" | "tenant_requests" | "tenant_tokens" | "concurrency";

const MESSAGES: Record<AiDenial, string> = {
  public_demo: DEMO_MESSAGE,
  no_context: "AI is not available for this operation.",
  not_enabled: "Live AI is not enabled for this organization.",
  limit_config: "Live AI is off because its usage limits are misconfigured.",
  user_rate: "You are using AI too quickly. Try again in a minute.",
  tenant_requests: "Your organization has reached today's AI request limit.",
  tenant_tokens: "Your organization has reached today's AI usage limit.",
  concurrency: "Too many AI requests are running. Try again shortly.",
};

export class AiUnavailableError extends Error {
  readonly status: number;
  constructor(readonly code: AiDenial) {
    super(MESSAGES[code]);
    this.name = "AiUnavailableError";
    this.status = code === "user_rate" || code === "tenant_requests" || code === "tenant_tokens" || code === "concurrency" ? 429 : 403;
  }
}

const LIMITS = {
  userPerMinute: ["AI_USER_REQUESTS_PER_MINUTE", 10],
  tenantRequestsPerDay: ["AI_TENANT_DAILY_REQUESTS", 200],
  tenantTokensPerDay: ["AI_TENANT_DAILY_TOKENS", 500_000],
  tenantConcurrency: ["AI_TENANT_CONCURRENCY", 3],
} as const;

export type AiLimits = Record<keyof typeof LIMITS, number>;

/** Unset uses a bounded default; anything that is not a whole number from 0 to 1,000,000,000 turns AI off. */
export function aiLimits(env: Record<string, string | undefined> = process.env): AiLimits | null {
  const out = {} as AiLimits;
  for (const [key, [name, fallback]] of Object.entries(LIMITS) as [keyof AiLimits, readonly [string, number]][]) {
    const raw = env[name]?.trim();
    if (!raw) out[key] = fallback;
    else if (/^\d{1,10}$/.test(raw) && Number(raw) <= 1_000_000_000) out[key] = Number(raw);
    else return null;
  }
  return out;
}

const enabledTenants = () => new Set((process.env.AI_ENABLED_TENANTS ?? "").split(",").map((t) => t.trim()).filter(Boolean));

interface Counter { id: string; add: number; limit: number; resetAt: number; denial: AiDenial }

/** All counters move together or not at all. */
async function reserve(store: DataStore, counters: Counter[]): Promise<AiDenial | null> {
  const at = Date.now();
  return store.transaction(async (tx) => {
    const rows = await Promise.all(counters.map((c) => tx.publicRateLimits.get(c.id)));
    const next = counters.map((c, i) => (rows[i] && Date.parse(rows[i]!.resetAt) > at ? rows[i]!.count : 0) + c.add);
    const over = counters.find((c, i) => next[i] > c.limit);
    if (over) return over.denial;
    for (const [i, c] of counters.entries()) {
      const value = { count: next[i], resetAt: new Date(c.resetAt).toISOString() };
      if (rows[i]) await tx.publicRateLimits.update(c.id, value);
      else await tx.publicRateLimits.create({ id: c.id, ...value });
    }
    return null;
  });
}

async function adjust(store: DataStore, id: string, by: number): Promise<void> {
  if (!by) return;
  await store.transaction(async (tx) => {
    const row = await tx.publicRateLimits.get(id);
    if (row) await tx.publicRateLimits.update(id, { count: Math.max(0, row.count + by) });
  });
}

export interface AiUsage { inputTokens: number; outputTokens: number }

export interface AiPermit {
  /** Records the outcome, corrects the token estimate with the provider's own count, and frees the concurrency slot. */
  settle(result: { provider: string; model?: string; outcome: string; usage?: AiUsage }): Promise<void>;
}

export async function acquireAiPermit(operation: string, estimatedTokens: number): Promise<AiPermit> {
  const caller = context.getStore();
  if (!caller) throw new AiUnavailableError("no_context");
  if (caller.publicDemo) throw new AiUnavailableError("public_demo");
  const { tenantId } = caller;
  if (!enabledTenants().has(tenantId)) throw new AiUnavailableError("not_enabled");
  const store = await getStore();
  // The public demo's own organization never spends, even if it is listed by mistake. Checked by its fixed id
  // too, because the demo's super admin can change the "internal" flag.
  if (config.publicDemoAuth && (tenantId === NETLINK_TENANT_ID || (await store.tenants.get(tenantId))?.isInternal)) throw new AiUnavailableError("public_demo");
  const limits = aiLimits();
  if (!limits) {
    logger.warn("invalid AI usage limit configuration; live AI is off");
    throw new AiUnavailableError("limit_config");
  }

  const at = Date.now();
  const day = new Date(at).toISOString().slice(0, 10);
  const endOfDay = Date.parse(`${day}T00:00:00.000Z`) + 86_400_000;
  const minute = Math.floor(at / 60_000);
  const user = createHash("sha256").update(caller.userKey).digest("hex").slice(0, 24);
  const tokensId = `ai:tokens:${tenantId}:${day}`;
  // One expiring claim per concurrent slot, so a request that dies cannot hold its slot for ever.
  let release: Awaited<ReturnType<typeof acquireLease>> = null;
  for (let slot = 0; slot < Math.min(limits.tenantConcurrency, 50) && !release; slot++) release = await acquireLease(`ai-slot:${tenantId}:${slot}`, 180_000);
  if (!release) throw new AiUnavailableError("concurrency");
  let denied: AiDenial | null;
  try {
    denied = await reserve(store, [
      { id: `ai:user:${tenantId}:${user}:${minute}`, add: 1, limit: limits.userPerMinute, resetAt: (minute + 1) * 60_000, denial: "user_rate" },
      { id: `ai:requests:${tenantId}:${day}`, add: 1, limit: limits.tenantRequestsPerDay, resetAt: endOfDay, denial: "tenant_requests" },
      { id: tokensId, add: estimatedTokens, limit: limits.tenantTokensPerDay, resetAt: endOfDay, denial: "tenant_tokens" },
    ]);
  } catch {
    denied = "concurrency"; // could not record the usage: do not spend
  }
  if (denied) {
    await release();
    throw new AiUnavailableError(denied);
  }

  return {
    async settle({ provider, model, outcome, usage }) {
      try {
        await release();
        if (usage) await adjust(store, tokensId, usage.inputTokens + usage.outputTokens - estimatedTokens);
        await appendAudit({
          tenantId, actor: "ai-gateway", action: "ai.call",
          payload: { operation, provider, model: model ?? null, outcome, inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null, estimatedTokens },
        });
      } catch (error) {
        // Never repeat or lose a paid answer because bookkeeping failed.
        logger.error("AI usage accounting failed", { operation, provider, error: error instanceof Error ? error.name : "unknown" });
      }
    },
  };
}
