import Client from "@searchkit/instantsearch-client";
import {
  Fragment,
  type ChangeEvent,
  type FocusEvent,
  type FormEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ClearRefinements,
  Configure,
  Highlight,
  Hits,
  InstantSearch,
  Pagination,
  RefinementList,
  SearchBox,
  SortBy,
  ToggleRefinement,
  useCurrentRefinements,
  useInstantSearch,
  useRange,
  useRefinementList,
  useSearchBox,
  useStats,
} from "react-instantsearch";
import type { Hit, StateMapping, UiState } from "instantsearch.js/es/types";
import type { RefinementListItem } from "instantsearch.js/es/connectors/refinement-list/connectRefinementList";
import qs from "qs";
import historyRouter from "instantsearch.js/es/lib/routers/history";
import { NO_AUTHOR_VALUE, POST_AUTHOR_FACET, POST_AUTHOR_NAME_PREFIX, postAuthorFacetLabel } from "../../shared/post-author-facet";
import { AttachmentTextView } from "./AttachmentTextView";
import {
  FEEDBACK_INDEX,
  RANGE_ATTRS,
  REFINEMENT_LIST_ATTRS,
  TOGGLE_ATTRS,
  rangesFromRoute,
  refinementListsFromRoute,
  refinementListsToRoute,
  routeParamToSortBy,
  sortByToRouteParam,
  togglesFromRoute,
} from "./searchRoute";
import { EmbeddedImageView } from "./EmbeddedImageView";
import {
  filterNestedBoardNodes,
  nestBoardFacetEntries,
} from "./boardHierarchy";
import { aiCategoryDescription, aiCategoryName } from "./featureTree";
import { MarkdownText } from "./MarkdownText";
import { Notifications } from "./Notifications";
import { Analytics } from "./Analytics";
import {
  captureVisiblePost,
  restoreVisiblePost,
  type VisiblePostAnchor,
} from "./preserveVisiblePost";
import { setCurrentSearchParams } from "./searchFilterStore";
import { absoluteFileProxyURL } from "./fileUrl";
import { detectVideoEmbed } from "./videoEmbed";
import { VideoEmbedView } from "./VideoEmbedView";

function tokenizeQuery(q: string): string[] {
  if (!q) return [];
  const out: string[] = [];
  for (const raw of q.split(/\s+/)) {
    const trimmed = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function useQueryTerms(): string[] {
  const { query } = useSearchBox();
  return useMemo(() => tokenizeQuery(query), [query]);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightInline(text: string, terms: string[]): ReactNode {
  if (!text) return text;
  const filtered = terms.filter((t) => t.length > 0);
  if (filtered.length === 0) return text;
  const pattern = new RegExp(
    `(${filtered.map(escapeRegExp).join("|")})`,
    "gi",
  );
  const parts = text.split(pattern);
  return parts.map((part, i) =>
    i % 2 === 1 ? <mark key={i}>{part}</mark> : part,
  );
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function msToDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * InstantSearch range connector drops refinements equal to facet stats min/max and
 * then skips search(); nudge inward by 1ms so an explicit picker choice always applies.
 */
function nudgeEpochRangeBounds(
  lowOk: number | undefined,
  highOk: number | undefined,
  rmin: number | undefined,
  rmax: number | undefined,
): [number | undefined, number | undefined] {
  let lo = lowOk;
  let hi = highOk;
  if (
    lo !== undefined &&
    rmin !== undefined &&
    Number.isFinite(lo) &&
    Number.isFinite(rmin) &&
    lo <= rmin
  ) {
    lo = Math.min(rmin + 1, hi ?? Infinity);
  }
  if (
    hi !== undefined &&
    rmax !== undefined &&
    Number.isFinite(hi) &&
    Number.isFinite(rmax) &&
    hi >= rmax
  ) {
    hi = Math.max(rmax - 1, lo ?? -Infinity);
  }
  if (
    lo !== undefined &&
    hi !== undefined &&
    lo > hi
  ) {
    return [lowOk, highOk];
  }
  return [lo, hi];
}

function EpochMsRangeInput({ attribute }: { attribute: string }) {
  const { start, range, refine, canRefine } = useRange({
    attribute,
    precision: 0,
  });
  const rmin = range.min;
  const rmax = range.max;
  const [fromLocal, setFromLocal] = useState("");
  const [toLocal, setToLocal] = useState("");

  useEffect(() => {
    const [low, high] = start;
    const hasFrom =
      typeof low === "number" &&
      Number.isFinite(low) &&
      low !== -Infinity &&
      rmin !== undefined &&
      low !== rmin;
    const hasTo =
      typeof high === "number" &&
      Number.isFinite(high) &&
      high !== Infinity &&
      rmax !== undefined &&
      high !== rmax;
    setFromLocal(hasFrom ? msToDatetimeLocalValue(low) : "");
    setToLocal(hasTo ? msToDatetimeLocalValue(high) : "");
  }, [start, rmin, rmax]);

  function applyRange(nextFrom: string, nextTo: string): void {
    const trimmedFrom = nextFrom.trim();
    const trimmedTo = nextTo.trim();
    const loMs = trimmedFrom ? new Date(trimmedFrom).getTime() : undefined;
    const hiMs = trimmedTo ? new Date(trimmedTo).getTime() : undefined;
    const lowOk =
      loMs !== undefined && Number.isFinite(loMs) ? Math.floor(loMs) : undefined;
    const highOk =
      hiMs !== undefined && Number.isFinite(hiMs)
        ? Math.floor(hiMs)
        : undefined;
    if (
      lowOk !== undefined &&
      highOk !== undefined &&
      lowOk > highOk
    ) {
      return;
    }
    const [lo, hi] = nudgeEpochRangeBounds(lowOk, highOk, rmin, rmax);
    refine([lo, hi]);
  }

  function attachEpochInputHandlers(which: "from" | "to") {
    return {
      onInput: (e: FormEvent<HTMLInputElement>) => {
        const v = e.currentTarget.value;
        if (which === "from") {
          setFromLocal(v);
          applyRange(v, toLocal);
        } else {
          setToLocal(v);
          applyRange(fromLocal, v);
        }
      },
      onChange: (e: ChangeEvent<HTMLInputElement>) => {
        const v = e.target.value;
        if (which === "from") {
          setFromLocal(v);
          applyRange(v, toLocal);
        } else {
          setToLocal(v);
          applyRange(fromLocal, v);
        }
      },
      onBlur: (e: FocusEvent<HTMLInputElement>) => {
        const v = e.target.value;
        if (which === "from") {
          applyRange(v, toLocal);
        } else {
          applyRange(fromLocal, v);
        }
      },
    };
  }

  return (
    <div className="epoch-ms-range-form">
      <div className="epoch-ms-range-inputs">
        <label className="epoch-ms-range-label">
          <span className="epoch-ms-range-label-text">From</span>
          <input
            type="datetime-local"
            step={60}
            className="epoch-ms-range-datetime"
            value={fromLocal}
            disabled={!canRefine}
            {...attachEpochInputHandlers("from")}
          />
        </label>
        <span aria-hidden className="epoch-ms-range-sep">
          —
        </span>
        <label className="epoch-ms-range-label">
          <span className="epoch-ms-range-label-text">To</span>
          <input
            type="datetime-local"
            step={60}
            className="epoch-ms-range-datetime"
            disabled={!canRefine}
            value={toLocal}
            {...attachEpochInputHandlers("to")}
          />
        </label>
      </div>
    </div>
  );
}

function parseNumericRangeBound(s: string): number | undefined {
  const t = s.trim();
  if (!t) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/** Same layout as EpochMsRangeInput; refines immediately on input change (no Apply/Go button). */
function AutoNumericRangeInput({ attribute }: { attribute: string }) {
  const { start, range, refine, canRefine } = useRange({ attribute });
  const rmin = range.min;
  const rmax = range.max;
  const [minLocal, setMinLocal] = useState("");
  const [maxLocal, setMaxLocal] = useState("");

  useEffect(() => {
    const [low, high] = start;
    const hasMin =
      typeof low === "number" &&
      Number.isFinite(low) &&
      low !== -Infinity &&
      rmin !== undefined &&
      low !== rmin;
    const hasMax =
      typeof high === "number" &&
      Number.isFinite(high) &&
      high !== Infinity &&
      rmax !== undefined &&
      high !== rmax;
    setMinLocal(hasMin ? String(low) : "");
    setMaxLocal(hasMax ? String(high) : "");
  }, [start, rmin, rmax]);

  function applyRange(nextMin: string, nextMax: string): void {
    const lowOk = parseNumericRangeBound(nextMin);
    const highOk = parseNumericRangeBound(nextMax);
    if (
      lowOk !== undefined &&
      highOk !== undefined &&
      lowOk > highOk
    ) {
      return;
    }
    refine([lowOk, highOk]);
  }

  return (
    <div className="epoch-ms-range-form">
      <div className="epoch-ms-range-inputs">
        <label className="epoch-ms-range-label">
          <span className="epoch-ms-range-label-text">From</span>
          <input
            type="text"
            inputMode="decimal"
            className="epoch-ms-range-datetime auto-range-num-input"
            autoComplete="off"
            spellCheck={false}
            aria-label={`${attribute} minimum`}
            placeholder="Min"
            value={minLocal}
            disabled={!canRefine}
            onChange={(e) => {
              const v = e.target.value;
              setMinLocal(v);
              applyRange(v, maxLocal);
            }}
          />
        </label>
        <span aria-hidden className="epoch-ms-range-sep">
          —
        </span>
        <label className="epoch-ms-range-label">
          <span className="epoch-ms-range-label-text">To</span>
          <input
            type="text"
            inputMode="decimal"
            className="epoch-ms-range-datetime auto-range-num-input"
            autoComplete="off"
            spellCheck={false}
            aria-label={`${attribute} maximum`}
            placeholder="Max"
            value={maxLocal}
            disabled={!canRefine}
            onChange={(e) => {
              const v = e.target.value;
              setMaxLocal(v);
              applyRange(minLocal, v);
            }}
          />
        </label>
      </div>
    </div>
  );
}

const indexName = FEEDBACK_INDEX;

type RouteState = Record<string, unknown>;

const ATTR_DISPLAY_LABEL: Record<string, string> = {
  board_name: "Board",
  status: "Status",
  category_name: "Board category",
  aiCategories: "Category",
  [POST_AUTHOR_FACET]: "Author",
  voter_name: "Voted by",
  comment_author_name: "Comment author",
  score: "Votes",
  maxScore: "Max votes",
  commentCount: "Comment count",
  mergeCount: "Merge count",
  trendingScore: "Trending",
  comment_likeCount: "Comment likes",
  post_created: "Created",
  post_updated: "Updated",
  post_statusChanged: "Status changed",
  comment_created: "Comment created",
  vote_highEngagement: "High engagement",
  vote_moderateEngagement: "Moderate engagement",
  vote_lowEngagement: "Low engagement",
  comment_pinned: "Pinned comment",
};

function ActiveRefinements() {
  const { items } = useCurrentRefinements();
  return (
    <div className="current-refinements-root">
      <ul className="current-refinements-list">
        {items.map((item) => {
          const label = ATTR_DISPLAY_LABEL[item.attribute] ?? item.label;
          return (
            <li className="current-refinements-item" key={`${item.indexName}/${item.attribute}`}>
              <span className="current-refinements-label">{label}</span>
              {item.refinements.map((refinement) => {
                const value = String(refinement.value);
                const isPostAuthor = item.attribute === POST_AUTHOR_FACET;
                const missingAuthor = isPostAuthor && value === NO_AUTHOR_VALUE;
                let text = refinement.label;
                if (isPostAuthor) text = postAuthorFacetLabel(value);
                if (item.attribute === "aiCategories") text = aiCategoryName(value);
                return (
                  <span className="current-refinements-category" key={`${refinement.type}/${refinement.operator}/${value}`}>
                    <span className="current-refinements-category-label">{missingAuthor ? <em>{text}</em> : text}</span>
                    <button
                      type="button"
                      className="current-refinements-delete"
                      aria-label={missingAuthor ? "Remove missing author filter" : `Remove ${label} ${text} filter`}
                      onClick={(event) => {
                        if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) item.refine(refinement);
                      }}
                    >
                      ✕
                    </button>
                  </span>
                );
              })}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function makeFeedbackStateMapping(
  luceneMode: boolean,
): StateMapping<UiState, RouteState> {
  return {
    $$type: "ais.feedbackFlat" as const,
    stateToRoute(uiState: UiState): RouteState {
      const idx = uiState[indexName] ?? {};
      const route: RouteState = {};
      if (idx.query) route.q = idx.query;
      if (typeof idx.page === "number" && idx.page > 1) route.page = idx.page;
      const sortParam = sortByToRouteParam(idx.sortBy, Boolean(idx.query));
      if (sortParam) route.sort = sortParam;
      if (luceneMode) {
        return route;
      }
      Object.assign(route, refinementListsToRoute(idx.refinementList ?? {}));
      const rg = idx.range ?? {};
      for (const { urlKey, attr } of RANGE_ATTRS) {
        const v = rg[attr];
        if (typeof v === "string" && v) route[urlKey] = v;
      }
      const tg = idx.toggle ?? {};
      for (const { urlKey, attr } of TOGGLE_ATTRS) {
        if (tg[attr] === true) route[urlKey] = "1";
      }
      return route;
    },
    routeToState(routeParam: RouteState = {}): UiState {
      const route = routeParam;
      type IndexSlice = Record<string, unknown>;
      const idx: IndexSlice = {};
      const hasQuery = typeof route.q === "string" && route.q.length > 0;
      if (hasQuery) idx.query = route.q;
      const pageRaw = route.page;
      const page =
        typeof pageRaw === "number"
          ? pageRaw
          : typeof pageRaw === "string"
            ? Number.parseInt(pageRaw, 10)
            : NaN;
      if (Number.isFinite(page) && page > 1) idx.page = page;
      const sortBy = routeParamToSortBy(
        typeof route.sort === "string" ? route.sort : undefined,
        hasQuery,
      );
      if (sortBy) idx.sortBy = sortBy;
      if (luceneMode) {
        return { [indexName]: idx };
      }
      const rl = refinementListsFromRoute(route, REFINEMENT_LIST_ATTRS);
      const rg = rangesFromRoute(route, RANGE_ATTRS);
      const tg = togglesFromRoute(route, TOGGLE_ATTRS);
      if (Object.keys(rl).length > 0) idx.refinementList = rl;
      if (Object.keys(rg).length > 0) idx.range = rg;
      if (Object.keys(tg).length > 0) idx.toggle = tg;
      return { [indexName]: idx };
    },
  };
}

/** Query params not controlled by InstantSearch routing; preserved on URL writes */
const PRESERVED_URL_PARAMS = ["lucene"] as const;

function makeSearchHistoryRouter(): ReturnType<typeof historyRouter> {
  return historyRouter({
    createURL({
      qsModule,
      routeState,
      location,
    }: {
      qsModule: typeof qs;
      routeState: Record<string, unknown>;
      location: Location;
    }) {
      const existing = qsModule.parse(location.search.slice(1), {
        arrayLimit: 99,
      }) as Record<string, unknown>;
      const preserved: Record<string, unknown> = {};
      for (const k of PRESERVED_URL_PARAMS) {
        if (existing[k] !== undefined) preserved[k] = existing[k];
      }
      const merged = { ...preserved, ...routeState };
      const queryString = qsModule.stringify(merged, {
        arrayFormat: "repeat",
        encodeValuesOnly: true,
      });
      const { pathname, hash } = location;
      return queryString
        ? `${pathname}?${queryString}${hash}`
        : `${pathname}${hash}`;
    },
    parseURL({
      qsModule,
      location,
    }: {
      qsModule: typeof qs;
      location: Location;
    }) {
      const parsed = qsModule.parse(location.search.slice(1), {
        arrayLimit: 99,
      }) as Record<string, unknown>;
      for (const k of PRESERVED_URL_PARAMS) {
        delete parsed[k];
      }
      return parsed;
    },
  });
}

const LUCENE_URL_PARAM = "lucene";

const LUCENE_KEEP_PARAMS = new Set(["q", "sort", "page", LUCENE_URL_PARAM]);

function readUrlLuceneMode(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get(LUCENE_URL_PARAM) === "1";
}

function writeUrlLuceneMode(on: boolean): void {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  if (on) {
    for (const key of Array.from(params.keys())) {
      if (!LUCENE_KEEP_PARAMS.has(key)) params.delete(key);
    }
    params.set(LUCENE_URL_PARAM, "1");
  } else {
    params.delete(LUCENE_URL_PARAM);
  }
  const urlQs = params.toString();
  const next = urlQs
    ? `${window.location.pathname}?${urlQs}${window.location.hash}`
    : `${window.location.pathname}${window.location.hash}`;
  window.history.replaceState(null, "", next);
}

/** POST /api/search; throws on HTTP error so InstantSearch exposes status `error`. */
function createFeedbackSearchClient(apiUrl: string) {
  const inner = Client({ url: apiUrl });
  async function fetchSearchJson(body: unknown) {
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new Error(
          response.ok
            ? `Invalid JSON from search: ${text.slice(0, 200)}`
            : `${response.status} ${response.statusText} — ${text.slice(0, 500)}`,
        );
      }
    }
    if (!response.ok) {
      const o = parsed as { message?: string; detail?: unknown } | undefined;
      const msg = typeof o?.message === "string" ? o.message : `Search failed (${response.status})`;
      const err = new Error(msg) as Error & { statusCode?: number; detail?: unknown };
      err.statusCode = response.status;
      err.detail = o?.detail ?? (text || undefined);
      throw err;
    }
    return parsed;
  }
  return Object.assign(inner, {
    async search(requests: unknown) {
      captureSearchParams(requests);
      return fetchSearchJson(requests);
    },
  });
}

/**
 * Capture the primary search request's params so notification subscriptions can
 * replay the exact filter the user is viewing. Facet-only sub-queries (which
 * carry `facetName`) are skipped in favor of the main search request.
 */
function captureSearchParams(requests: unknown): void {
  if (!Array.isArray(requests) || requests.length === 0) {
    return;
  }
  const withParams = requests.filter(
    (r): r is { params: Record<string, unknown> } =>
      typeof r === "object" &&
      r !== null &&
      "params" in r &&
      typeof (r as { params?: unknown }).params === "object",
  );
  const main =
    withParams.find((r) => !("facetName" in r.params)) ?? withParams[0];
  if (main) {
    setCurrentSearchParams(main.params);
  }
}

type LuceneAttrRow = { field: string; kind: string; example: string };

const LUCENE_ATTRIBUTE_ROWS: LuceneAttrRow[] = [
  {
    field: "aiCategories",
    kind: "text",
    example: `aiCategories:groups`,
  },
  {
    field: "aiCategories.keyword",
    kind: "keyword",
    example: `aiCategories.keyword:"groups.calendar"`,
  },
  {
    field: "aiTaggedAt",
    kind: "date",
    example: `aiTaggedAt:["2025-01-01" TO "*"]`,
  },
  { field: "author.name", kind: "text", example: `author.name:Alice` },
  {
    field: "author.name.keyword",
    kind: "keyword",
    example: `author.name.keyword:"Jane Doe"`,
  },
  { field: "board.name", kind: "text", example: `board.name:bug` },
  {
    field: "board.name.keyword",
    kind: "keyword",
    example: `board.name.keyword:"Feature Requests"`,
  },
  { field: "board.urlName", kind: "keyword", example: `board.urlName:bug-reports` },
  { field: "category.name", kind: "text", example: `category.name:sdk` },
  {
    field: "category.name.keyword",
    kind: "keyword",
    example: `category.name.keyword:SDK`,
  },
  { field: "combined_text", kind: "text", example: `combined_text:performance` },
  { field: "commentCount", kind: "numeric", example: `commentCount:[1 TO 50]` },
  { field: "comments.author.name", kind: "text", example: `comments.author.name:Alice` },
  {
    field: "comments.author.name.keyword",
    kind: "keyword",
    example: `comments.author.name.keyword:"Jane Doe"`,
  },
  {
    field: "comments.created",
    kind: "date",
    example: `comments.created:["2025-01-01" TO "*"]`,
  },
  {
    field: "comments.likeCount",
    kind: "numeric",
    example: `comments.likeCount:[1 TO *]`,
  },
  { field: "comments.pinned", kind: "keyword", example: `comments.pinned:true` },
  { field: "comments.value", kind: "text", example: `comments.value:"network lag"` },
  {
    field: "created",
    kind: "date",
    example: `created:["2025-01-01" TO "2026-01-01"]`,
  },
  { field: "details", kind: "text", example: `details:"network lag"` },
  { field: "maxScore", kind: "numeric", example: `maxScore:[100 TO *]` },
  { field: "mergeCount", kind: "numeric", example: `mergeCount:[1 TO *]` },
  { field: "score", kind: "numeric", example: `score:[10 TO *]` },
  { field: "status", kind: "keyword", example: `status:open` },
  {
    field: "statusChanged",
    kind: "date",
    example: `statusChanged:["2025-01-01" TO "*"]`,
  },
  { field: "title", kind: "text", example: `title:avatar` },
  { field: "trendingScore", kind: "numeric", example: `trendingScore:[500 TO *]` },
  {
    field: "updatedAt",
    kind: "date",
    example: `updatedAt:["2025-01-01" TO "*"]`,
  },
  { field: "voters.name", kind: "text", example: `voters.name:Alice` },
  {
    field: "voters.name.keyword",
    kind: "keyword",
    example: `voters.name.keyword:"Jane Doe"`,
  },
  {
    field: "voteSettings.highEngagement",
    kind: "keyword/bool-like",
    example: `voteSettings.highEngagement:true`,
  },
  {
    field: "voteSettings.lowEngagement",
    kind: "keyword/bool-like",
    example: `voteSettings.lowEngagement:true`,
  },
  {
    field: "voteSettings.moderateEngagement",
    kind: "keyword/bool-like",
    example: `voteSettings.moderateEngagement:true`,
  },
];

function LuceneAttributesPanel({ onClose }: { onClose: () => void }) {
  return (
    <aside className="lucene-attributes" aria-labelledby="lucene-attributes-heading">
      <button
        type="button"
        className="lucene-attributes-close"
        aria-label="Hide field reference"
        onClick={onClose}
      >
        ×
      </button>
      <div className="lucene-attributes-intro">
        <h2 id="lucene-attributes-heading" className="lucene-attributes-heading">
          Field reference
        </h2>
        <p className="lucene-attributes-note">
          <code className="lucene-inline-code">comments.*</code> and <code className="lucene-inline-code">voters.*</code> clauses match if <strong>any</strong> single comment or voter satisfies them. Bare terms target the default text fields (combined title, body, author name).
        </p>
      </div>
      <ul className="lucene-attributes-list">
        {LUCENE_ATTRIBUTE_ROWS.map((row) => (
          <li key={row.field} className="lucene-attributes-item">
            <div className="lucene-attributes-field">
              <span className="lucene-sr-label">Field</span>
              <code className="lucene-field-name">{row.field}</code>
            </div>
            <div className="lucene-attributes-kind">{row.kind}</div>
            <div className="lucene-attributes-example">
              <span className="lucene-sr-label">Example</span>
              <code className="lucene-example-code">{row.example}</code>
            </div>
          </li>
        ))}
      </ul>
    </aside>
  );
}

const INDEX_POLL_MS = 15000;
const HIT_CARD_SELECTOR = ".hit-card[data-object-id]";

function hitCardId(el: Element): string {
  return el.getAttribute("data-object-id") ?? "";
}

/** Re-runs the current InstantSearch query when ingest swaps the backing index. */
function IndexLiveRefresh() {
  const { refresh, status, results } = useInstantSearch();
  const pendingAnchor = useRef<VisiblePostAnchor | null>(null);
  const sawLoading = useRef(false);

  useLayoutEffect(() => {
    const anchor = pendingAnchor.current;
    if (!anchor) {
      return;
    }
    if (status === "loading" || status === "stalled") {
      sawLoading.current = true;
      return;
    }
    if (!sawLoading.current) {
      return;
    }
    restoreVisiblePost(document, HIT_CARD_SELECTOR, hitCardId, anchor);
    pendingAnchor.current = null;
    sawLoading.current = false;
  }, [status, results]);

  useEffect(() => {
    let last: string | undefined;
    let cancelled = false;

    const poll = async () => {
      if (cancelled || document.visibilityState === "hidden") {
        return;
      }
      try {
        const response = await fetch("/api/index", {
          headers: { Accept: "application/json" },
        });
        if (!response.ok) {
          return;
        }
        const data: unknown = await response.json();
        if (cancelled) {
          return;
        }
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          return;
        }
        const index =
          typeof (data as { index?: unknown }).index === "string"
            ? (data as { index: string }).index
            : "";
        if (!index) {
          return;
        }
        if (last !== undefined && last !== index) {
          pendingAnchor.current = captureVisiblePost(
            document,
            HIT_CARD_SELECTOR,
            hitCardId,
          );
          sawLoading.current = false;
          refresh();
        }
        last = index;
      } catch {
        /* transient poll errors; next interval retries */
      }
    };

    const timer = window.setInterval(() => {
      void poll();
    }, INDEX_POLL_MS);
    void poll();
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  return null;
}

function LuceneSearchError() {
  const { status, error } = useInstantSearch({ catchError: true });

  if (status !== "error") {
    return null;
  }

  const message = error?.message ?? "Unknown error";
  const ext = error as Error & { detail?: unknown };
  const detailStr =
    ext.detail === undefined
      ? ""
      : typeof ext.detail === "string"
        ? ext.detail
        : `\n${JSON.stringify(ext.detail, null, 2)}`;

  return (
    <div className="lucene-search-error" role="alert">
      <strong>Search error</strong>
      <pre className="lucene-search-error-body">
        {message}
        {detailStr}
      </pre>
    </div>
  );
}

const CANNY_ORIGIN = "https://feedback.vrchat.com";

function cannyPostUrl(
  boardSlug: string | undefined,
  urlName: string | undefined,
): string | undefined {
  if (!boardSlug || !urlName) {
    return undefined;
  }
  return `${CANNY_ORIGIN}/${encodeURIComponent(boardSlug)}/p/${encodeURIComponent(urlName)}`;
}

function formatCommentLabel(count: number): string {
  return count === 1 ? "1 comment" : `${count} comments`;
}

function formatCreatedAt(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    return undefined;
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d);
}

function readString(obj: unknown, key: string): string {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return "";
  }
  const v = (obj as Record<string, unknown>)[key];
  return typeof v === "string" ? v.trim() : "";
}

/** Like readString but coerces numbers and a single-element string array (nested hits vary). */
function readScalarString(obj: unknown, key: string): string {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return "";
  }
  const v = (obj as Record<string, unknown>)[key];
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (Array.isArray(v) && v.length > 0 && typeof v[0] === "string") {
    return v[0].trim();
  }
  return "";
}

const CANNY_USER_ID_RE = /^[0-9a-f]{24}$/;
/** Canny encodes `@DisplayName` as `@{mongoId|full_name}` in post/comment bodies. */
const CANNY_MENTION_TOKEN_RE = /@\{([0-9a-f]{24})\|full_name\}/g;

function registerCannyUser(
  map: Map<string, string>,
  user: unknown,
): void {
  if (!user || typeof user !== "object" || Array.isArray(user)) {
    return;
  }
  const o = user as Record<string, unknown>;
  const idRaw = typeof o._id === "string" ? o._id.trim() : "";
  if (!idRaw || !CANNY_USER_ID_RE.test(idRaw)) {
    return;
  }
  const name = typeof o.name === "string" ? o.name.trim() : "";
  if (!name || map.has(idRaw)) {
    return;
  }
  map.set(idRaw, name);
}

function appendUsersFromComments(
  map: Map<string, string>,
  comments: unknown,
): void {
  if (!Array.isArray(comments)) {
    return;
  }
  for (const raw of comments) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const c = raw as Record<string, unknown>;
    registerCannyUser(map, c.author);
    const mentioned = c.mentionedUsers;
    if (Array.isArray(mentioned)) {
      for (const m of mentioned) {
        registerCannyUser(map, m);
      }
    }
  }
}

/** Aggregate Canny `_id` → display name from everything shipped on this hit. */
function buildCannyUserNameMap(hit: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>();
  registerCannyUser(map, hit.author);
  registerCannyUser(map, hit.by);
  registerCannyUser(map, hit.updatedBy);
  const voters = hit.voters;
  if (Array.isArray(voters)) {
    for (const v of voters) {
      registerCannyUser(map, v);
    }
  }
  appendUsersFromComments(map, hit.comments);
  const pinned = hit.pinnedComment;
  if (pinned && typeof pinned === "object" && !Array.isArray(pinned)) {
    const p = pinned as Record<string, unknown>;
    registerCannyUser(map, p.author);
    const mentioned = p.mentionedUsers;
    if (Array.isArray(mentioned)) {
      for (const m of mentioned) {
        registerCannyUser(map, m);
      }
    }
  }
  return map;
}

function substituteCannyMentions(
  text: string,
  userNameById: Map<string, string>,
): string {
  if (!text || userNameById.size === 0) {
    return text;
  }
  return text.replace(CANNY_MENTION_TOKEN_RE, (fullMatch, oid: string) => {
    const name = userNameById.get(oid);
    return name !== undefined ? `@${name}` : fullMatch;
  });
}

function readPostAuthorName(hit: Record<string, unknown>): string {
  return readString(hit.author, "name");
}

function readPostAuthorAvatarUrl(hit: Record<string, unknown>): string {
  return readString(hit.author, "avatarURL");
}

function AuthorAvatar({
  avatarUrl,
  name,
}: {
  avatarUrl: string;
  name: string;
}) {
  if (avatarUrl) {
    return (
      <img
        className="author-avatar"
        src={avatarUrl}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
      />
    );
  }
  return (
    <span className="author-avatar author-avatar-placeholder" aria-hidden="true">
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

function readBoardSlug(hit: Record<string, unknown>): string | undefined {
  const slug = readString(hit.board, "urlName");
  return slug || undefined;
}

function readBoardName(hit: Record<string, unknown>): string | undefined {
  const name = readString(hit.board, "name");
  return name || undefined;
}

type CommentLike = Record<string, unknown> & {
  _id?: string;
  parentID?: unknown;
  value?: string;
  mergeID?: string;
  statusChangeID?: string;
  statusChangeNewStatus?: string;
  mergedPostTitle?: string;
  mergedPostDetails?: string;
  created?: string;
  author?: Record<string, unknown>;
  imageURLs?: unknown;
  files?: unknown;
  likeCount?: unknown;
  pinned?: unknown;
  internal?: unknown;
  private?: unknown;
  deleted?: unknown;
  spam?: unknown;
};

function readVisibleComments(raw: unknown): CommentLike[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const visible: CommentLike[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      continue;
    }
    const obj = c as CommentLike;
    if (obj.deleted === true || obj.spam === true) {
      continue;
    }
    visible.push(obj);
  }
  visible.sort(compareCommentsByCreated);
  return visible;
}

function compareCommentsByCreated(a: CommentLike, b: CommentLike): number {
  const ta = typeof a.created === "string" ? Date.parse(a.created) : NaN;
  const tb = typeof b.created === "string" ? Date.parse(b.created) : NaN;
  if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
  if (Number.isNaN(ta)) return 1;
  if (Number.isNaN(tb)) return -1;
  return ta - tb;
}

function readCommentParentId(c: CommentLike): string | undefined {
  const raw = c.parentID;
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw.trim();
  }
  return undefined;
}

type CommentThreadNode = {
  comment: CommentLike;
  replies: CommentThreadNode[];
};

function buildCommentThreadTree(visible: CommentLike[]): CommentThreadNode[] {
  const sorted = [...visible].sort(compareCommentsByCreated);
  const idSet = new Set<string>();
  for (const c of sorted) {
    if (typeof c._id === "string" && c._id) {
      idSet.add(c._id);
    }
  }
  const childrenMap = new Map<string, CommentLike[]>();
  for (const c of sorted) {
    const pid = readCommentParentId(c);
    if (pid && idSet.has(pid)) {
      let bucket = childrenMap.get(pid);
      if (!bucket) {
        bucket = [];
        childrenMap.set(pid, bucket);
      }
      bucket.push(c);
    }
  }
  for (const bucket of childrenMap.values()) {
    bucket.sort(compareCommentsByCreated);
  }
  const topLevel = sorted.filter((c) => {
    const pid = readCommentParentId(c);
    return !pid || !idSet.has(pid);
  });

  function toNode(c: CommentLike): CommentThreadNode {
    const id = typeof c._id === "string" ? c._id : "";
    const rawReplies = id ? (childrenMap.get(id) ?? []) : [];
    return {
      comment: c,
      replies: rawReplies.map(toNode),
    };
  }

  return topLevel.map(toNode);
}

function readCommentBody(c: CommentLike): string {
  const raw =
    typeof c.value === "string" && c.value.trim() ? c.value.trim() : "";
  if (raw) {
    return raw;
  }
  const mergedTitle = readString(c, "mergedPostTitle");
  const mergedDetails = readString(c, "mergedPostDetails");
  const mergedParts = [mergedTitle, mergedDetails].filter(Boolean);
  if (mergedParts.length > 0) {
    return mergedParts.join("\n\n");
  }
  return "";
}

function readImageUrls(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v === "string" && v.trim()) out.push(v);
  }
  return out;
}

type AttachmentFile = { name: string; url: string; downloadURL?: string };

function readFileAttachments(raw: unknown): AttachmentFile[] {
  if (!Array.isArray(raw)) return [];
  const out: AttachmentFile[] = [];
  for (const f of raw) {
    if (!f || typeof f !== "object" || Array.isArray(f)) continue;
    const url = readString(f, "url");
    const downloadURL = readString(f, "downloadURL");
    if (!url && !downloadURL) continue;
    const name = readString(f, "name") || url || downloadURL;
    out.push(downloadURL ? { name, url, downloadURL } : { name, url });
  }
  return out;
}

function urlBasename(url: string): string {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const last = parts[parts.length - 1];
    return last ?? url;
  } catch {
    return url;
  }
}

function readPositiveInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

function isTextFile(f: AttachmentFile): boolean {
  return (
    /\.txt(\?|#|$)/i.test(f.url) ||
    /\.txt(\?|#|$)/i.test(f.downloadURL ?? "") ||
    /\.txt$/i.test(f.name)
  );
}

function Attachments({
  imageUrls,
  files,
}: {
  imageUrls: string[];
  files: AttachmentFile[];
}) {
  const tiles: ReactNode[] = [];

  for (const url of imageUrls) {
    const embed = detectVideoEmbed(url);
    const basename = urlBasename(url);
    tiles.push(
      <li key={`img-${url}`} className="attachment-tile">
        {embed ? (
          <VideoEmbedView
            embed={embed}
            downloadName={embed.kind === "video" ? basename : undefined}
          />
        ) : (
          <EmbeddedImageView
            src={url}
            alt=""
            className="attachment-image-wrap"
            downloadName={basename}
          />
        )}
      </li>,
    );
  }

  for (const f of files) {
    const src = absoluteFileProxyURL(f.url, f.downloadURL) ?? (f.url || f.downloadURL || "");
    const embed = detectVideoEmbed(src);
    let body: ReactNode;
    if (embed) {
      body = (
        <VideoEmbedView
          embed={embed}
          title={f.name}
          downloadName={embed.kind === "video" ? f.name : undefined}
        />
      );
    } else if (isTextFile(f)) {
      body = <AttachmentTextView name={f.name} url={src} />;
    } else {
      body = (
        <a
          className="attachment-file-link"
          href={src}
          target="_blank"
          rel="noopener noreferrer"
        >
          {f.name}
        </a>
      );
    }
    tiles.push(
      <li key={`file-${f.url || f.downloadURL}`} className="attachment-tile">
        {body}
      </li>,
    );
  }

  if (tiles.length === 0) return null;
  return <ul className="attachments-grid">{tiles}</ul>;
}

function CommentItem({
  node,
  terms,
  depth,
  userNameById,
}: {
  node: CommentThreadNode;
  terms: string[];
  depth: number;
  userNameById: Map<string, string>;
}) {
  const { comment, replies } = node;
  const displayDepth = Math.min(depth, 3);
  const author = comment.author;
  const authorName = readString(author, "name") || "Anonymous";
  const avatarUrl = readString(author, "avatarURL");
  const newStatus = readScalarString(comment, "statusChangeNewStatus");
  const statusChangeId = readScalarString(comment, "statusChangeID");
  const bodyRaw = readCommentBody(comment);
  const body = substituteCannyMentions(bodyRaw, userNameById);
  const createdLabel =
    typeof comment.created === "string"
      ? formatCreatedAt(comment.created)
      : undefined;
  const likeCount = readPositiveInt(comment.likeCount);
  const images = readImageUrls(comment.imageURLs);
  const files = readFileAttachments(comment.files);
  const hasAttachments = images.length > 0 || files.length > 0;
  const isPinned = comment.pinned === true;
  const isInternal = comment.internal === true;
  const isPrivate = comment.private === true;
  const isMerge =
    typeof comment.mergeID === "string" && comment.mergeID.trim().length > 0;
  const hasStatusChange =
    !isMerge && (Boolean(newStatus) || Boolean(statusChangeId));

  return (
    <li className="comment" data-comment-depth={displayDepth}>
      <div className="comment-header">
        <AuthorAvatar avatarUrl={avatarUrl} name={authorName} />
        <span className="comment-author">{highlightInline(authorName, terms)}</span>
        {createdLabel ? (
          <span className="comment-meta">{createdLabel}</span>
        ) : null}
        {isPinned ? <span className="comment-badge">pinned</span> : null}
        {isInternal ? <span className="comment-badge">internal</span> : null}
        {isPrivate ? <span className="comment-badge">private</span> : null}
        {isMerge ? <span className="comment-badge">merged post</span> : null}
        {likeCount !== undefined ? (
          <span className="comment-meta">
            {likeCount === 1 ? "1 like" : `${likeCount} likes`}
          </span>
        ) : null}
      </div>
      {hasStatusChange ||
      body ||
      hasAttachments ? (
        <div
          className={
            "hit-body" + (hasAttachments ? " has-attachments" : "")
          }
        >
          <div className="hit-body-text">
            {hasStatusChange ? (
              <p className="comment-status-change">
                {newStatus ? (
                  <>
                    {highlightInline(authorName, terms)} marked this post as{" "}
                    <span className="hit-status">
                      {highlightInline(newStatus, terms)}
                    </span>
                  </>
                ) : (
                  <>
                    {highlightInline(authorName, terms)} updated this post&apos;s
                    status.
                  </>
                )}
              </p>
            ) : null}
            {body ? (
              <MarkdownText source={body} highlightTerms={terms} />
            ) : null}
          </div>
          <Attachments imageUrls={images} files={files} />
        </div>
      ) : null}
      {replies.length > 0 ? (
        <ul className="comment-replies">
          {replies.map((child, idx) => (
            <CommentItem
              key={
                typeof child.comment._id === "string" && child.comment._id
                  ? child.comment._id
                  : `r-${depth}-${idx}`
              }
              node={child}
              terms={terms}
              userNameById={userNameById}
              depth={depth + 1}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function CommentsThread({
  comments,
  terms,
  userNameById,
}: {
  comments: CommentLike[];
  terms: string[];
  userNameById: Map<string, string>;
}) {
  const [showComments, setShowComments] = useState(false);

  if (comments.length === 0) {
    return null;
  }
  const roots = buildCommentThreadTree(comments);
  const countLabel = formatCommentLabel(comments.length);
  return (
    <div className="comments-thread">
      <button
        type="button"
        className="comments-toggle"
        aria-expanded={showComments}
        aria-label={`${showComments ? "Hide" : "Show"} ${countLabel}`}
        onClick={() => setShowComments((v) => !v)}
      >
        {countLabel}
      </button>
      {showComments ? (
        <ul className="comments-list">
          {roots.map((node, idx) => (
            <CommentItem
              key={
                typeof node.comment._id === "string" && node.comment._id
                  ? node.comment._id
                  : `c-${idx}`
              }
              node={node}
              terms={terms}
              userNameById={userNameById}
              depth={0}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function readAiCategories(hit: Record<string, unknown>): string[] {
  const raw = hit.aiCategories;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v === "string" && v.trim()) out.push(v.trim());
  }
  return out;
}

const BOARD_FACET_COLLAPSED_LIMIT = 20;

type AuthorFacetEntry = { isRefined: boolean; count: number; name: string };

function compareAuthorFacetEntries(a: AuthorFacetEntry, b: AuthorFacetEntry): number {
  return Number(Boolean(b.isRefined)) - Number(Boolean(a.isRefined))
    || b.count - a.count
    || postAuthorFacetLabel(a.name).localeCompare(postAuthorFacetLabel(b.name));
}

function labelAuthorFacetItems(items: RefinementListItem[]): RefinementListItem[] {
  return items.map((item) => ({
    ...item,
    label: postAuthorFacetLabel(item.value),
    highlighted: item.value.startsWith(POST_AUTHOR_NAME_PREFIX)
      ? item.highlighted?.replace(POST_AUTHOR_NAME_PREFIX, "")
      : item.highlighted,
  })).sort((a, b) => compareAuthorFacetEntries({ ...a, name: a.value }, { ...b, name: b.value }));
}

function BoardRefinement() {
  const [q, setQ] = useState("");
  const [showingMore, setShowingMore] = useState(false);
  const { items, refine } = useRefinementList({
    attribute: "board_name",
    limit: 500,
    showMore: false,
  });
  const byValue = useMemo(
    () => new Map(items.map((item) => [item.value, item])),
    [items],
  );
  const nodes = useMemo(() => {
    const nested = nestBoardFacetEntries(
      items.map((item) => ({ value: item.value, count: item.count })),
    );
    return filterNestedBoardNodes(nested, q);
  }, [items, q]);
  const visible = showingMore
    ? nodes
    : nodes.slice(0, BOARD_FACET_COLLAPSED_LIMIT);

  const renderRow = (value: string, count: number, child: boolean) => {
    const item = byValue.get(value);
    const isRefined = item?.isRefined === true;
    const itemClass = [
      "ais-RefinementList-item",
      isRefined ? "ais-RefinementList-item--selected" : "",
      child ? "ais-RefinementList-item--child" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <li key={value} className={itemClass}>
        <label className="ais-RefinementList-label">
          <input
            className="ais-RefinementList-checkbox"
            type="checkbox"
            checked={isRefined}
            onChange={() => refine(value)}
          />
          <span className="ais-RefinementList-labelText">{value || "(empty)"}</span>
          <span className="ais-RefinementList-count">
            {count.toLocaleString()}
          </span>
        </label>
      </li>
    );
  };

  return (
    <div className="ais-RefinementList">
      <input
        type="search"
        className="ai-category-search"
        placeholder="Filter boards…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        aria-label="Filter boards"
      />
      {nodes.length === 0 ? null : (
        <ul className="ais-RefinementList-list">
          {visible.map((node) => (
            <Fragment key={node.value}>
              {renderRow(node.value, node.count, false)}
              {node.children.map((child) =>
                renderRow(child.value, child.count, true),
              )}
            </Fragment>
          ))}
        </ul>
      )}
      {nodes.length > BOARD_FACET_COLLAPSED_LIMIT ? (
        <button
          type="button"
          className="ais-RefinementList-showMore"
          onClick={() => setShowingMore((open) => !open)}
        >
          {showingMore
            ? "Show less"
            : `Show ${nodes.length - BOARD_FACET_COLLAPSED_LIMIT} more`}
        </button>
      ) : null}
    </div>
  );
}

function AiCategoryRefinement() {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  return (
    <>
      <input
        type="search"
        className="ai-category-search"
        placeholder="Filter categories…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        aria-label="Filter categories"
      />
      <RefinementList
        attribute="aiCategories"
        showMore={false}
        limit={200}
        transformItems={(items: RefinementListItem[]) => {
          const mapped = items.map((it) => ({
            ...it,
            label: aiCategoryName(it.value),
          }));
          if (!needle) return mapped;
          return mapped.filter(
            (it) =>
              it.label.toLowerCase().includes(needle) ||
              it.value.toLowerCase().includes(needle),
          );
        }}
      />
    </>
  );
}

function readHitVoteCount(hit: Record<string, unknown>): number | undefined {
  const raw = hit.score;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Index omits the scrape bot from voters and decrements score by 1.
    return Math.trunc(raw) + 1;
  }
  if (typeof raw === "string" && raw.trim()) {
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.trunc(n) + 1;
  }
  return undefined;
}

function previewPostDetails(details: string): string {
  const text = details
    .replace(/!?\[([^\]\n]*)\]\([^\n)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:[#>*-]+)\s+/gm, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 320 ? `${text.slice(0, 320).trimEnd()}…` : text;
}

function FeedbackHit({ hit }: { hit: Record<string, unknown> }) {
  const terms = useQueryTerms();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const userNameById = useMemo(() => buildCannyUserNameMap(hit), [hit]);
  const urlName = typeof hit.urlName === "string" ? hit.urlName : undefined;
  const boardSlug = readBoardSlug(hit);
  const boardName = readBoardName(hit);
  const authorName = readPostAuthorName(hit);
  const authorAvatarUrl = readPostAuthorAvatarUrl(hit);
  const postUrl = cannyPostUrl(boardSlug, urlName);
  const createdLabel = formatCreatedAt(hit.created);
  const status = typeof hit.status === "string" ? hit.status.trim() : "";
  const voteCount = readHitVoteCount(hit);
  const detailsRaw = typeof hit.details === "string" ? hit.details : "";
  const details = substituteCannyMentions(detailsRaw, userNameById);
  const postImages = readImageUrls(hit.imageURLs);
  const postFiles = readFileAttachments(hit.files);
  const hasDetails = details.trim().length > 0;
  const attachmentCount = postImages.length + postFiles.length;
  const attachmentLabel = `${attachmentCount} ${attachmentCount === 1 ? "attachment" : "attachments"}`;
  const preview = previewPostDetails(details);
  const visibleComments = readVisibleComments(hit.comments);
  const aiCategories = readAiCategories(hit);
  const boardLabel = boardName || boardSlug;

  const objectId =
    typeof hit.objectID === "string" && hit.objectID
      ? hit.objectID
      : urlName ?? "";

  return (
    <article
      className="hit-card"
      data-object-id={objectId || undefined}
    >
      <header className="hit-header">
        {voteCount !== undefined && (
          <div className="hit-votes">
            <strong>{voteCount.toLocaleString()}</strong>
            <span>{voteCount === 1 ? "vote" : "votes"}</span>
          </div>
        )}
        <div className="hit-heading">
          {(boardLabel || status) && (
            <div className="hit-context">
              {boardLabel && <span className="hit-board">{boardLabel}</span>}
              {status && <span className="hit-status" data-status={status.toLowerCase()}>{status}</span>}
            </div>
          )}
          <h2 className="hit-title">
            {postUrl ? (
              <a
                className="hit-title-link"
                href={postUrl}
                target="_blank"
                rel="noreferrer"
              >
                <Highlight attribute="title" hit={hit} />
              </a>
            ) : (
              <Highlight attribute="title" hit={hit} />
            )}
          </h2>
          {(authorName || createdLabel) && (
            <div className="hit-stats">
              {authorName && (
                <span className="hit-author">
                  <AuthorAvatar avatarUrl={authorAvatarUrl} name={authorName} />
                  {highlightInline(authorName, terms)}
                </span>
              )}
              {createdLabel && <span>{createdLabel}</span>}
            </div>
          )}
        </div>
      </header>
      {aiCategories.length > 0 ? (
        <ul className="ai-category-list" aria-label="Categories">
          {aiCategories.map((cid) => (
            <li
              key={cid}
              className="ai-category-chip"
              title={aiCategoryDescription(cid) ?? cid}
            >
              {aiCategoryName(cid)}
            </li>
          ))}
        </ul>
      ) : null}
      {(hasDetails || attachmentCount > 0) && (
        <details className="hit-details" onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
          <summary aria-label={attachmentCount ? `Post details, ${attachmentLabel}` : "Post details"}>
            {preview && <span className="hit-preview">{highlightInline(preview, terms)}</span>}
            <span className="hit-details-label">
              {detailsOpen ? "Hide details" : "Read details"}
              {attachmentCount > 0 && ` · ${attachmentLabel}`}
            </span>
          </summary>
          {detailsOpen && (
            <div className={hasDetails && attachmentCount ? "hit-body has-attachments" : "hit-body"}>
              {hasDetails && (
                <div className="hit-body-text">
                  <MarkdownText source={details} highlightTerms={terms} />
                </div>
              )}
              <Attachments imageUrls={postImages} files={postFiles} />
            </div>
          )}
        </details>
      )}
      <CommentsThread comments={visibleComments} terms={terms} userNameById={userNameById} />
    </article>
  );
}

function SearchCount() {
  const { results, status } = useInstantSearch({ catchError: true });
  const { nbHits } = useStats();
  if (results.__isArtificial || status === "error") return null;
  return (
    <span className="stats-line" role="status">
      {nbHits.toLocaleString()} {nbHits === 1 ? "post" : "posts"}
    </span>
  );
}

function PostResults({ hidden }: { hidden: boolean }) {
  const { results, status } = useInstantSearch({ catchError: true });
  const waiting = results.__isArtificial || (status !== "idle" && !results.nbHits);

  return (
    <div hidden={hidden}>
      {status !== "error" && waiting && (
        <p className="results-message" role="status">Searching feedback…</p>
      )}
      {status === "idle" && !results.__isArtificial && !results.nbHits && (
        <p className="results-message">No posts match your search.</p>
      )}
      <Hits
        hitComponent={FeedbackHit}
        classNames={{ root: "hit-list-root", list: "hit-list", item: "hit-list-item" }}
      />
      <div hidden={results.nbPages < 2}>
        <Pagination
          padding={2}
          classNames={{
            root: "pagination-root",
            list: "pagination-list",
            item: "pagination-item",
            link: "pagination-link",
            selectedItem: "pagination-selected",
          }}
        />
      </div>
    </div>
  );
}

export function App() {
  const [luceneMode, setLuceneMode] = useState(readUrlLuceneMode);
  const [attrPanelDismissed, setAttrPanelDismissed] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);

  useEffect(() => {
    writeUrlLuceneMode(luceneMode);
  }, [luceneMode]);

  useEffect(() => {
    setFiltersOpen(false);
  }, [luceneMode]);

  useEffect(() => {
    function onPopState() {
      setLuceneMode(readUrlLuceneMode());
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const [resultsView, setResultsView] = useState<"posts" | "analytics">("posts");

  const routing = useMemo(
    () => ({
      router: makeSearchHistoryRouter(),
      stateMapping: makeFeedbackStateMapping(luceneMode),
    }),
    [luceneMode],
  );

  const searchClient = useMemo(
    () =>
      createFeedbackSearchClient(
        luceneMode ? "/api/search?mode=lucene" : "/api/search",
      ),
    [luceneMode],
  );

  return (
    <InstantSearch
      key={luceneMode ? "lucene" : "normal"}
      searchClient={searchClient}
      indexName={indexName}
      stalledSearchDelay={0}
      routing={routing}
      future={{ preserveSharedStateOnUnmount: true }}
    >
      <Configure hitsPerPage={50} maxValuesPerFacet={200} />
      <IndexLiveRefresh />
      <main className="search-layout">
        <header className="search-header">
          <div className="search-header-inner">
            <h1>VRChat Feedback Search</h1>
            <nav aria-label="Resources" className="search-resource-links">
              <a href={CANNY_ORIGIN} target="_blank" rel="noreferrer">Official feedback <span aria-hidden="true">↗</span></a>
              <a href="/openapi.html" target="_blank" rel="noreferrer">API reference</a>
              <a href="/install.html" className="search-install-link">Install userscript</a>
            </nav>
            <Notifications luceneMode={luceneMode} />
          </div>
        </header>
        <div className="search-toolbar search-workspace">
          <SearchBox
            placeholder={
              luceneMode
                ? "Lucene query (field:value, ranges, booleans)…"
                : "Search feedback by title or description…"
            }
            searchAsYouType
            classNames={{
              root: "searchbox-root",
              form: "searchbox-form",
              input: "searchbox-input",
              submit: "searchbox-submit",
              reset: "searchbox-reset",
              loadingIndicator: "searchbox-loading",
            }}
          />
          <label className="lucene-toggle">
            <input
              type="checkbox"
              role="switch"
              checked={luceneMode}
              onChange={(e) => {
                const checked = e.target.checked;
                writeUrlLuceneMode(checked);
                setLuceneMode(checked);
              }}
            />
            <span className="lucene-toggle-label">Lucene syntax</span>
          </label>
          {(!luceneMode || !attrPanelDismissed) && (
            <button
              type="button"
              className="mobile-filter-toggle"
              aria-controls="search-filters"
              aria-expanded={filtersOpen}
              onClick={() => setFiltersOpen((open) => !open)}
            >
              {luceneMode ? "Field reference" : "Filters"}
            </button>
          )}
        </div>
        <div className="panels search-workspace">
          <aside className="facets" aria-label={luceneMode ? "Lucene field reference" : "Feedback filters"}>
            <div
              id="search-filters"
              className={
                "facets-drawer" + (filtersOpen ? " facets-drawer--open" : "")
              }
            >
              {luceneMode && !attrPanelDismissed ? (
                <LuceneAttributesPanel
                  onClose={() => {
                    setAttrPanelDismissed(true);
                    setFiltersOpen(false);
                  }}
                />
              ) : null}
              {luceneMode ? null : (
                <>
                  <div className="facets-toolbar">
                    <h2>Filters</h2>
                    <ClearRefinements
                      classNames={{
                        root: "clear-refinements-root",
                        button: "clear-refinements-button",
                        disabledButton: "clear-refinements-button-disabled",
                      }}
                      translations={{ resetButtonText: "Clear all filters" }}
                    />
                  </div>
                  <section className="facet-section">
                    <h2 className="facet-heading">Board</h2>
                    <BoardRefinement />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Status</h2>
                    <RefinementList attribute="status" limit={50} />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Board categories</h2>
                    <RefinementList
                      attribute="category_name"
                      searchable
                      searchablePlaceholder="Filter board categories…"
                      showMore
                      limit={10}
                      showMoreLimit={200}
                    />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Categories</h2>
                    <AiCategoryRefinement />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Author</h2>
                    <RefinementList
                      attribute={POST_AUTHOR_FACET}
                      className="post-author-refinements"
                      searchable
                      searchablePlaceholder="Filter authors…"
                      showMore
                      limit={10}
                      showMoreLimit={500}
                      sortBy={compareAuthorFacetEntries}
                      transformItems={labelAuthorFacetItems}
                    />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Voted by</h2>
                    <p className="facet-hint">
                      Posts with at least one matching voter.
                    </p>
                    <RefinementList
                      attribute="voter_name"
                      searchable
                      searchablePlaceholder="Filter voters…"
                      showMore
                      limit={10}
                      showMoreLimit={500}
                    />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Post dates</h2>
                    <h3 className="facet-subheading">Created</h3>
                    <EpochMsRangeInput attribute="post_created" />
                    <h3 className="facet-subheading">Updated</h3>
                    <EpochMsRangeInput attribute="post_updated" />
                    <h3 className="facet-subheading">Status changed</h3>
                    <EpochMsRangeInput attribute="post_statusChanged" />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Votes</h2>
                    <AutoNumericRangeInput attribute="score" />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Max votes</h2>
                    <AutoNumericRangeInput attribute="maxScore" />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Comment count</h2>
                    <AutoNumericRangeInput attribute="commentCount" />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Merge count</h2>
                    <AutoNumericRangeInput attribute="mergeCount" />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Trending</h2>
                    <AutoNumericRangeInput attribute="trendingScore" />
                  </section>
                  <section className="facet-section facet-toggle-group">
                    <h2 className="facet-heading">Vote settings</h2>
                    <ToggleRefinement
                      attribute="vote_highEngagement"
                      on="true"
                      label="High engagement votes"
                    />
                    <ToggleRefinement
                      attribute="vote_moderateEngagement"
                      on="true"
                      label="Moderate engagement votes"
                    />
                    <ToggleRefinement
                      attribute="vote_lowEngagement"
                      on="true"
                      label="Low engagement votes"
                    />
                  </section>
                  <section className="facet-section">
                    <h2 className="facet-heading">Comments</h2>
                    <p className="facet-hint">
                      Posts with at least one comment matching the selected
                      criteria.
                    </p>
                    <h3 className="facet-subheading">Comment author</h3>
                    <RefinementList
                      attribute="comment_author_name"
                      searchable
                      searchablePlaceholder="Filter comment authors…"
                      showMore
                      limit={10}
                      showMoreLimit={500}
                    />
                    <h3 className="facet-subheading">Comment like count</h3>
                    <AutoNumericRangeInput attribute="comment_likeCount" />
                    <h3 className="facet-subheading">Comment created</h3>
                    <EpochMsRangeInput attribute="comment_created" />
                    <ToggleRefinement
                      attribute="comment_pinned"
                      on="true"
                      label="Has pinned comment"
                    />
                  </section>
                </>
              )}
            </div>
          </aside>
          <section className="results" aria-label="Search results">
            <div className="results-toolbar">
              <div className="results-view-switch" role="group" aria-label="Results view">
                <button type="button" aria-pressed={resultsView === "posts"} onClick={() => setResultsView("posts")}>Posts</button>
                <button type="button" aria-pressed={resultsView === "analytics"} onClick={() => setResultsView("analytics")}>Analytics</button>
              </div>
              <div className="results-sort" role="group" aria-label="Sort posts">
                <span aria-hidden="true">Sort</span>
                <SortBy
                  classNames={{ root: "sort-root", select: "sort-select" }}
                  items={[
                    { label: "Newest", value: indexName },
                    { label: "Oldest", value: `${indexName}_created_asc` },
                    { label: "Newest activity", value: `${indexName}_activity_desc` },
                    { label: "Oldest activity", value: `${indexName}_activity_asc` },
                    { label: "Most voters", value: `${indexName}_score_desc` },
                    { label: "Fewest voters", value: `${indexName}_score_asc` },
                    { label: "Relevance", value: `${indexName}_relevance_desc` },
                  ]}
                />
              </div>
            </div>
            <div className="results-summary">
              <SearchCount />
              {!luceneMode && <ActiveRefinements />}
            </div>
            <LuceneSearchError />
            {resultsView === "analytics" && <Analytics luceneMode={luceneMode} />}
            <PostResults hidden={resultsView !== "posts"} />
          </section>
        </div>
      </main>
    </InstantSearch>
  );
}
