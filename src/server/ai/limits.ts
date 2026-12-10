// How much text each AI operation may send. Oversized input is refused (or the
// built-in rules are used), never cut: a cut ticket can lose its meaning. Long
// knowledge articles are reduced to whole relevant sentences instead.

export const PROMPT_LIMITS = {
  classification: 20_000,
  tags: 20_000,
  translation: 10_000,
  summary: 40_000,
  change_risk: 12_000,
  root_cause: 20_000,
  resolution: 30_000,
  completion: 20_000,
} as const;

export type AiOperation = keyof typeof PROMPT_LIMITS;

export const ARTICLE_EXCERPT_CHARS = 4_000;

export class PromptTooLargeError extends Error {
  readonly status = 422;
  constructor(readonly operation: AiOperation) {
    super(`This text is too long for AI ${operation.replace("_", " ")} (limit ${PROMPT_LIMITS[operation].toLocaleString("en-US")} characters).`);
    this.name = "PromptTooLargeError";
  }
}

const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);

/** The article's most relevant whole sentences, in their original order, within the budget. */
export function excerpt(content: string, query: string, max = ARTICLE_EXCERPT_CHARS): string {
  if (content.length <= max) return content;
  const wanted = words(query);
  const sentences = content.split(/(?<=[.!?।])\s+|\n+/).filter(Boolean);
  const ranked = sentences
    .map((s, i) => ({ s, i, score: [...words(s)].filter((w) => wanted.has(w)).length }))
    .sort((a, b) => b.score - a.score || a.i - b.i);
  const chosen: typeof ranked = [];
  let used = 0;
  for (const item of ranked) {
    if (item.s.length + 1 > max - used) continue;
    chosen.push(item);
    used += item.s.length + 1;
  }
  return `[Excerpt from a longer article]\n${chosen.sort((a, b) => a.i - b.i).map((c) => c.s).join("\n")}`;
}
