export function readPostTags({ tags }: Record<string, unknown>): string[] {
  if (!Array.isArray(tags)) return [];
  const values: string[] = [];
  for (const value of tags) {
    if (typeof value === "string" && value.trim()) values.push(value.trim());
  }
  return values;
}
