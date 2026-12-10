// Removes likely secrets and personal data before text leaves for a model
// provider. This is pattern matching: it reduces exposure, it does NOT anonymize.
// Names, addresses, free-text descriptions of people and unusual secret formats
// pass through.

type Rule = [RegExp, string | ((match: string, ...groups: string[]) => string)];

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

const SECRETS: Rule[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key]"],
  // A signed token. The two later parts are optional in the pattern so a run without them is consumed once, not retried.
  [/\beyJ[A-Za-z0-9_-]{5,}(\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b)?/g, (m, rest) => (rest ? "[token]" : m)],
  [/\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{30,}|gsk_[A-Za-z0-9]{20,}|nls?_[A-Za-z0-9_-]{20,})\b/g, "[api key]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g, "$1 [token]"],
  // "password is X", "pwd: X", "OTP = 123456"
  [/\b(password|passwd|pwd|passcode|secret|token|api[ _-]?key|otp|pin|mfa code|verification code|recovery code)(\s*(?:is|was|:|=)\s*)(?!\[)("[^"\n]+"|'[^'\n]+'|[^\s,;]+)/gi, "$1$2[redacted]"],
  [/(पासवर्ड|ओटीपी|पिन)(\s*(?:है|:|=)?\s*)([!-~]{4,})/g, "$1$2[redacted]"],
  // credentials inside URLs
  [/(?<=[a-z0-9+.-]:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "[redacted]@"],
  [/([?&#](?:access_token|token|api_?key|key|password|pwd|secret|sig|signature|code|auth|session(?:id)?)=)[^&#\s]+/gi, "$1[redacted]"],
];

const PERSONAL: Rule[] = [
  [/\b(?:\d[ -]?){12,18}\d\b/g, (m) => (luhn(m.replace(/\D/g, "")) ? "[card number]" : m)],
  [/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g, "[bank account]"],
  [/\b[A-Z]{4}0[A-Z0-9]{6}\b/g, "[bank code]"],
  [/\b(a\/c|account)(\s*(?:no\.?|number)?\s*(?:is|:|#|=)?\s*)\d{8,18}\b/gi, "$1$2[bank account]"],
  [/\b\d{3}-\d{2}-\d{4}\b/g, "[id number]"],
  [/\b\d{4} \d{4} \d{4}\b/g, "[id number]"],
  [/\b[A-Z]{5}\d{4}[A-Z]\b/g, "[id number]"],
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]"], // start of a run only: linear
  [/(?<![\w.])\+?\d[\d ()-]{8,30}\d(?![\w.])/g, (m) => (m.replace(/\D/g, "").length >= 10 && m.replace(/\D/g, "").length <= 15 ? "[phone]" : m)],
];

const apply = (text: string, rules: Rule[]) => rules.reduce((out, [pattern, to]) => out.replace(pattern, to as string), text);

/** Secrets only: for published knowledge-base text, whose support addresses and numbers are meant to be quoted. */
export const redactSecrets = (text: string): string => apply(text, SECRETS);

/** Secrets and personal data: for everything a user or ticket wrote. */
export const redact = (text: string): string => apply(redactSecrets(text), PERSONAL);
