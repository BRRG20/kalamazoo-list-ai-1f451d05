/** A product that already has a generated title and description. */
export function hasGeneratedContent(p: {
  title?: string | null;
  description?: string | null;
  description_style_a?: string | null;
}): boolean {
  return !!(p.title || '').trim() && !!((p.description_style_a || p.description || '').trim());
}
