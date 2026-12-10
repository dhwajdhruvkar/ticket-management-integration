// =============================================================================
// Auto-resolution engine (server-side).
//
// retrieve (PUBLIC articles only) -> generate (grounded answer) -> score ->
// guardrails -> decide -> act -> audit. Decision policy:
//   confidence >= auto threshold    -> auto_resolve (reply + resolve)
//   confidence >= suggest threshold -> suggest (draft for an agent)
//   otherwise                       -> escalate (human queue)
// Automatic sending is OFF (AI_AUTO_SEND_ENABLED): every answer is a draft.
// Even when switched on, guardrails (guardrails.ts and humanHold below) mean
// nothing is sent automatically for P1, security-sensitive, workflow, change,
// already-escalated or previously-rejected tickets; approval-held and on-hold
// tickets are not processed at all; unsafe text is never sent.
// =============================================================================

import { appendAudit } from "../audit/auditChain";
import { getStore } from "../data";
import { newId, now } from "../domain/ids";
import { addMessage, getTicket, mutateTicket, recordEvent } from "../services/ticketService";
import { logger } from "../observability/logger";
import { generateAnswer, TEMPLATE_MODEL, type GeneratedAnswer } from "./llm";
import { rulePriority } from "./aiService";
import { acquireLease } from "../data/lease";
import { DEMO_MESSAGE } from "./gate";
import { search, snippetFor, type SearchHit } from "./vectorSearch";
import { BOW_MODEL } from "./embeddings";
import { checkPublicReply, detectSecurityConcern, parseThresholds, type Thresholds } from "./guardrails";
import { APPROVED_MARKER, REJECTED_EVENT, SETTLED, suggestionState } from "../services/aiSuggestionState";
import type { CitationRow, ResolutionDecision, ResolutionRow, TicketRow } from "../domain/models";

const TOP_K = 4;

function thresholds(): Thresholds {
  const parsed = parseThresholds({
    RESOLVE_AUTO_THRESHOLD: process.env.RESOLVE_AUTO_THRESHOLD,
    RESOLVE_SUGGEST_THRESHOLD: process.env.RESOLVE_SUGGEST_THRESHOLD,
  });
  if (parsed.problems.length) logger.warn("invalid AI threshold configuration; automatic resolution is off", { problems: parsed.problems });
  return parsed;
}

const CALIBRATION: Record<string, { rel: number; dom: number }> = {
  [BOW_MODEL]: { rel: 0.55, dom: 0.2 },
};
const DEFAULT_CAL = { rel: 0.62, dom: 0.22 };

function clamp01(n: number): number {
  if (Number.isNaN(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** A retrieval-strength score, NOT a calibrated probability that the answer is right. */
function scoreConfidence(hits: SearchHit[], model: string) {
  if (hits.length === 0) return { confidence: 0, relevance: 0, dominance: 0 };
  const cal = CALIBRATION[model] ?? DEFAULT_CAL;
  const top = Math.max(0, hits[0].score);
  const second = Math.max(0, hits[1]?.score ?? 0);
  const relevance = clamp01(top / cal.rel);
  const dominance = clamp01((top - second) / cal.dom);
  const confidence = clamp01(0.7 * relevance + 0.3 * dominance);
  return { confidence, relevance, dominance };
}

interface Facts {
  confidence: number;
  hasHits: boolean;
  answer: string;
  thresholds: Thresholds;
  /** Why a person must decide, or null when the ticket may be resolved automatically. */
  hold: string | null;
}

/** Off unless the operator sets exactly "true". Leave it off until answers have been evaluated. */
export const autoSendEnabled = () => process.env.AI_AUTO_SEND_ENABLED === "true";

function standInReason(failure: NonNullable<GeneratedAnswer["providerFailure"]>): string {
  if (failure === "public_demo") return `${DEMO_MESSAGE} This is the offline template.`;
  return `The AI provider did not answer (${failure.replaceAll("_", " ")}), so this is the offline template.`;
}

export function decide({ confidence, hasHits, answer, thresholds: th, hold }: Facts): { decision: ResolutionDecision; reasoning: string } {
  const pct = `${(confidence * 100).toFixed(0)}%`;
  if (!hasHits) return { decision: "escalate", reasoning: "No public knowledge base article matches this request." };
  const check = checkPublicReply(answer);
  if (!check.ok) {
    return { decision: "escalate", reasoning: check.code === "escalation" ? "The assistant judged the retrieved context insufficient to answer safely." : `The generated answer was withheld: ${check.reason}` };
  }
  if (confidence < th.suggest) return { decision: "escalate", reasoning: `Confidence ${pct} is below the assist threshold. Routed to a human agent.` };
  if (confidence >= th.autoResolve) {
    if (!th.autoResolveEnabled) return { decision: "suggest", reasoning: "Automatic resolution is off because its thresholds are misconfigured. Drafted for an agent to review." };
    if (hold) return { decision: "suggest", reasoning: `${hold} Drafted for an agent to review.` };
    if (!autoSendEnabled()) return { decision: "suggest", reasoning: `Confidence ${pct}. Automatic sending is off: drafted for an agent to review.` };
    return { decision: "auto_resolve", reasoning: `Confidence ${pct} >= auto-resolve threshold with a clear top match.` };
  }
  return { decision: "suggest", reasoning: `${hold ? `${hold} ` : ""}Confidence ${pct} is in the assist band. Drafted a reply for an agent to review.` };
}

export interface AiOutcome {
  status: "auto_resolved" | "drafted" | "escalated" | "skipped";
  message: string;
}

/** Tickets the assistant must not touch at all: no retrieval, no draft, no status change. */
async function notEligible(ticket: TicketRow): Promise<string | null> {
  if (SETTLED.has(ticket.status)) return "The ticket is already resolved or closed.";
  const store = await getStore();
  if ((await store.approvals.list({ ticketId: ticket.id })).some((a) => a.state === "pending")) return "The ticket is waiting for approval.";
  if (ticket.status === "pending") return "The ticket is on hold.";
  return null;
}

/** Tickets where the assistant may draft but a person decides; their status is left alone unless noted. */
async function humanHold(ticket: TicketRow): Promise<string | null> {
  if (ticket.workflow) return "Mandatory human review: this answer is a draft only, not an automatic resolution.";
  // Judged from the ticket's own words as well as the stored priority, which a model or integration may have set.
  if (ticket.priority === "critical" || rulePriority(`${ticket.subject}\n${ticket.body}`) === "critical") return "The P1 (critical) guardrail keeps a human in the loop.";
  const store = await getStore();
  const messages = await store.messages.list({ ticketId: ticket.id });
  const notes = (ticket.customFields as { issueContext?: { notes?: unknown } } | null | undefined)?.issueContext?.notes;
  const concern = detectSecurityConcern([ticket.subject, ticket.body, typeof notes === "string" ? notes : "", ...messages.filter((m) => m.authorKind === "requester").map((m) => m.body)].join("\n"));
  if (concern) return `Security-sensitive ticket (${concern}): it is never resolved automatically.`;
  if (ticket.status === "escalated") return "The ticket is already escalated to a person.";
  if (ticket.status === "pending_agent") return "The ticket is already waiting for an agent.";
  if (ticket.type !== "incident" && ticket.type !== "service_request") return "This ticket type is always handled by a person.";
  if ((await store.events.list({ ticketId: ticket.id })).some((e) => e.type === REJECTED_EVENT)) return "An agent rejected an earlier suggestion.";
  return null;
}

/** A short database retry for writes only. The model is never called from inside it. */
async function persist<T>(step: string, write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (attempt >= 3) throw error;
      logger.warn("retrying a database write after an AI answer", { step, attempt });
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

/** Only one run per ticket at a time, across all server instances: no double replies and no double billing. */
export async function runAiResolution(ticketId: string): Promise<{ ticket: TicketRow; outcome: AiOutcome } | null> {
  const release = await acquireLease(`ai-run:${ticketId}`);
  if (!release) {
    const ticket = await getTicket(ticketId);
    return ticket ? { ticket, outcome: { status: "skipped", message: "AI is already working on this ticket." } } : null;
  }
  try {
    return await resolveOnce(ticketId);
  } finally {
    await release().catch(() => logger.warn("could not release the AI run lease", { ticketId }));
  }
}

async function resolveOnce(ticketId: string): Promise<{ ticket: TicketRow; outcome: AiOutcome } | null> {
  const ticket = await getTicket(ticketId);
  if (!ticket) return null;
  const skipped = await notEligible(ticket);
  if (skipped) return { ticket, outcome: { status: "skipped", message: `AI did not run. ${skipped}` } };
  const store = await getStore();
  const started = Date.now();
  const query = `${ticket.subject}\n${ticket.body}`;

  // 1. Retrieve. The answer can reach the requester, so only public, published articles of this tenant are candidates.
  const found = await search(ticket.tenantId, query, TOP_K, { publicOnly: true });
  const embeddingModel = found.model;
  const hits = found.hits.filter((h) => h.article.tenantId === ticket.tenantId && h.article.isPublic && h.article.status === "published");
  await appendAudit({
    tenantId: ticket.tenantId,
    actor: "rag-engine",
    action: "ticket.retrieval",
    ticketId,
    payload: {
      query: ticket.subject,
      embeddingModel,
      hits: hits.map((h) => ({ articleId: h.article.id, score: Number(h.score.toFixed(4)) })),
    },
  });

  // 2. Generate
  const { answer, model, providerFailure } = await generateAnswer(ticket.subject, ticket.body, hits);

  // 3. Score + 4. Decide, against the ticket as it is NOW (an approval or escalation may have arrived meanwhile).
  const current = await getTicket(ticketId);
  if (!current) return null;
  const changed = await notEligible(current);
  if (changed) return { ticket: current, outcome: { status: "skipped", message: `AI did not act. ${changed}` } };
  const { confidence, relevance, dominance } = scoreConfidence(hits, embeddingModel);
  // The offline template is never an approved answer, whether it stands in for a provider or none is configured.
  const standIn = providerFailure ? standInReason(providerFailure) : model === TEMPLATE_MODEL ? "This is the offline template, not a model answer." : null;
  const hold = (await humanHold(current)) ?? standIn;
  const { decision, reasoning } = decide({ confidence, hasHits: hits.length > 0, answer, thresholds: thresholds(), hold });

  // Persist resolution + citations
  const resolution: ResolutionRow = {
    id: newId("res"),
    ticketId,
    answer,
    confidence: Number(confidence.toFixed(4)),
    decision,
    reasoning,
    model,
    embeddingModel,
    latencyMs: Date.now() - started,
    createdAt: now(),
  };
  // A ticket holds at most one resolution, so a re-run replaces the previous
  // one (its citations cascade). Written atomically, so it is safe to retry.
  await persist("resolution", () => store.transaction(async (tx) => {
    for (const old of await tx.resolutions.list({ ticketId })) await tx.resolutions.remove(old.id);
    await tx.resolutions.create(resolution);
    for (const h of hits) {
      const citation: CitationRow = {
        id: newId("cit"),
        resolutionId: resolution.id,
        articleId: h.article.id,
        title: h.article.title,
        score: Number(h.score.toFixed(4)),
        snippet: snippetFor(h.article),
      };
      await tx.citations.create(citation);
    }
  }));

  await appendAudit({
    tenantId: ticket.tenantId,
    actor: "rag-engine",
    action: `ticket.decision.${decision}`,
    ticketId,
    payload: {
      decision,
      confidence: resolution.confidence,
      relevance: Number(relevance.toFixed(4)),
      dominance: Number(dominance.toFixed(4)),
      model,
      reasoning,
    },
  });

  // 5. Act. Workflow and already-escalated tickets keep their status: their queues own them.
  const keepStatus = !!current.workflow || current.status === "escalated";
  const done = (row: TicketRow | null, status: AiOutcome["status"], message: string) => ({ ticket: row ?? current, outcome: { status, message } });

  if (decision === "auto_resolve") {
    await addMessage(ticketId, {
      authorKind: "assistant",
      authorName: "Netlink Assistant",
      visibility: "public",
      body: answer,
    });
    const updated = await mutateTicket(
      ticketId,
      { status: "auto_resolved", firstRespondedAt: current.firstRespondedAt ?? now(), resolvedAt: now() },
      { type: "resolved", message: `Auto-resolved by the assistant (confidence ${(confidence * 100).toFixed(0)}%).`, meta: { decision } }
    );
    await appendAudit({ tenantId: ticket.tenantId, actor: "delivery", action: "ticket.reply.sent", ticketId, payload: { delivered: true } });
    return done(updated, "auto_resolved", "Resolved automatically and the reply was sent.");
  }

  if (decision === "suggest") {
    if (keepStatus) return done(current, "drafted", `A draft is ready for review. ${hold ?? ""}`.trim());
    const updated = await persist("status", () => mutateTicket(
      ticketId,
      { status: "pending_agent" },
      { type: "suggested", message: `Drafted a suggested reply for an agent (confidence ${(confidence * 100).toFixed(0)}%).`, meta: { decision } }
    ));
    return done(updated, "drafted", `A draft is ready for review. ${hold ?? ""}`.trim());
  }

  if (keepStatus) return done(current, "escalated", reasoning);
  const updated = await persist("status", () => mutateTicket(ticketId, { status: "escalated" }, { type: "escalated", message: reasoning, meta: { decision } }));
  return done(updated, "escalated", reasoning);
}

export async function resolveTicket(ticketId: string): Promise<TicketRow | null> {
  return (await runAiResolution(ticketId))?.ticket ?? null;
}

export class SuggestionError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
    this.name = "SuggestionError";
  }
}

interface Reviewer { id?: string; name: string }

async function reviewable(ticketId: string, resolutionId: string) {
  const ticket = await getTicket(ticketId);
  if (!ticket) return null;
  const store = await getStore();
  const resolution = (await store.resolutions.list({ ticketId }))[0];
  if (!resolution || resolution.id !== resolutionId) throw new SuggestionError("This suggestion is no longer current. Refresh and review the latest draft.");
  const state = await suggestionState(store, ticket, resolution);
  if (state.state !== "pending") throw new SuggestionError("There is no suggestion awaiting review on this ticket.");
  return { ticket, store, resolution, state };
}

/** Runs one review action on a draft at a time, across all server instances. */
async function reviewing<T>(resolutionId: string, work: () => Promise<T>): Promise<T> {
  const release = await acquireLease(`ai-review:${resolutionId}`);
  if (!release) throw new SuggestionError("Another agent is reviewing this suggestion right now.");
  try {
    return await work();
  } finally {
    await release().catch(() => logger.warn("could not release the review lease", { resolutionId }));
  }
}

/**
 * An agent approves a draft. `reply` is exactly what the agent saw in the editor
 * (edited or not) and is what gets sent, after the same safety checks the
 * assistant's own text must pass. A blocked or failed send leaves the draft in
 * place; if the server dies mid-way the claim expires and it can be retried.
 */
export async function acceptSuggestion(ticketId: string, agent: Reviewer, resolutionId: string, reply: string): Promise<TicketRow | null> {
  return reviewing(resolutionId, async () => {
    const found = await reviewable(ticketId, resolutionId);
    if (!found) return null;
    const { ticket, store, resolution, state } = found;
    if (!state.sendable) throw new SuggestionError(state.blockedReason ?? "This draft cannot be sent.");
    const check = checkPublicReply(reply);
    if (!check.ok) throw new SuggestionError(`Not sent. ${check.reason}`, 422);

    const edited = reply.trim() !== resolution.answer.trim();
    const audit = (action: string, sent: boolean) => appendAudit({
      tenantId: ticket.tenantId, actor: `agent:${agent.name}`, action, ticketId,
      // Never the reply text itself: only who, what and whether it changed.
      payload: { resolutionId, agentId: agent.id ?? null, edited, sent, finalAction: sent ? "resolved" : "none", chars: reply.trim().length },
    });
    let updated: TicketRow | null;
    try {
      const { agentResolve } = await import("../services/agentActions");
      updated = await agentResolve(ticketId, agent, reply);
    } catch (error) {
      await audit("ticket.suggestion.send_failed", false);
      throw error;
    }
    await persist("approval mark", () => store.resolutions.update(resolution.id, { reasoning: `${resolution.reasoning} ${APPROVED_MARKER} ${agent.name}.` }));
    await audit("ticket.suggestion.accepted", !!updated);
    return updated;
  });
}

/** An agent rejects a draft: nothing is sent, the draft can never be sent later, and a person owns the ticket. */
export async function rejectSuggestion(ticketId: string, agent: Reviewer, resolutionId: string): Promise<TicketRow | null> {
  return reviewing(resolutionId, async () => {
    const found = await reviewable(ticketId, resolutionId);
    if (!found) return null;
    const { ticket, store, resolution } = found;
    const rejected = await store.resolutions.updateIf(
      resolution.id,
      { decision: "suggest", reasoning: resolution.reasoning },
      { decision: "escalate", reasoning: `Draft rejected by ${agent.name}; it was not sent.` }
    );
    if (!rejected) throw new SuggestionError("Another agent has just reviewed this suggestion.");

    await recordEvent(ticketId, REJECTED_EVENT, `${agent.name} rejected the AI suggestion.`, { resolutionId });
    // pending_agent exists only to hold a draft, so the ticket returns to the open queue; other states are kept.
    const updated = !ticket.workflow && ticket.status === "pending_agent" ? await mutateTicket(ticketId, { status: "open" }) : ticket;
    await appendAudit({
      tenantId: ticket.tenantId, actor: `agent:${agent.name}`, action: "ticket.suggestion.rejected", ticketId,
      payload: { resolutionId, agentId: agent.id ?? null, sent: false, finalAction: "rejected" },
    });
    return updated;
  });
}
