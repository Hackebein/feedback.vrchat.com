const POST_LINK_SELECTOR = ".postList a.postLink, :is(.postListItem, .postListItemV2) a[href*='/p/']";

export function boardPostLinks(doc: Document): HTMLAnchorElement[] {
  return Array.from(doc.querySelectorAll<HTMLAnchorElement>(POST_LINK_SELECTOR))
    .filter((link) => !link.closest("#vrcfb-roadmap"));
}

export function boardPostKey(link: HTMLAnchorElement): string {
  const match = /^\/([^/]+)\/p\/([^/]+)/.exec(link.pathname);
  if (!match) return "";
  const [, board, slug] = match;
  try {
    return `${decodeURIComponent(board)}/${decodeURIComponent(slug)}`;
  } catch {
    return `${board}/${slug}`;
  }
}
