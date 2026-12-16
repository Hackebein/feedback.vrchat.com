type PostQueries = Record<string, unknown>;

function postQueryKeyHasSearch(key: string): boolean {
  try {
    const parsed = JSON.parse(key) as { textSearch?: unknown };
    return (
      typeof parsed.textSearch === "string" && parsed.textSearch.trim().length > 0
    );
  } catch {
    return key.includes('"textSearch"') || key.includes("textSearch");
  }
}

export function stripSearchPostQueries(data: Record<string, unknown>): number {
  const postQueries = data.postQueries;
  if (!postQueries || typeof postQueries !== "object" || Array.isArray(postQueries)) {
    return 0;
  }

  const queries = postQueries as PostQueries;
  let removed = 0;
  for (const key of Object.keys(queries)) {
    if (!postQueryKeyHasSearch(key)) {
      continue;
    }
    delete queries[key];
    removed += 1;
  }
  return removed;
}
