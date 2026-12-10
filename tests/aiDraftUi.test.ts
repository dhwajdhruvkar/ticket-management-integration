// The editor payload and the draft review panel, rendered without a DOM.
// Clicking and typing in the panel need a browser and are covered by manual checks.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: unknown }) => createElement("a", { href }, children as never) }));

import AiDraftReview from "@/components/AiDraftReview";
import { ToastProvider } from "@/components/Toast";
import { buildArticlePayload } from "@/lib/articlePayload";

const form = { title: "T", content: "C", category: "IT", tags: "a, b ,", isPublic: false };

describe("knowledge-base editor payload", () => {
  it("sends visibility for a new article", () => {
    expect(buildArticlePayload(form)).toEqual({ title: "T", content: "C", category: "IT", tags: ["a", "b"], isPublic: false });
  });
  it("omits visibility when an edit did not change it, so text edits never publish", () => {
    expect(buildArticlePayload(form, { isPublic: false })).not.toHaveProperty("isPublic");
    expect(buildArticlePayload({ ...form, isPublic: true }, { isPublic: true })).not.toHaveProperty("isPublic");
  });
  it("sends visibility when the author changed it", () => {
    expect(buildArticlePayload({ ...form, isPublic: true }, { isPublic: false })).toMatchObject({ isPublic: true });
    expect(buildArticlePayload(form, { isPublic: true })).toMatchObject({ isPublic: false });
  });
});

describe("AI draft review panel", () => {
  const resolution = (review: { state: "pending"; sendable: boolean; blockedReason?: string }) => ({
    id: "res_1", ticketId: "t", answer: "Draft answer for the agent.", confidence: 0.64, decision: "suggest" as const, reasoning: "Assist band.",
    model: "m", embeddingModel: "e", latencyMs: 1, createdAt: "2026-12-10T00:00:00Z",
    citations: [{ id: "c1", resolutionId: "res_1", articleId: "kb_1", title: "Public guide", score: 0.4, snippet: "s" }],
    review,
  });
  const render = (review: Parameters<typeof resolution>[0]) =>
    renderToStaticMarkup(createElement(ToastProvider, null, createElement(AiDraftReview, { ticketId: "t", resolution: resolution(review), onChanged: () => {} })));

  it("shows the draft in an editable box with confidence, reason, sources and a not-sent label", () => {
    const html = render({ state: "pending", sendable: true });
    expect(html).toContain("AI draft: not sent");
    expect(html).toMatch(/<textarea[^>]*>Draft answer for the agent\.<\/textarea>/);
    expect(html).toContain("64% confidence");
    expect(html).toContain("Assist band.");
    expect(html).toContain("Public guide");
    expect(html).toContain("Approve and send");
    expect(html).toContain("Reject");
  });

  it("explains and disables sending when the draft may not be sent", () => {
    const html = render({ state: "pending", sendable: false, blockedReason: "Written from an internal article." });
    expect(html).toContain("Written from an internal article.");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Approve and send/);
  });
});
