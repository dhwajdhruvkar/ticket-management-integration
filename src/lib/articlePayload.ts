// What the knowledge-base editor sends. Visibility is included for a new article,
// and for an edit ONLY when the author changed it, so editing text can never
// publish an internal article by accident.

export interface ArticleFormValues {
  title: string;
  content: string;
  category: string;
  tags: string;
  isPublic: boolean;
}

export function buildArticlePayload(form: ArticleFormValues, original?: { isPublic: boolean }) {
  return {
    title: form.title,
    content: form.content,
    category: form.category,
    tags: form.tags.split(",").map((t) => t.trim()).filter(Boolean),
    ...(!original || original.isPublic !== form.isPublic ? { isPublic: form.isPublic } : {}),
  };
}
