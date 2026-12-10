// One definition of "is there an AI draft waiting for an agent, and may it be
// sent?", used by the agent ticket view and by the approve/reject actions, so
// the screen and the server never disagree.

import type { DataStore } from "../data/store";
import type { ResolutionRow, TicketRow } from "../domain/models";

export const SETTLED = new Set<TicketRow["status"]>(["resolved", "auto_resolved", "closed", "cancelled"]);
export const APPROVED_MARKER = "Approved and sent by";
export const REJECTED_EVENT = "ai_suggestion_rejected";

export interface SuggestionState {
  state: "pending" | "none";
  sendable: boolean;
  blockedReason?: string;
}

export async function suggestionState(store: DataStore, ticket: TicketRow, resolution: ResolutionRow): Promise<SuggestionState> {
  if (resolution.decision !== "suggest" || resolution.reasoning.includes(APPROVED_MARKER) || SETTLED.has(ticket.status)) {
    return { state: "none", sendable: false };
  }
  const blocked = (blockedReason: string): SuggestionState => ({ state: "pending", sendable: false, blockedReason });
  if ((await store.approvals.list({ ticketId: ticket.id })).some((a) => a.state === "pending")) return blocked("The ticket is waiting for approval.");
  if (ticket.workflow && !ticket.workflow.acceptedAt) return blocked("Accept this ticket on the bucket board before sending a reply.");
  // Drafts written before retrieval was public-only, or citing an article since made internal, must not go out.
  for (const citation of await store.citations.list({ resolutionId: resolution.id })) {
    const article = await store.articles.get(citation.articleId);
    if (!article || article.tenantId !== ticket.tenantId || !article.isPublic || article.status !== "published") {
      return blocked("This draft was written from an article that is not public. Reject it and run AI again, or write your own reply.");
    }
  }
  return { state: "pending", sendable: true };
}
