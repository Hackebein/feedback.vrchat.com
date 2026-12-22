import { getSort, needsListRefresh } from "./filter-state";
import type { CannySearchBody } from "./types";

function decodeSearchParam(raw: string): string {
  let value = raw.replace(/\+/g, " ");
  for (let pass = 0; pass < 2; pass += 1) {
    try {
      const decoded = decodeURIComponent(value);
      if (decoded === value) {
        break;
      }
      value = decoded;
    } catch {
      break;
    }
  }
  return value.trim();
}

function readSearchParam(raw: string | null): string {
  if (!raw) {
    return "";
  }
  return decodeSearchParam(raw);
}

function readBoardSlug(pathname: string): string | null {
  const slug = pathname.replace(/^\/+|\/+$/g, "").split("/")[0] ?? "";
  if (!slug || slug === "admin" || slug === "search") {
    return null;
  }
  return slug;
}

type BoardLike = { urlName?: string; _id?: string; name?: string };

type ReduxStore = {
  getState: () => Record<string, unknown>;
};

/** Sort string Canny uses as the postQueries key while a text search is active. */
export const CANNY_SEARCH_SORT = "relevance";
export const BOARD_TOOLBAR_CLASS = "vrcfb-board-toolbar";

export function findBoardSearchInput(doc: Document): HTMLInputElement | null {
  return doc.querySelector<HTMLInputElement>(
    '.mainContainer input[aria-label="Search this board"]',
  ) ?? doc.querySelector<HTMLInputElement>(
    '.searchContainer input[placeholder="Search…"]',
  );
}

export function findBoardToolbar(doc: Document): HTMLElement | null {
  const input = findBoardSearchInput(doc);
  if (!input) return null;
  const mountedToolbar = input.closest<HTMLElement>(`.${BOARD_TOOLBAR_CLASS}, .searchBar`);
  if (mountedToolbar) return mountedToolbar;

  const main = input.closest(".mainContainer");
  const nativeSort = main?.querySelector('button[aria-label="Sort and filter posts"]');
  for (let parent = input.parentElement; parent && parent !== main; parent = parent.parentElement) {
    if ((nativeSort && parent.contains(nativeSort)) || parent.nextElementSibling?.matches(".postList")) {
      parent.classList.add(BOARD_TOOLBAR_CLASS);
      return parent;
    }
  }
  return null;
}

/**
 * Redux postQueries key sort: Canny's search list is always keyed by
 * `relevance`, while board browsing uses the sidebar/URL sort.
 */
export function cannyListSortKey(
  textSearch: string,
  sidebarSort: string,
  urlSort = "",
): string {
  if (textSearch.trim()) {
    return CANNY_SEARCH_SORT;
  }
  return sidebarSort.trim() || urlSort.trim();
}

/**
 * Live query from the Search box when it is on the page (including empty,
 * so a leftover `?search=` does not keep searching after the user clears).
 * Falls back to the URL only before the input exists (first paint / load).
 */
export function readActiveSearchQuery(
  target: Window & typeof globalThis,
): string {
  const input = findBoardSearchInput(target.document);
  if (input) {
    return input.value.trim();
  }
  const url = new URL(target.location.href);
  return readSearchParam(url.searchParams.get("search"));
}

const POST_TITLE = '.createPostFormV2 [aria-label="Post Title"]';
const POST_DETAILS = '.createPostFormV2 [aria-label="Details"]';
export const INLINE_DRAFT_FIELDS = `${POST_TITLE}, ${POST_DETAILS}`;

/** Canny keeps the board search in the URL while Similar feedback is open.
 * A slow search can commit after a field was cleared. Drop cleared fields
 * without sending new keystrokes before Canny commits them. */
export function readFacetQuery(target: Window & typeof globalThis): string {
  const form = target.history.state?.usr?.createForm;
  const field = (value: unknown, selector: string): string => {
    if (typeof value !== "string" || !value) return "";
    const input = target.document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    return input?.value === "" ? "" : value;
  };
  const title = field(form?.title, POST_TITLE);
  const details = field(form?.details, POST_DETAILS);
  if (title || details) return `${title} ${details}`.trim();
  return readSearchParam(new URL(target.location.href).searchParams.get("search"));
}

export function readBoardSlugFromPage(
  target: Window & typeof globalThis,
): string | null {
  return readBoardSlug(new URL(target.location.href).pathname);
}

function readBoardFromState(
  store: ReduxStore | null,
  boardSlug: string | null,
): BoardLike | undefined {
  if (!boardSlug || !store) {
    return undefined;
  }
  const boards = store.getState().boards as
    | { items?: Record<string, BoardLike> }
    | undefined;
  return boards?.items?.[boardSlug];
}

export function buildPostQueryParams(
  target: Window & typeof globalThis,
  store: ReduxStore | null,
): Record<string, unknown> | null {
  const textSearch = readActiveSearchQuery(target);
  const boardSlug = readBoardSlugFromPage(target);

  // The bridge now drives every list view, so a refresh is meaningful whenever
  // there is a text query, a board context, an active sidebar filter, or a
  // non-default sort.
  if (!textSearch && !boardSlug && !needsListRefresh()) {
    return null;
  }

  const url = new URL(target.location.href);
  const board =
    readBoardFromState(store, boardSlug) ??
    (boardSlug ? { urlName: boardSlug } : undefined);

  const params: Record<string, unknown> = { textSearch };
  if (board) {
    params.currentBoard = board;
  }

  const sort = cannyListSortKey(
    textSearch,
    getSort(),
    url.searchParams.get("sort") ?? "",
  );
  if (sort) {
    params.sort = sort;
  }

  return params;
}

export function buildCannySearchBody(
  target: Window & typeof globalThis,
  queryParams: Record<string, unknown>,
): CannySearchBody {
  const textSearch = String(queryParams.textSearch ?? "").trim();
  const board = queryParams.currentBoard as BoardLike | undefined;
  const boardSlug = board?.urlName ?? readBoardSlugFromPage(target) ?? undefined;

  const body: CannySearchBody = {
    __host: "feedback.vrchat.com",
    textSearch,
    pages:
      typeof queryParams.pages === "number" && Number.isFinite(queryParams.pages)
        ? Math.trunc(queryParams.pages)
        : 1,
    status: "",
  };

  if (boardSlug) {
    body.currentBoard = boardSlug;
  }

  const sort = queryParams.sort;
  if (typeof sort === "string" && sort.trim()) {
    body.sort = sort.trim();
  }

  return body;
}

export function triggerSearchViaHistory(
  target: Window & typeof globalThis,
  query: string,
): void {
  const encoded = encodeURIComponent(query);

  const navigate = (searchValue: string | null): void => {
    const next = new URL(target.location.href);
    if (searchValue) {
      next.searchParams.set("search", searchValue);
    } else {
      next.searchParams.delete("search");
    }
    const nextUrl = next.toString();
    if (nextUrl === target.location.href) {
      return;
    }
    target.history.replaceState(target.history.state, "", nextUrl);
    target.dispatchEvent(new PopStateEvent("popstate", { bubbles: true }));
  };

  navigate(null);
  target.setTimeout(() => navigate(encoded), 50);
}

/**
 * Fill an empty Search box from a known query (boot). Never overwrite text
 * the user has already typed or cleared.
 */
export function syncSearchInputValue(
  target: Window & typeof globalThis,
  query: string,
): void {
  const input = findBoardSearchInput(target.document);
  if (!input || input.value.trim() === query || input.value.trim() !== "") {
    return;
  }

  const prototype = Object.getPrototypeOf(input) as HTMLInputElement;
  const valueSetter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (valueSetter) {
    valueSetter.call(input, query);
  } else {
    input.value = query;
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}
