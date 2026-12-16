import { ensureBridgeTheme } from "./bridge-theme";
import { boardPostKey, boardPostLinks } from "./canny-post-links";
import { readActiveSearchQuery } from "./canny-query";
import { onSearchContext } from "./search-handler";
import { isLocationCovered } from "./coverage";
import type { SearchContext } from "./types";

const STYLE_ID = "vrcfb-augment-style";
const META_CLASS = "vrcfb-post-meta";
const HIGHLIGHT_NAME = "vrcfb-search";

const AUGMENT_CSS = `
.${META_CLASS} {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 7px;
  width: fit-content;
  max-width: 100%;
  margin-top: 3px;
  color: var(--vrcfb-muted);
  font-size: 12px;
  line-height: 1.4;
}
.${META_CLASS} .vrcfb-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
}
.${META_CLASS} .vrcfb-sep {
  opacity: 0.55;
}
.${META_CLASS} .vrcfb-avatar {
  width: 16px;
  height: 16px;
  border-radius: 999px;
  object-fit: cover;
  flex-shrink: 0;
}
.${META_CLASS} .vrcfb-avatar-placeholder {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--vrcfb-selected);
  color: var(--vrcfb-accent);
  font-size: 9px;
  font-weight: 650;
  text-transform: uppercase;
}
.${META_CLASS} .vrcfb-author {
  color: var(--vrcfb-text);
  font-weight: 550;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 200px;
}
.${META_CLASS} time { white-space: nowrap; }
::highlight(${HIGHLIGHT_NAME}) {
  background-color: #ffe8ac;
  color: #31270f;
}
`;

type PostMeta = {
  authorName: string;
  avatarURL: string;
  createdLabel: string;
  createdISO: string;
};

export type { PostMeta };

const metaByPost = new Map<string, PostMeta>();

function readString(obj: unknown, key: string): string {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return "";
  }
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === "string" ? value.trim() : "";
}

function formatCreatedAt(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    return "";
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

function extractTerms(query: string): string[] {
  if (!query) {
    return [];
  }

  const terms: string[] = [];
  let rest = query;

  rest = rest.replace(/"([^"]+)"/g, (_match, phrase: string) => {
    const trimmed = phrase.trim();
    if (trimmed) {
      terms.push(trimmed);
    }
    return " ";
  });

  rest = rest
    .replace(/[A-Za-z_][\w.]*\s*:/g, " ")
    .replace(/\b(?:AND|OR|NOT|TO)\b/g, " ")
    .replace(/[()[\]{}^~]/g, " ");

  for (const rawToken of rest.split(/\s+/)) {
    const trimmed = rawToken
      .replace(/^[+\-*?]+|[+\-*?]+$/g, "")
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (trimmed.length >= 2) {
      terms.push(trimmed);
    }
  }

  return [...new Set(terms.filter((term) => term.length > 0))];
}

function ensureStyles(target: Window & typeof globalThis): void {
  ensureBridgeTheme(target.document);
  if (target.document.getElementById(STYLE_ID)) {
    return;
  }
  const style = target.document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = AUGMENT_CSS;
  target.document.documentElement.appendChild(style);
}

function appendSeparator(doc: Document, parent: HTMLElement): void {
  const sep = doc.createElement("span");
  sep.className = "vrcfb-sep";
  sep.setAttribute("aria-hidden", "true");
  sep.textContent = "·";
  parent.appendChild(sep);
}

export function postMetaFromHit(hit: Record<string, unknown>): PostMeta {
  const author = hit.author;
  return {
    authorName: readString(author, "name"),
    avatarURL: readString(author, "avatarURL"),
    createdLabel: formatCreatedAt(hit.created),
    createdISO: typeof hit.created === "string" ? hit.created : "",
  };
}

export function buildPostMeta(doc: Document, meta: PostMeta): HTMLElement {
  const group = doc.createElement("span");
  group.className = META_CLASS;

  if (meta.authorName) {
    const chip = doc.createElement("span");
    chip.className = "vrcfb-chip";

    if (meta.avatarURL) {
      const avatar = doc.createElement("img");
      avatar.className = "vrcfb-avatar";
      avatar.src = meta.avatarURL;
      avatar.alt = "";
      avatar.loading = "lazy";
      avatar.referrerPolicy = "no-referrer";
      chip.appendChild(avatar);
    } else {
      const placeholder = doc.createElement("span");
      placeholder.className = "vrcfb-avatar vrcfb-avatar-placeholder";
      placeholder.setAttribute("aria-hidden", "true");
      placeholder.textContent = meta.authorName.slice(0, 1);
      chip.appendChild(placeholder);
    }

    const author = doc.createElement("span");
    author.className = "vrcfb-author";
    author.textContent = meta.authorName;
    chip.appendChild(author);

    group.appendChild(chip);
  }

  if (meta.createdLabel) {
    if (meta.authorName) appendSeparator(doc, group);

    const chip = doc.createElement("span");
    chip.className = "vrcfb-chip";
    const created = doc.createElement("time");
    created.textContent = meta.createdLabel;
    if (meta.createdISO) {
      created.dateTime = meta.createdISO;
    }
    chip.appendChild(created);
    group.appendChild(chip);
  }

  return group;
}

function augmentAll(target: Window & typeof globalThis): void {
  for (const link of boardPostLinks(target.document)) {
    const meta = metaByPost.get(boardPostKey(link));
    const existing = link.querySelector(`.${META_CLASS}`);
    if (!meta || (!meta.authorName && !meta.createdLabel)) {
      existing?.remove();
    } else if (!existing) {
      const body = link.querySelector(".postListItemBody, .body") ?? link.firstElementChild ?? link;
      body.appendChild(buildPostMeta(target.document, meta));
    }
  }
}

type HighlightCtor = new (...ranges: Range[]) => unknown;

function applyHighlights(target: Window & typeof globalThis): void {
  const cssApi = (target as unknown as { CSS?: { highlights?: Map<string, unknown> } })
    .CSS;
  const HighlightClass = (target as unknown as { Highlight?: HighlightCtor })
    .Highlight;
  if (!cssApi?.highlights || typeof HighlightClass !== "function") {
    return;
  }

  cssApi.highlights.delete(HIGHLIGHT_NAME);
  const activeTerms = extractTerms(readActiveSearchQuery(target));
  if (activeTerms.length === 0) {
    return;
  }

  const ranges: Range[] = [];
  const pattern = new RegExp(
    activeTerms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "giu",
  );

  for (const link of boardPostLinks(target.document)) {
    const walker = target.document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      if (!node.parentElement?.closest(`mark, .${META_CLASS}`)) {
        const text = node.nodeValue ?? "";
        for (const match of text.matchAll(pattern)) {
          const range = target.document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          ranges.push(range);
        }
      }
      node = walker.nextNode();
    }
  }

  if (ranges.length > 0) {
    cssApi.highlights.set(HIGHLIGHT_NAME, new HighlightClass(...ranges));
  }
}

export function installListAugment(
  target: Window & typeof globalThis = window,
): void {
  ensureStyles(target);

  let scheduled = false;
  const refresh = (): void => {
    if (scheduled) {
      return;
    }
    scheduled = true;
    target.requestAnimationFrame(() => {
      scheduled = false;
      if (!isLocationCovered(target)) {
        return;
      }
      augmentAll(target);
      applyHighlights(target);
    });
  };

  onSearchContext((context: SearchContext) => {
    // Facet refreshes can return a different page from the one Canny is showing.
    for (const post of context.cannyResponse.result?.posts ?? []) {
      const urlName = readString(post, "urlName");
      const board = readString(post.board, "urlName") || readString(context.cannyBody, "currentBoard");
      if (board && urlName) metaByPost.set(`${board}/${urlName}`, postMetaFromHit(post));
    }
    refresh();
  });

  const observer = new MutationObserver(refresh);
  observer.observe(target.document.documentElement, {
    childList: true,
    subtree: true,
  });
}
