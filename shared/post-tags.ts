export const LEGACY_TAGS_FIELD = "aiCategories";

export function readPostTags(post: Record<string, unknown>): string[] {
  const raw = post.tags ?? post[LEGACY_TAGS_FIELD];
  if (!Array.isArray(raw)) return [];
  const tags: string[] = [];
  for (const value of raw) {
    if (typeof value === "string" && value.trim()) tags.push(value.trim());
  }
  return tags;
}
