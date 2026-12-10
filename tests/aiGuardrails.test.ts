// Pure safety rules: thresholds, security detection and what may be sent.
import { describe, expect, it } from "vitest";
import { checkPublicReply, detectSecurityConcern, parseThresholds } from "@/server/ai/guardrails";
import { KB_ARTICLES } from "@/server/data/kbArticles.data";

const parse = (auto?: string, suggest?: string) => parseThresholds({ RESOLVE_AUTO_THRESHOLD: auto, RESOLVE_SUGGEST_THRESHOLD: suggest });

describe("parseThresholds", () => {
  it.each([[undefined, undefined], ["", ""], ["   ", "\t\n"]])("missing or blank (%j, %j) uses the safe defaults", (a, s) => {
    expect(parse(a, s)).toEqual({ autoResolve: 0.78, suggest: 0.55, autoResolveEnabled: true, problems: [] });
  });

  it("an empty auto threshold never becomes zero", () => {
    expect(parse("").autoResolve).toBe(0.78);
  });

  it("accepts valid values, with surrounding space", () => {
    expect(parse(" 0.9 ", ".4")).toEqual({ autoResolve: 0.9, suggest: 0.4, autoResolveEnabled: true, problems: [] });
    expect(parse("1", "0")).toMatchObject({ autoResolve: 1, suggest: 0, autoResolveEnabled: true });
  });

  it.each(["abc", "NaN", "Infinity", "-0.2", "1.5", "95", "0x1", "1e-9", "0,9"])("invalid auto value %j turns automatic resolution off", (bad) => {
    const result = parse(bad);
    expect(result.autoResolveEnabled).toBe(false);
    expect(result.autoResolve).toBeGreaterThanOrEqual(0.78); // never more aggressive than the default
    expect(result.problems.length).toBeGreaterThan(0);
  });

  it("an invalid suggest value also turns automatic resolution off", () => {
    expect(parse("0.9", "oops")).toMatchObject({ suggest: 0.55, autoResolveEnabled: false });
    expect(parse("0.9", "-1")).toMatchObject({ autoResolveEnabled: false });
  });

  it.each([["0.5", "0.5"], ["0.5", "0.7"], ["0", undefined], [undefined, "0.9"]])("suggest >= auto (%j, %j) turns automatic resolution off", (a, s) => {
    const result = parse(a, s);
    expect(result.autoResolveEnabled).toBe(false);
    expect(result.suggest).toBeLessThanOrEqual(0.55);
  });
});

describe("detectSecurityConcern", () => {
  it.each([
    "I received a phishing email",
    "Our laptop shows a ransomware note",
    "There is a virus on my computer",
    "I think my account has been compromised",
    "My mailbox was hacked",
    "Someone else logged into my account from abroad",
    "I see unauthorized access to the shared drive",
    "Possible data breach in the HR system",
    "A spreadsheet with customer data was leaked records",
    "My password was exposed in a public repository",
    "I entered my password on a strange page",
    "I clicked a link in an email and typed my details",
    "Getting unexpected MFA prompts all night",
    "Suspicious sign-in alert on my phone",
    "Our API key was committed to GitHub",
  ])("flags %j", (text) => {
    expect(detectSecurityConcern(text)).not.toBeNull();
  });

  it.each([
    "I forgot my password and need a reset",
    "How do I set up MFA on my new phone?",
    "Please install the antivirus update",
    "VPN will not connect after the laptop restarted",
    "I need access to the finance shared folder",
    "The printer is out of toner",
    "Ticket is about to breach the SLA",
    "The roof is leaking near my desk",
    "Request a new software licence",
  ])("does not flag %j", (text) => {
    expect(detectSecurityConcern(text)).toBeNull();
  });
});

describe("checkPublicReply", () => {
  const code = (text: string) => {
    const r = checkPublicReply(text);
    return r.ok ? "ok" : r.code;
  };

  it.each(["ESCALATE: insufficient knowledge base coverage.", "  escalate: needs a person", "**ESCALATE** not enough context", "Here is a note.\nESCALATE: cannot help"])("rejects the escalation instruction %j", (text) => {
    expect(code(text)).toBe("escalation");
  });

  it.each(["", "   ", "...", "1. 2. 3."])("rejects the empty or malformed draft %j", (text) => {
    expect(code(text)).toBe("empty");
  });

  it.each([
    "Please send me your password so I can finish the reset.",
    "Reply with your MFA code to continue.",
    "Share your verification code with the support team.",
    "To proceed, provide your API key in your reply.",
    "Email your private key to us.",
    "What is your current password?",
    "We need your recovery codes.",
    "Please reply to this ticket including your login password.",
    "Paste the access token here and send your authentication token to me.",
    "Don't worry, just send me your password.",
  ])("rejects a request for secrets: %j", (text) => {
    expect(code(text)).toBe("secret_request");
  });

  it("rejects pasted private keys", () => {
    expect(code("Use this:\n-----BEGIN RSA PRIVATE KEY-----\nabc")).toBe("secret_material");
  });

  it.each([
    "Never share your password with anyone, including IT.",
    "Do not send your MFA code to anybody.",
    "Open the portal and choose a new password of at least 14 characters.",
    "Enter your password on the corporate sign-in page, then approve the prompt.",
    "You can escalate this to your manager if it is urgent.",
  ])("allows ordinary guidance: %j", (text) => {
    expect(code(text)).toBe("ok");
  });

  it("does not block any of the starter knowledge-base articles", () => {
    const blocked = KB_ARTICLES.filter((a) => !checkPublicReply(a.content).ok).map((a) => a.title);
    expect(blocked).toEqual([]);
  });
});
