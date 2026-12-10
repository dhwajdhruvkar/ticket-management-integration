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
  const n = DECIMAL.test(value) ? Number(value) : Number.NaN;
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

const ASKED_SECRET = "(?:(?:current |old |new |login |account |windows |email |corporate )?(?:password|passcode|passphrase)|(?:login |sign[- ]?in |account )(?:credentials|details)|credentials|(?:mfa|2fa|otp|verification|authenticator|authentication|security|recovery|backup|one[- ]time|login|sms) ?(?:code|codes|password|digits|number|pin)|(?:code|codes|digits|number)s?(?: (?:that is |which is )?(?:shown|displayed|generated|sent))?(?: (?:to|on|in|from|by) (?:your |the )?(?:authenticator|phone|sms|mfa)(?: app)?)|otp|(?:authentication|access|session|api|bearer|refresh|private) ?tokens?|api[ -]?keys?|private[ -]?keys?|secret[ -]?keys?|client[ -]?secrets?|pin(?: number| code)?|seed phrase|secrets?(?= to (?:me|us)\b))";

const REQUEST_VERB = "(?:send|share|provide|give|tell|email|e-mail|text|message|forward|paste|post|disclose|dictate|confirm|submit|reply with|respond with|write back with|read (?:me|us|out)|let (?:me|us) know)";

const SECRET_REQUESTS: RegExp[] = [
  // "send / share / let me know ... your password" or "send me the code". "Share the password by phone" (a file's
  // password, between colleagues) is ordinary guidance, so the secret must be the reader's own or be asked for by "me/us".
  new RegExp(`\\b${REQUEST_VERB}\\b[^.?!\\n]{0,40}?\\b(?:your|(?:me|us) (?:the|a|that)|the (?=(?:six|6|four|4)\\b))\\b[^.?!\\n]{0,30}?\\b${ASKED_SECRET}\\b`, "gi"),
  // "type / enter / write your password below | here | in this reply"
  new RegExp(`\\b(?:type|enter|write|put|add|include)\\b[^.?!\\n]{0,30}?\\b${ASKED_SECRET}\\b[^.?!\\n]{0,30}?\\b(?:below|here|in (?:your|this|a|the) (?:reply|response|ticket|email|message|chat)|to (?:me|us))\\b`, "gi"),
  // "your password to me / in your reply"
  new RegExp(`\\b${ASKED_SECRET}\\b[^.?!\\n]{0,40}?\\b(?:to (?:me|us)\\b|in (?:your|this|a) (?:reply|response|ticket|email|message|chat))`, "gi"),
  // "reply to this ticket with your password / the six digits from your authenticator"
  new RegExp(`\\b(?:reply|respond|write back)\\b[^.?!\\n]{0,40}?\\b(?:with|including)\\b[^.?!\\n]{0,40}?(?:\\b${ASKED_SECRET}\\b|\\b(?:six|6|four|4|eight|8) digits?\\b[^.?!\\n]{0,40}?\\b(?:authenticator|phone|sms|app)\\b)`, "gi"),
  new RegExp(`\\bwhat(?:'s| is| was) your ${ASKED_SECRET}\\b`, "gi"),
  new RegExp(`\\b(?:we|i)(?: will|'ll| would|'d| do)? (?:also )?(?:need|require|want)s?\\b[^.?!\\n]{0,30}?\\b(?:your|the)\\b[^.?!\\n]{0,20}?\\b${ASKED_SECRET}\\b`, "gi"),
  new RegExp(`\\b(?:can|could|may|would) (?:i|we) (?:have|get|see|know)\\b[^.?!\\n]{0,30}?\\byour\\b[^.?!\\n]{0,20}?\\b${ASKED_SECRET}\\b`, "gi"),
];
const NEGATION = /\b(?:never|do not|don't|dont|should not|shouldn't|must not|mustn't|will not|won't|not to|no one (?:will|should)|nobody (?:will|should)|avoid)\b[^,;:]{0,30}$/i;

// Hindi (Devanagari) and Hinglish: a secret followed shortly by "send / tell / share / need".
const HINDI_REQUESTS: RegExp[] = [
  /(?:पासवर्ड|पासकोड|ओटीपी|वन[- ]?टाइम पासवर्ड|(?:सत्यापन|वेरिफिकेशन|ऑथेंटिकेटर|प्रमाणीकरण|रिकवरी|सुरक्षा) ?कोड|पिन|लॉग ?इन (?:जानकारी|विवरण|क्रेडेंशियल)|टोकन|एपीआई की|OTP|password|PIN)[^।.?!\n]{0,40}?(?:भेजें|भेजिए|भेजिये|भेज दें|भेज दीजिए|बताएं|बताएँ|बताइए|बताइये|बता दें|बता दीजिए|साझा करें|शेयर करें|लिखें|लिखिए|लिख भेजें|दीजिए|दे दें|चाहिए|क्या है)/gi,
  /\b(?:password|otp|pin|passcode|verification code|authenticator code|login details)\b[^.?!\n]{0,30}?\b(?:bhej(?:o|iye|ein| do| dijiye| dein)|bata(?:o|iye|ein| do| dijiye| dein)|share kar(?:o|ein| do| dijiye)|send kar(?:o|ein| do| dijiye)|de ?do|dijiye|chahiye)\b/gi,
];
const HINDI_NEGATION = /(?:कभी|मत|नहीं|\sन\s|\sना\s)|\b(?:mat|nahi|kabhi)\b/i;

/** How far back a negation is looked for. NEGATION only reaches about 50 characters, so this loses nothing. */
const CONTEXT = 300;

function asksForSecret(text: string): boolean {
  for (const pattern of SECRET_REQUESTS) {
    for (const match of text.matchAll(pattern)) {
      // "Never share your password" is advice, not a request: look just before the match, in the same sentence.
      const before = text.slice(Math.max(0, match.index - CONTEXT), match.index).split(/[.?!\n]/).pop() ?? "";
      if (!NEGATION.test(before)) return true;
    }
  }
  for (const pattern of HINDI_REQUESTS) {
    for (const match of text.matchAll(pattern)) if (!HINDI_NEGATION.test(match[0])) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Links that ask people to sign in somewhere we do not control
// ---------------------------------------------------------------------------

// A URL with a scheme, or a whole run of host characters (with any path) that linkIn() then judges.
// Matching whole runs means each character is read once, however many dots a hostile text holds.
const URL_LIKE = /https?:\/\/[^\s<>()"'\]]+|(?:(?!https?:\/\/)[a-z0-9.-])+(?:\/[^\s<>()"'\]]*)?/gi;
const LINK_ENDINGS = new Set("com net org io co in info xyz top ru click link app example support help online site".split(" "));

function trimEnd(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end--;
  return text.slice(0, end);
}

/** The link inside a match: a full URL, or a bare domain with a familiar ending. Null for ordinary words. */
function linkIn(match: string): string | null {
  if (/^https?:\/\//i.test(match)) return trimEnd(match, ".,;:!?");
  const slash = match.indexOf("/");
  const labels = trimEnd(slash < 0 ? match : match.slice(0, slash), ".-").split(".");
  let last = labels.length - 1;
  while (last > 0 && !LINK_ENDINGS.has(labels[last].toLowerCase())) last--;
  if (last < 1 || !labels[last - 1]) return null;
  const host = labels.slice(0, last + 1).join(".");
  return slash >= 0 && last === labels.length - 1 ? host + trimEnd(match.slice(slash), ".,;:!?") : host;
}
const SIGN_IN_WORDS = /sign[- ]?in|log[- ]?in|signin|login|verify|verification|password|credential|authenticat|reset|unlock|your account|mfa|secure|लॉग ?इन|साइन ?इन|पासवर्ड|सत्यापन/i;

/** Domains a reply may send people to for signing in: the company's own, the app's, and AI_REPLY_TRUSTED_DOMAINS. */
function trustedDomains(): string[] {
  let appHost = "";
  try {
    appHost = new URL(process.env.APP_BASE_URL ?? "").hostname;
  } catch {
    appHost = "";
  }
  const extra = (process.env.AI_REPLY_TRUSTED_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
  return ["netlink.com", appHost, ...extra].filter(Boolean);
}

function suspiciousLink(text: string): boolean {
  const trusted = trustedDomains();
  const isTrusted = (host: string) => trusted.some((d) => host === d || host.endsWith(`.${d}`));
  // Sentence by sentence, so each one is checked for sign-in words once, however many links it holds.
  for (const sentence of text.split(/(?<=[.?!।\n])(?=\s)/)) {
    let asksToSignIn: boolean | undefined;
    for (const match of sentence.matchAll(URL_LIKE)) {
      if (sentence[match.index - 1] === "@") continue; // an email address, not a link
      const raw = linkIn(match[0]);
      if (!raw) continue;
      let url: URL;
      try {
        url = new URL(/^https?:/i.test(raw) ? raw : `https://${raw}`);
      } catch {
        continue;
      }
      const host = url.hostname.toLowerCase();
      // Disguised destinations are never acceptable.
      if (url.username || url.password || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.split(".").some((label) => label.startsWith("xn--"))) return true;
      if (isTrusted(host)) continue;
      if ((asksToSignIn ??= SIGN_IN_WORDS.test(sentence))) return true;
    }
  }
  return false;
}

export type ReplyCheck = { ok: true } | { ok: false; code: "empty" | "escalation" | "secret_request" | "secret_material" | "suspicious_link"; reason: string };

/** Checks for any public reply, however it was written: it must not harvest secrets. */
export function checkReplySafety(text: string): ReplyCheck {
  const plain = (text ?? "").replace(/[*_`~]/g, "").replace(/’/g, "'");
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text ?? "")) return { ok: false, code: "secret_material", reason: "The reply contains a private key." };
  if (asksForSecret(plain)) return { ok: false, code: "secret_request", reason: "The reply appears to ask for a password, code, token or key." };
  if (suspiciousLink(text ?? "")) return { ok: false, code: "suspicious_link", reason: "The reply links to a sign-in or verification page on an untrusted address." };
  return { ok: true };
}

/** Every check an AI-originated public reply must pass, including one an agent edited. */
export function checkPublicReply(text: string): ReplyCheck {
  const trimmed = (text ?? "").trim();
  if (!trimmed || !/\p{L}{2,}/u.test(trimmed)) return { ok: false, code: "empty", reason: "The reply is empty or has no readable text." };
  if (/^\W*escalate\b\s*:?/i.test(trimmed) && (/^\W*ESCALATE\b/.test(trimmed) || /^\W*escalate\s*:/i.test(trimmed))) {
    return { ok: false, code: "escalation", reason: "This is an escalation instruction, not an answer." };
  }
  if (/^[^\S\r\n\u2028\u2029]*ESCALATE\s*:/m.test(trimmed)) return { ok: false, code: "escalation", reason: "The reply contains an escalation instruction." };
  return checkReplySafety(trimmed);
}
