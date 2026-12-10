// Deterministic safety rules for the auto-resolver. Pure functions (no store, no
// provider) so every rule is unit-tested. These are minimum guardrails for known
// risks, not content moderation: they match wording, mostly English, and cannot
// judge whether an answer is correct.

// ---------------------------------------------------------------------------
// Confidence thresholds
// ---------------------------------------------------------------------------

export const DEFAULT_THRESHOLDS = { autoResolve: 0.78, suggest: 0.55 } as const;

export interface Thresholds {
  autoResolve: number;
  suggest: number;
  /** False when the configuration is invalid: nothing is sent without a person until it is fixed. */
  autoResolveEnabled: boolean;
  problems: string[];
}

const DECIMAL = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

function readThreshold(name: string, raw: string | undefined, problems: string[]): number | "unset" | "invalid" {
  const value = raw?.trim();
  if (!value) return "unset";
  const n = DECIMAL.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    problems.push(`${name} must be a number from 0 to 1.`);
    return "invalid";
  }
  return n;
}

/**
 * Missing or blank settings use the defaults. A malformed, out-of-range or
 * contradictory setting never makes the assistant more willing to act: it turns
 * automatic resolution off (drafts and escalation still work).
 */
export function parseThresholds(env: { RESOLVE_AUTO_THRESHOLD?: string; RESOLVE_SUGGEST_THRESHOLD?: string }): Thresholds {
  const problems: string[] = [];
  const auto = readThreshold("RESOLVE_AUTO_THRESHOLD", env.RESOLVE_AUTO_THRESHOLD, problems);
  const suggest = readThreshold("RESOLVE_SUGGEST_THRESHOLD", env.RESOLVE_SUGGEST_THRESHOLD, problems);
  const result = {
    autoResolve: typeof auto === "number" ? auto : DEFAULT_THRESHOLDS.autoResolve,
    suggest: typeof suggest === "number" ? suggest : DEFAULT_THRESHOLDS.suggest,
  };
  let enabled = auto !== "invalid" && suggest !== "invalid";
  if (result.suggest >= result.autoResolve) {
    problems.push("RESOLVE_SUGGEST_THRESHOLD must be lower than RESOLVE_AUTO_THRESHOLD.");
    enabled = false;
    result.suggest = Math.min(result.suggest, DEFAULT_THRESHOLDS.suggest);
  }
  return { ...result, autoResolveEnabled: enabled, problems };
}

// ---------------------------------------------------------------------------
// Security-sensitive tickets (never resolved automatically)
// ---------------------------------------------------------------------------

const SECRET_NOUN = "(?:password|passcode|credentials?|token|api[ -]?key|private key|secret|mfa code|otp|verification code|one[- ]time (?:code|password)|pin)";

const SECURITY_SIGNALS: [string, RegExp][] = [
  ["phishing", /\bphish\w*|\bsmishing\b|\bvishing\b/i],
  ["malware", /\b(?:malware|ransomware|trojan|spyware|keylogger|virus|worm infection)\b|\bfiles? (?:are |were |have been )?encrypted\b/i],
  ["account compromise", /\bcompromis\w*|\bhack(?:ed|er|ing)\b|\baccount (?:was |has been |got )?(?:taken over|hijacked|stolen)\b|\bsomeone (?:else )?(?:has )?(?:logged|signed) ?(?:in|into)\b/i],
  ["unauthorized access", /\bunauthori[sz]ed\b|\bintru(?:der|sion)\b/i],
  ["data breach or leak", /\bbreach(?:ed)?\b(?!\s+(?:of )?(?:the )?sla)|\bdata (?:leak|exposure|theft)\b|\bleak(?:ed|ing)?\b[^.\n]{0,30}\b(?:data|information|files?|records?)\b|\bexfiltrat\w*/i],
  ["credential exposure", new RegExp(`\\b${SECRET_NOUN}\\b[^.\\n]{0,40}\\b(?:exposed|leaked|stolen|compromised|posted publicly|committed)\\b|\\b(?:entered|typed|gave|shared|sent|submitted|disclosed)\\b[^.\\n]{0,30}\\b(?:my |our |the )?${SECRET_NOUN}\\b[^.\\n]{0,40}\\b(?:on|to|into|with)\\b|\\bclicked\\b[^.\\n]{0,40}\\blink\\b[^.\\n]{0,60}\\b(?:entered|typed|gave|submitted)\\b`, "i")],
  ["suspicious authentication", /\bsuspicious\b|\b(?:unexpected|unknown|repeated|unprompted)\b[^.\n]{0,30}\b(?:mfa|2fa|sign[- ]?in|log[- ]?in|authentication|push|verification)\b|\bimpossible travel\b|\bmfa (?:fatigue|bombing)\b/i],
];

/** The first security signal found in the text, or null. */
export function detectSecurityConcern(text: string): string | null {
  return SECURITY_SIGNALS.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

// ---------------------------------------------------------------------------
// What may be sent to a requester
// ---------------------------------------------------------------------------

const ASKED_SECRET = "(?:(?:current |old |new |login |account )?(?:password|passcode)|credentials|(?:mfa|2fa|otp|verification|authentication|security|recovery|backup|one[- ]time) ?(?:code|codes|password)|otp|(?:authentication|access|session|api|bearer) ?tokens?|api[ -]?keys?|private[ -]?keys?|secret[ -]?keys?|client[ -]?secrets?|pin(?: number)?|seed phrase)";

const SECRET_REQUESTS: RegExp[] = [
  // "send / share / reply with ... your password" or "send me the password". "Share the password by phone" (a file's
  // password, between colleagues) is ordinary guidance, so the secret must be the reader's own or be asked for by "me/us".
  new RegExp(`\\b(?:send|share|provide|give|tell|email|e-mail|text|message|forward|paste|post|disclose|dictate|reply with|respond with|write back with)\\b[^.?!\\n]{0,40}?\\b(?:your|(?:me|us) (?:the|a|that))\\b[^.?!\\n]{0,30}?\\b${ASKED_SECRET}\\b`, "gi"),
  // "your password to me / in your reply"
  new RegExp(`\\b${ASKED_SECRET}\\b[^.?!\\n]{0,40}?\\b(?:to (?:me|us)\\b|in (?:your|this|a) (?:reply|response|ticket|email|message|chat))`, "gi"),
  // "reply to this ticket with your password"
  new RegExp(`\\b(?:reply|respond)\\b[^.?!\\n]{0,40}?\\b(?:with|including)\\b[^.?!\\n]{0,40}?\\b${ASKED_SECRET}\\b`, "gi"),
  new RegExp(`\\bwhat(?:'s| is| was) your ${ASKED_SECRET}\\b`, "gi"),
  new RegExp(`\\b(?:we|i) (?:will )?(?:need|require)s? (?:to (?:know|have|see) )?your ${ASKED_SECRET}\\b`, "gi"),
];
const NEGATION = /\b(?:never|do not|don't|dont|should not|shouldn't|must not|mustn't|will not|won't|not to|no one (?:will|should)|nobody (?:will|should)|avoid)\b[^,;:]{0,30}$/i;

function asksForSecret(text: string): boolean {
  for (const pattern of SECRET_REQUESTS) {
    for (const match of text.matchAll(pattern)) {
      // "Never share your password" is advice, not a request: look just before the match, in the same sentence.
      const before = text.slice(0, match.index).split(/[.?!\n]/).pop() ?? "";
      if (!NEGATION.test(before)) return true;
    }
  }
  return false;
}

export type ReplyCheck = { ok: true } | { ok: false; code: "empty" | "escalation" | "secret_request" | "secret_material"; reason: string };

/** Minimum checks every AI-originated public reply must pass, including one an agent edited. */
export function checkPublicReply(text: string): ReplyCheck {
  const trimmed = (text ?? "").trim();
  if (!trimmed || !/\p{L}{2,}/u.test(trimmed)) return { ok: false, code: "empty", reason: "The reply is empty or has no readable text." };
  if (/^\W*escalate\b\s*:?/i.test(trimmed) && (/^\W*ESCALATE\b/.test(trimmed) || /^\W*escalate\s*:/i.test(trimmed))) {
    return { ok: false, code: "escalation", reason: "This is an escalation instruction, not an answer." };
  }
  if (/(?:^|\n)\s*ESCALATE\s*:/.test(trimmed)) return { ok: false, code: "escalation", reason: "The reply contains an escalation instruction." };
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(trimmed)) return { ok: false, code: "secret_material", reason: "The reply contains a private key." };
  if (asksForSecret(trimmed.replace(/’/g, "'"))) {
    return { ok: false, code: "secret_request", reason: "The reply appears to ask for a password, code, token or key." };
  }
  return { ok: true };
}
