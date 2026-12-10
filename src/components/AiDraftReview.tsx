"use client";

// The unsent AI draft, for staff: read it, edit it, send exactly what is in the
// box, or reject it. Rendered only when the server says a suggestion is awaiting
// review; the server re-checks everything on both actions.

import { useState } from "react";
import Link from "next/link";
import { apiSend } from "@/lib/api";
import type { TicketView } from "@/server/services/ticketService";
import { AIPanel, DecisionBadge } from "./ui";
import { useToast } from "./Toast";

type Resolution = NonNullable<TicketView["resolution"]>;

export default function AiDraftReview({ ticketId, resolution, onChanged }: { ticketId: string; resolution: Resolution; onChanged: () => void }) {
  const [text, setText] = useState(resolution.answer);
  const [busy, setBusy] = useState<"send" | "reject" | null>(null);
  const toast = useToast();
  const { sendable, blockedReason } = resolution.review;

  async function act(kind: "send" | "reject") {
    setBusy(kind);
    try {
      await apiSend(`/tickets/${ticketId}/actions`, "POST",
        kind === "send"
          ? { action: "accept_suggestion", resolutionId: resolution.id, reply: text }
          : { action: "reject_suggestion", resolutionId: resolution.id });
      toast.success(kind === "send" ? { title: "Reply sent", description: "Ticket resolved." } : { title: "Suggestion rejected", description: "Nothing was sent to the requester." });
      onChanged();
    } catch (err) {
      toast.error({ title: kind === "send" ? "Not sent" : "Could not reject", description: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-label="AI suggested reply" style={{ marginTop: 16 }}>
      <AIPanel title="AI draft: not sent" confidence={resolution.confidence}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 6 }}>
          <DecisionBadge decision={resolution.decision} />
          <span className="muted" style={{ fontSize: "0.78rem" }}>Written by AI. The requester cannot see it. Check it before sending.</span>
        </div>
        <p style={{ margin: "0 0 8px", fontSize: "0.82rem" }}>{resolution.reasoning}</p>
        <label className="label" htmlFor="ai-draft-text">Reply to send (editable)</label>
        <textarea id="ai-draft-text" className="textarea" rows={8} maxLength={20000} value={text} onChange={(e) => setText(e.target.value)} disabled={!!busy} />
        {resolution.citations.length > 0 ? (
          <div style={{ marginTop: 8, fontSize: "0.8rem" }}>
            <div className="label">Sources</div>
            <ol style={{ margin: "4px 0 0", paddingLeft: 18 }}>
              {resolution.citations.map((c) => (
                <li key={c.id}><Link href={`/knowledge-base?focus=${c.articleId}`}>{c.title}</Link></li>
              ))}
            </ol>
          </div>
        ) : null}
        {!sendable && blockedReason ? <p role="alert" style={{ margin: "8px 0 0", fontSize: "0.82rem", color: "var(--danger-fg)" }}>{blockedReason}</p> : null}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10, justifyContent: "flex-end" }}>
          <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => void act("reject")}>
            {busy === "reject" ? "Rejecting…" : "Reject"}
          </button>
          <button type="button" className="btn btn-primary" disabled={!!busy || !sendable || !text.trim()} onClick={() => void act("send")}>
            {busy === "send" ? "Sending…" : text.trim() === resolution.answer.trim() ? "Approve and send" : "Send edited reply"}
          </button>
        </div>
      </AIPanel>
    </section>
  );
}
