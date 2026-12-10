// =============================================================================
// Centralized server configuration and feature detection.
//
// Every external capability (Postgres, Azure OpenAI, Redis, Entra ID, MS Graph,
// Blob storage) is OPTIONAL. The app reads these once here and exposes simple
// boolean feature flags so the rest of the server can degrade gracefully:
//   - no DATABASE_URL  -> in-memory/JSON store
//   - no Azure OpenAI  -> hashed-embedding + offline template
//   - no Redis         -> in-process job scheduler
//   - no Entra ID      -> explicit public demo auth or API-key-only access
//   - no Azure Blob    -> local attachments in demo mode, disabled otherwise
// This is what lets the production architecture run as a zero-infra demo.
// =============================================================================

export type DataDriver = "memory" | "prisma";
export type EmailProvider = "graph" | "brevo" | "none";
export type AuthMode =
  | "demo"
  | "public-demo"
  | "organization"
  | "public-demo+organization"
  | "entra"
  | "entra+organization"
  | "api-key-only";
export type AttachmentStorageMode = "local" | "azure" | "database" | "disabled";

/** Vercel request bodies are about 4.5 MB, so database-backed attachments are capped here. */
export const DATABASE_ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;

export function resolveAuthMode(
  demoMode: boolean,
  entraConfigured: boolean,
  publicDemoAuth = false,
  localAccountAuth = false
): AuthMode {
  if (demoMode) return "demo";
  if (entraConfigured) return localAccountAuth ? "entra+organization" : "entra";
  if (publicDemoAuth) return localAccountAuth ? "public-demo+organization" : "public-demo";
  return localAccountAuth ? "organization" : "api-key-only";
}

export function resolveAttachmentStorage(
  demoMode: boolean,
  blobConfigured: boolean,
  requested?: string,
  postgres = false
): AttachmentStorageMode {
  if (blobConfigured) return "azure";
  if (requested === "database" && postgres) return "database";
  return demoMode ? "local" : "disabled";
}

function val(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim().length > 0 ? v.trim() : undefined;
}

function allSet(...names: string[]): boolean {
  return names.every((n) => !!val(n));
}

function positiveInteger(name: string, fallback: number): number {
  const raw = val(name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer.`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

const databaseUrl = val("DATABASE_URL");
const explicitDriver = val("DATA_DRIVER");
const dataDriver: DataDriver =
  explicitDriver === "prisma" && databaseUrl ? "prisma" : "memory";

const azureOpenAI = {
  endpoint: val("AZURE_OPENAI_ENDPOINT"),
  apiKey: val("AZURE_OPENAI_API_KEY"),
  chatDeployment: val("AZURE_OPENAI_CHAT_DEPLOYMENT") ?? "gpt-4o-mini",
  embeddingDeployment: val("AZURE_OPENAI_EMBEDDING_DEPLOYMENT") ?? "text-embedding-3-small",
  apiVersion: val("AZURE_OPENAI_API_VERSION") ?? "2024-10-21",
};

const graph = {
  tenantId: val("MS_GRAPH_TENANT_ID"),
  clientId: val("MS_GRAPH_CLIENT_ID"),
  clientSecret: val("MS_GRAPH_CLIENT_SECRET"),
  mailbox: val("SUPPORT_MAILBOX"),
};

const auth = {
  secret: val("AUTH_SECRET"),
  entraClientId: val("AUTH_MICROSOFT_ENTRA_ID_ID"),
  entraClientSecret: val("AUTH_MICROSOFT_ENTRA_ID_SECRET"),
  entraIssuer: val("AUTH_MICROSOFT_ENTRA_ID_ISSUER"),
};

const blobConnString = val("AZURE_STORAGE_CONNECTION_STRING");

const entraConfigured = allSet(
  "AUTH_MICROSOFT_ENTRA_ID_ID",
  "AUTH_MICROSOFT_ENTRA_ID_SECRET",
  "AUTH_MICROSOFT_ENTRA_ID_ISSUER"
);

// Demo mode keeps the zero-infra fallbacks (anonymous API actor, x-actor
// header, passwordless credential sign-in). It defaults ON for local demos and
// switches OFF automatically once real SSO is configured; DEMO_MODE=true|false
// always wins. Production deployments should set DEMO_MODE=false explicitly.
const demoModeEnv = val("DEMO_MODE");
const demoMode = demoModeEnv !== undefined ? demoModeEnv === "true" : !entraConfigured;
// Unlike DEMO_MODE, this opt-in enables only the allowlisted browser
// credentials provider. API header fallbacks and open webhooks remain off.
const publicDemoAuth = val("PUBLIC_DEMO_AUTH") === "true" && !entraConfigured;
const localAccountAuth = val("LOCAL_ACCOUNT_AUTH") === "true";
const authMode = resolveAuthMode(
  demoMode,
  entraConfigured,
  publicDemoAuth,
  localAccountAuth
);
const attachmentStorage = resolveAttachmentStorage(demoMode, !!blobConnString, val("ATTACHMENT_STORAGE"), dataDriver === "prisma");
// Database mode is capped at 4 MB whatever the configured limit says.
const attachmentMaxBytes = attachmentStorage === "database"
  ? Math.min(positiveInteger("ATTACHMENT_MAX_BYTES", DATABASE_ATTACHMENT_MAX_BYTES), DATABASE_ATTACHMENT_MAX_BYTES)
  : positiveInteger("ATTACHMENT_MAX_BYTES", 10 * 1024 * 1024);

// Shared secret(s) for inbound webhook HMAC (x-webhook-signature). A per-source
// secret overrides the generic one. Absent secrets: webhooks are open in demo
// mode and rejected in production mode.
const webhookSecrets = {
  generic: val("WEBHOOK_SECRET"),
  zendesk: val("ZENDESK_WEBHOOK_SECRET") ?? val("WEBHOOK_SECRET"),
  freshdesk: val("FRESHDESK_WEBHOOK_SECRET") ?? val("WEBHOOK_SECRET"),
};

// Slack: inbound uses Slack's own v0 signing scheme; outbound posts to an
// incoming-webhook URL.
const slack = {
  signingSecret: val("SLACK_SIGNING_SECRET"),
  webhookUrl: val("SLACK_WEBHOOK_URL"),
};

// Brevo (transactional email + inbound parsing) as an alternative to MS Graph.
// Inbound is push (Brevo POSTs parsed mail to /api/webhooks/brevo); outbound
// uses the transactional API. Attachment download needs the API key.
const brevo = {
  apiKey: val("BREVO_API_KEY"),
  inboundSecret: val("BREVO_INBOUND_SECRET"),
  sender: val("BREVO_SENDER") ?? val("SUPPORT_MAILBOX"),
};

// Email provider selection. EMAIL_PROVIDER = graph | brevo | none forces a
// provider; auto/unset prefers Brevo when its API key is present, else Graph
// when Graph is configured, else none. Flips BOTH ingestion (scheduler poll vs
// Brevo webhook) and outbound (sendGraphMail vs sendBrevoMail) so they stay
// symmetric.
const graphConfigured = allSet("MS_GRAPH_TENANT_ID", "MS_GRAPH_CLIENT_ID", "MS_GRAPH_CLIENT_SECRET");
const brevoConfigured = !!brevo.apiKey;
const envProvider = val("EMAIL_PROVIDER");
const emailProvider: EmailProvider =
  envProvider === "graph" || envProvider === "brevo" || envProvider === "none"
    ? envProvider
    : brevoConfigured
    ? "brevo"
    : graphConfigured
    ? "graph"
    : "none";

export const config = {
  dataDriver,
  databaseUrl,
  dataDir: val("DATA_DIR") ?? ".data",
  azureOpenAI,
  graph,
  auth,
  authMode,
  blobConnString,
  demoMode,
  publicDemoAuth,
  localAccountAuth,
  webhookSecrets,
  slack,
  brevo,
  /** Active email provider for ingestion + outbound (graph | brevo | none). */
  emailProvider,
  /** Max upload size for ticket attachments (bytes). */
  attachmentMaxBytes,
  /** Azure Blob container for attachments (when the blob feature is on). */
  attachmentsContainer: val("ATTACHMENTS_CONTAINER") ?? "attachments",
  /** Active attachment backend. Production never falls back to ephemeral disk. */
  attachmentStorage,

  features: {
    postgres: dataDriver === "prisma",
    azureOpenAI: allSet("AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY"),
    // Configured, not necessarily selected: see LLM_PROVIDER and src/server/ai/llm.ts.
    openai: allSet("OPENAI_API_KEY", "OPENAI_MODEL"),
    anthropic: allSet("ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"),
    entraId: entraConfigured,
    publicDemoAuth,
    localAccountAuth,
    graph: graphConfigured,
    blob: !!blobConnString,
    attachments: attachmentStorage !== "disabled",
    // No screenshot-analysis provider is wired; see src/server/ai/screenshotAnalysis.ts.
    screenshotAnalysis: false,
    slackInbound: !!slack.signingSecret,
    slackOutbound: !!slack.webhookUrl,
    brevoInbound: brevoConfigured,
    brevoOutbound: brevoConfigured,
  },
} as const;
