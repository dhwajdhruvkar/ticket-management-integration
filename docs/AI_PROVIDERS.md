# AI providers

Netlink Support sends each AI request to **one** chat provider. All settings are
server-side environment variables. Nothing here is needed to run the app: with no
provider configured it uses its offline rules and template.

## Choosing the provider

| `LLM_PROVIDER` | Required variables | Optional |
|---|---|---|
| `azure-openai` | `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY` | `AZURE_OPENAI_CHAT_DEPLOYMENT`, `AZURE_OPENAI_API_VERSION` |
| `gemini` | `GEMINI_API_KEY` | `GEMINI_MODEL` |
| `groq` | `GROQ_API_KEY` | `GROQ_MODEL` |
| `openai` | `OPENAI_API_KEY`, `OPENAI_MODEL` | |
| `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | `ANTHROPIC_WORKSPACE_ID` |

- With `LLM_PROVIDER` unset, the first configured provider in the order above is
  used. Set it explicitly so the choice never depends on which keys exist.
- A provider that is selected but misconfigured, or that fails, is **not**
  replaced by another one. Classification, tags, summaries and risk fall back to
  the built-in rules; a resolution becomes an offline-template **draft** that is
  never sent automatically; translation returns the original text. A key whose
  model or endpoint is missing counts as misconfigured.
- `LLM_TIMEOUT_MS` (default 30000, maximum 120000) covers the whole exchange,
  including reading the response body, for every provider.
- Only a reply the provider reports as finished is used. Cut-off, declined,
  queued, cancelled, empty or unrecognised replies count as failures.
- Requests are never retried automatically, so one request is billed at most once.

## OpenAI

Uses the official `openai` SDK and the Responses API with `store: false`. Set
`OPENAI_MODEL` to a model your account can use; the app does not assume one.

## Anthropic Claude

Uses the official `@anthropic-ai/sdk` and the Messages API.

- `ANTHROPIC_MODEL` is the exact model id, for example `claude-haiku-5-5` (lowest
  cost), `claude-sonnet-5-5` or `claude-opus-5-5` (most capable, highest cost).
  Check current prices before choosing.
- `ANTHROPIC_WORKSPACE_ID` (`wrkspc_...`) is sent as the `anthropic-workspace-id`
  header. A key scoped to one workspace does not need it; leave it empty. A key
  that is not tied to one workspace needs it. If you set it for a scoped key it
  must be that key's workspace, otherwise requests fail.

## Local setup

Add the variables to `.env.local` (ignored by Git), then restart `npm run dev`.

## Vercel setup

Project → Settings → Environment Variables. Add `LLM_PROVIDER` and the variables
for that provider to the environments you want (mark keys as Sensitive), then
redeploy. `GET /api/v1/health` shows `features.openai` and `features.anthropic`
as `true` when their required variables are present. That confirms presence only,
not that the key works.

## What the provider does and does not change

Used by: ticket classification and priority, tags, resolution drafts,
conversation summaries, translation, change risk and root-cause suggestions.
Azure OpenAI embeddings (knowledge-base retrieval) are paid calls too and pass
the same gate; when refused, the built-in word-matching embedder is used.

Not affected: agent and department suggestions. Public-only retrieval, requester
privacy, agent review, security and priority holds, reply safety checks and audit
logging run in the application and apply to every provider.

## When a paid call is allowed

Every external call goes through `src/server/ai/gate.ts`. All of these must hold:

1. `DEMO_MODE=false`. In demo mode nothing is ever sent.
2. The caller is not one of the public demo identities.
3. The organization id is listed in `AI_ENABLED_TENANTS` (empty by default), and
   it is not the internal demo organization while `PUBLIC_DEMO_AUTH=true`.
4. The usage limits are valid and not exhausted.

| Variable | Default | Meaning |
|---|---|---|
| `AI_ENABLED_TENANTS` | empty | Comma-separated organization ids allowed to spend |
| `AI_USER_REQUESTS_PER_MINUTE` | 10 | Per signed-in user, API key or channel |
| `AI_TENANT_DAILY_REQUESTS` | 200 | Per organization per UTC day |
| `AI_TENANT_DAILY_TOKENS` | 500000 | Input plus output tokens per organization per UTC day |
| `AI_TENANT_CONCURRENCY` | 3 | Simultaneous requests (at most 50) |
| `AI_MAX_OUTPUT_TOKENS` | 4000 | Per reply, 256 to 16000 |

A limit of `0` blocks everything. Anything that is not a whole number turns live
AI off. Counters live in the database (the existing `PublicRateLimit` table), so
all instances share them. Each call adds an `ai.call` audit entry with the
operation, provider, model, outcome and token counts, never the text. The token
limit reserves a worst-case estimate before the call; it is not a money limit, so
also set a spend limit in the provider's console.

## Automatic replies

Off. Every answer is a draft that an agent reads, may edit, and approves or
rejects. `AI_AUTO_SEND_ENABLED=true` would allow high-confidence model answers to
be sent; leave it unset. The offline template is never sent automatically.

## Reply safety

Every public reply or resolution note by staff, AI-drafted or typed, is refused if
it asks for a password, code, token or key (English, Hindi, Hinglish) or links to
a sign-in or verification page outside `netlink.com`, the `APP_BASE_URL` host or
`AI_REPLY_TRUSTED_DOMAINS`. This is pattern matching and can be evaded by unusual
wording; agent review remains the real control.

## What leaves the application

Before any external call, likely passwords, codes, keys, tokens, private keys,
credentials in URLs, email addresses, phone numbers, card, bank and national ID
numbers are replaced with placeholders. Published knowledge-base text keeps its
support addresses and numbers. Summaries omit internal notes and use roles
instead of names.

This is **not anonymization**. Names in free text, addresses, employee numbers,
health or salary details, screenshots described in words and secrets in unusual
formats are sent as written. Check this against your data-protection obligations.

Size limits per operation are in `src/server/ai/limits.ts`. Oversized input is
refused or handled by the built-in rules, not cut; long articles are reduced to
their most relevant sentences.
