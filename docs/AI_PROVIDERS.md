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
  never sent automatically; translation returns the original text.
- `LLM_TIMEOUT_MS` (default 30000, maximum 120000) applies to every provider.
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
- A declined (`refusal`) or cut-off response counts as a failure.

## Local setup

Add the variables to `.env.local` (ignored by Git), then restart `npm run dev`.

## Vercel setup

Project → Settings → Environment Variables. Add `LLM_PROVIDER` and the variables
for that provider to the environments you want (mark keys as Sensitive), then
redeploy. `GET /api/v1/health` shows `features.openai` and `features.anthropic`
as `true` when their required variables are present. That confirms presence only,
not that the key works.

## What the provider does and does not change

Used by: ticket classification and priority, tags, resolution drafts and replies,
conversation summaries, translation, change risk and root-cause suggestions.

Not affected: knowledge-base retrieval (Azure OpenAI embeddings or the built-in
word-matching fallback), agent and department suggestions, problem clustering.
Public-only retrieval, requester privacy, agent review, security and priority
holds, reply safety checks and audit logging run in the application and apply to
every provider.

## Before turning on a paid provider

- Ticket text, and internal notes for agent summaries, are sent to that provider.
  There is no redaction.
- A new ticket can make up to three model calls (classification, tags, answer).
- There is no spend limit in the app. Set one in the provider's console.
- Anyone who can use the public demo sign-in can trigger these calls.
