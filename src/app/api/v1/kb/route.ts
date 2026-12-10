import { asAiCaller } from "@/server/ai/gate";
import {
  fail,
  listOptionsFromPagination,
  ok,
  paginated,
  parsePagination,
  readJson,
} from "@/server/http";
import { isResponse, requirePermission } from "@/server/guards";
import { isAgentRole } from "@/server/auth/rbac";
import { createArticle, listArticles, type NewArticleInput } from "@/server/services/kbService";
import type { ArticleRow } from "@/server/domain/models";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// =============================================================================
// /api/v1/kb — knowledge base articles.
//
// GET lists articles (public subset for requesters via ?public=1); POST creates
// an article, embedding it for vector retrieval (gated by kb.write).
// =============================================================================

export async function GET(req: Request) {
  const ctx = await requirePermission(req, "kb.read");
  if (isResponse(ctx)) return ctx;

  const url = new URL(req.url);
  const where: Partial<ArticleRow> = {};
  const status = url.searchParams.get("status");
  if (status) where.status = status as ArticleRow["status"];
  if (url.searchParams.get("public") === "1") where.isPublic = true;

  // Requesters get the published, public subset regardless of what they asked
  // for: drafts and internal runbooks are not theirs to read.
  if (!isAgentRole(ctx.role)) {
    where.status = "published";
    where.isPublic = true;
  }
  const parsed = parsePagination(req, {
    defaultSortBy: "title",
    defaultSortDir: "asc",
    allowedSortBy: [
      "title",
      "category",
      "status",
      "version",
      "createdAt",
      "updatedAt",
    ] as const,
  });
  if (!parsed.ok) return parsed.response;
  const pagination = parsed.value;
  const result = await listArticles(
    ctx.tenantId,
    where,
    listOptionsFromPagination<ArticleRow>(pagination)
  );
  return paginated(result.data, result.total, pagination);
}

export async function POST(req: Request) {
  const ctx = await requirePermission(req, "kb.write");
  if (isResponse(ctx)) return ctx;
  const body = await readJson<NewArticleInput>(req);
  if (!body?.title || !body?.content) return fail("title and content are required.");
  // A non-boolean (for example the string "false") must not be read as "public".
  if (body.isPublic !== undefined && typeof body.isPublic !== "boolean") return fail("isPublic must be true or false.");
  const article = await asAiCaller(ctx, () => createArticle(ctx.tenantId, body));
  return ok(article, { status: 201 });
}
