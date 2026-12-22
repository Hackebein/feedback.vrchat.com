import { STORAGE_KEYS, cannyScoreFromIndex } from "./config";
import { REFINEMENT_ATTRS, getEffectiveSort, getFilterState } from "./filter-state";
import {
  buildViewerVoteMap,
  hydrateViewerVotes,
  viewerId,
  viewerLoggedIn,
  viewerScoreDelta,
} from "./viewer-votes";
import {
  mapCannyToGateway,
  mapGatewayToCanny,
  normalizeGatewayHit,
  readHitsPerPage,
  readPageIndex,
} from "./mapping";
import { mergeFacetCounts, mergeSearchFacets } from "./private-search";
import { searchLocalIndex } from "./search-worker-client";
import type { LocalResult } from "./local-search";
import type {
  BridgeOptions,
  BridgeSettings,
  BridgeStorage,
  CannySearchBody,
  CannySearchResponse,
  FacetCounts,
  GatewaySearchResponse,
  SearchContext,
  SearchFacets,
  FacetStats,
} from "./types";

let settings: BridgeSettings = {
  luceneMode: false,
};

let settingsReady: Promise<void> | null = null;

export function setBridgeSettings(next: BridgeSettings): void {
  settings = { ...next };
}

export async function loadBridgeSettings(
  storage: BridgeStorage,
): Promise<BridgeSettings> {
  const luceneMode = await storage.get(STORAGE_KEYS.luceneMode, false);
  settings = { luceneMode };
  return settings;
}

async function ensureSettings(storage: BridgeStorage): Promise<BridgeSettings> {
  if (!settingsReady) {
    settingsReady = loadBridgeSettings(storage).then(() => undefined);
  }
  await settingsReady;
  return settings;
}

type GatewayQuery = {
  indexName: string;
  params: Record<string, unknown>;
};

function gatewayQueries(body: unknown): GatewayQuery[] {
  if (!Array.isArray(body)) {
    return [];
  }
  return body.filter((entry): entry is GatewayQuery => {
    if (!entry || typeof entry !== "object") {
      return false;
    }
    const query = entry as GatewayQuery;
    return typeof query.indexName === "string" && !!query.params && typeof query.params === "object";
  });
}

async function postGateway(
  transport: BridgeOptions["transport"],
  url: string,
  requestBody: unknown,
): Promise<GatewaySearchResponse> {
  const response = await transport({
    url,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(requestBody),
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(
      `Gateway search failed (${response.status}): ${response.responseText.slice(0, 300)}`,
    );
  }

  try {
    return JSON.parse(response.responseText) as GatewaySearchResponse;
  } catch {
    throw new Error("Gateway search returned invalid JSON");
  }
}

async function performGatewaySearch(
  transport: BridgeOptions["transport"],
  cannyBody: CannySearchBody,
  luceneMode: boolean,
  paging?: { hitsPerPage?: number; page?: number },
): Promise<GatewaySearchResponse> {
  const { url, requestBody } = mapCannyToGateway(cannyBody, luceneMode, paging);
  return postGateway(transport, url, requestBody);
}

function selectedEnumFacets(
  body: CannySearchBody,
): { attribute: string; values: string[] }[] {
  const refinements = body.filters?.refinements;
  if (!refinements) {
    return [];
  }
  const selected: { attribute: string; values: string[] }[] = [];
  for (const attribute of REFINEMENT_ATTRS) {
    const values = refinements[attribute];
    if (Array.isArray(values) && values.length > 0) {
      selected.push({ attribute, values });
    }
  }
  return selected;
}

/**
 * Main query plus one hits-free query per checked enum facet. Each extra query
 * drops that facet's filter and sets `excludeFacet` so the gateway counts
 * posts that value would add.
 */
async function performEnumSearch(
  transport: BridgeOptions["transport"],
  body: CannySearchBody,
  luceneMode: boolean,
  paging?: { hitsPerPage?: number; page?: number },
): Promise<GatewaySearchResponse> {
  const main = mapCannyToGateway(body, luceneMode, paging);
  const queries = gatewayQueries(main.requestBody);
  if (!luceneMode) {
    for (const facet of selectedEnumFacets(body)) {
      const filters = body.filters;
      const refinements = { ...filters?.refinements };
      delete refinements[facet.attribute];
      const extra = mapCannyToGateway(
        filters ? { ...body, filters: { ...filters, refinements } } : body,
        false,
        { hitsPerPage: 0, page: 0 },
      );
      for (const query of gatewayQueries(extra.requestBody)) {
        query.params.excludeFacet = facet;
        query.params.hitsPerPage = 0;
        query.params.page = 0;
        queries.push(query);
      }
    }
  }
  return postGateway(transport, main.url, queries);
}

export type PresetQuery = {
  refinements?: Record<string, string[]>;
  toggles?: Record<string, boolean>;
  sort?: string;
};

/**
 * Runs a one-off gateway query for a fixed set of filters/sort (used by the
 * home roadmap columns) and returns the raw hits. Reuses `mapCannyToGateway`
 * so facet/sort handling stays identical to the live search path.
 */
export async function fetchPresetPosts(
  options: BridgeOptions,
  preset: PresetQuery,
  limit = 10,
): Promise<Record<string, unknown>[]> {
  const body: CannySearchBody = {
    textSearch: "",
    pages: Math.max(1, Math.ceil(limit / 10)),
    filters: {
      refinements: preset.refinements ?? {},
      ranges: {},
      toggles: preset.toggles ?? {},
      sort: preset.sort ?? "",
    },
  };
  const gateway = await performGatewaySearch(options.transport, body, false);
  const hits = gateway.results?.[0]?.hits;
  return Array.isArray(hits) ? (hits as Record<string, unknown>[]) : [];
}

type SearchContextListener = (context: SearchContext) => void;

const searchContextListeners = new Set<SearchContextListener>();

export function onSearchContext(listener: SearchContextListener): () => void {
  searchContextListeners.add(listener);
  return () => {
    searchContextListeners.delete(listener);
  };
}

function dispatchSearchContext(context: SearchContext): void {
  for (const listener of searchContextListeners) {
    try {
      listener(context);
    } catch (error) {
      console.warn("[vrcfb] search context listener failed", error);
    }
  }
}

type FacetsListener = (facets: SearchFacets) => void;

const facetsListeners = new Set<FacetsListener>();

export function onFacets(listener: FacetsListener): () => void {
  facetsListeners.add(listener);
  return () => {
    facetsListeners.delete(listener);
  };
}

function dispatchFacets(facets: SearchFacets): void {
  for (const listener of facetsListeners) {
    try {
      listener(facets);
    } catch (error) {
      console.warn("[vrcfb] facets listener failed", error);
    }
  }
}

function restoreScoreStats(stats: FacetStats): FacetStats {
  const score = stats.score;
  if (!score) {
    return stats;
  }
  const next = { ...score };
  if (typeof next.min === "number" && Number.isFinite(next.min)) {
    next.min = cannyScoreFromIndex(next.min);
  }
  if (typeof next.max === "number" && Number.isFinite(next.max)) {
    next.max = cannyScoreFromIndex(next.max);
  }
  if (typeof next.avg === "number" && Number.isFinite(next.avg)) {
    next.avg = cannyScoreFromIndex(next.avg);
  }
  return { ...stats, score: next };
}

function extractFacets(gateway: GatewaySearchResponse): SearchFacets {
  const bucket = gateway.results?.[0];
  return {
    facets: bucket?.facets ?? {},
    stats: restoreScoreStats(bucket?.facets_stats ?? {}),
  };
}

/** Additional-hit buckets from the last completed search. */
let lastAdditional: FacetCounts = {};
/** In-result facet counts from the last completed search. */
let lastShownFacets: FacetCounts = {};
let facetViewer = "";

function gatewayAdditional(
  response: GatewaySearchResponse,
  selected: { attribute: string }[],
): { counts: FacetCounts; seen: Set<string> } {
  const counts: FacetCounts = {};
  const seen = new Set<string>();
  selected.forEach((facet, index) => {
    const result = response.results?.[index + 1];
    if (!result) {
      return;
    }
    seen.add(facet.attribute);
    counts[facet.attribute] = result.facets?.[facet.attribute] ?? {};
  });
  return { counts, seen };
}

function combineAdditional(
  selected: { attribute: string }[],
  gatewayCounts: FacetCounts,
  seen: Set<string>,
  localCounts: FacetCounts,
): FacetCounts {
  const held: FacetCounts = {};
  for (const facet of selected) {
    const attr = facet.attribute;
    if (seen.has(attr)) {
      held[attr] = gatewayCounts[attr] ?? {};
    } else if (lastAdditional[attr]) {
      held[attr] = lastAdditional[attr];
    } else if (lastShownFacets[attr]) {
      held[attr] = lastShownFacets[attr];
    }
  }
  const merged = mergeFacetCounts(held, localCounts);
  const out: FacetCounts = {};
  for (const facet of selected) {
    out[facet.attribute] = merged[facet.attribute] ?? held[facet.attribute] ?? {};
  }
  return out;
}

// Compare requests by identity so repeated searches for the same text can
// finish out of order without an older response taking over the sidebar.
const latestFacetRequest = new WeakMap<BridgeOptions, { query: string }>();

export function needsFacetRestore(options: BridgeOptions, query: string): boolean {
  return latestFacetRequest.get(options)?.query !== query;
}

export function invalidatePendingFacets(options: BridgeOptions): void {
  latestFacetRequest.delete(options);
}

function emptyGateway(): GatewaySearchResponse {
  return { results: [{ hits: [], facets: {}, page: 0, nbPages: 0, nbHits: 0 }] };
}

export async function handleCannySearch(
  options: BridgeOptions,
  cannyBody: CannySearchBody,
  target?: Window & typeof globalThis,
): Promise<CannySearchResponse> {
  const activeViewer = () => viewerLoggedIn(target) ? viewerId(target) : "";
  const viewer = activeViewer();
  const textSearch =
    typeof cannyBody.textSearch === "string" ? cannyBody.textSearch : "";
  const facetRequest = { query: textSearch.trim() };
  latestFacetRequest.set(options, facetRequest);
  const { luceneMode } = await ensureSettings(options.storage);
  const body: CannySearchBody = {
    ...cannyBody,
    textSearch,
    filters: { ...getFilterState(), sort: getEffectiveSort(textSearch) },
  };
  const pageSize = readHitsPerPage(body);
  const page = readPageIndex(body);
  // Page zero is identical for mixed and gateway-only results. Start it while
  // the worker scans IndexedDB. Later pages need a prefix only for a mixed list.
  const fetchGateway = (mixed: boolean) => {
    const paging = mixed && page > 0
      ? { page: 0, hitsPerPage: Math.min(500, (page + 1) * pageSize) }
      : undefined;
    return performEnumSearch(options.transport, body, luceneMode, paging).then(
      (gateway) => ({ gateway }),
      (error: unknown) => ({ error }),
    );
  };
  let request = page === 0 ? fetchGateway(false) : undefined;
  const getGateway = async (mixed: boolean) => {
    const response = await (request ??= fetchGateway(mixed));
    if ("gateway" in response) return response.gateway;
    if (!mixed) throw response.error;
    console.warn("[vrcfb] gateway search failed; using private-board index", response.error);
    return emptyGateway();
  };

  if (target) await hydrateViewerVotes(options.storage, target);
  let gatewayResponse: GatewaySearchResponse | undefined;
  let local: LocalResult = { facets: { facets: {}, stats: {} } };
  if (target && viewer) {
    const query = {
      viewer,
      body: { textSearch, filters: body.filters, page, pages: body.pages },
      luceneMode,
    };
    local = await searchLocalIndex(target, query, async (votes) => {
      gatewayResponse ??= await getGateway(true);
      if (activeViewer() !== viewer) {
        return { gatewayHits: [], viewerVotes: new Map(), scoreDeltas: new Map() };
      }
      const rawHits = gatewayResponse.results?.[0]?.hits;
      const hits = Array.isArray(rawHits) ? rawHits : [];
      const viewerVotes = buildViewerVoteMap(target, hits, votes);
      const scoreDeltas = new Map<string, number>();
      for (const { postId } of votes) {
        const delta = viewerScoreDelta(postId);
        if (delta) scoreDeltas.set(postId, delta);
      }
      return {
        gatewayHits: hits.map((hit) => normalizeGatewayHit(hit ?? {}, viewerVotes)),
        viewerVotes,
        scoreDeltas,
      };
    });
  }
  gatewayResponse ??= await getGateway(false);
  if (viewer && activeViewer() !== viewer) {
    return { result: { posts: [], hasNextPage: false }, stale: true };
  }
  let cannyResponse: CannySearchResponse;
  if (local.page) {
    cannyResponse = { result: local.page };
  } else {
    const votes = target ? buildViewerVoteMap(target, gatewayResponse.results?.[0]?.hits) : undefined;
    cannyResponse = mapGatewayToCanny(gatewayResponse, votes);
  }

  // Canny can display these posts even when a newer request owns the filters.
  const context: SearchContext = {
    cannyBody: body,
    gatewayResponse,
    cannyResponse,
  };
  dispatchSearchContext(context);

  // A newer list/facet request owns the sidebar and Redux refresh. Canny's
  // intercepted request still receives the full result so its list can render.
  if (latestFacetRequest.get(options) !== facetRequest) {
    return { ...cannyResponse, stale: true };
  }

  if (viewer !== facetViewer) {
    lastAdditional = {};
    lastShownFacets = {};
    facetViewer = viewer;
  }
  const gatewayFacets = extractFacets(gatewayResponse);
  const baseFacets = mergeSearchFacets(gatewayFacets, local.facets);
  const selected = luceneMode ? [] : selectedEnumFacets(body);
  const fromGateway = gatewayAdditional(gatewayResponse, selected);
  const additional =
    selected.length === 0
      ? {}
      : combineAdditional(
          selected,
          fromGateway.counts,
          fromGateway.seen,
          local.facets.additional ?? {},
        );
  const nextFacets: SearchFacets = {
    facets: baseFacets.facets,
    additional,
    stats: baseFacets.stats,
  };
  lastShownFacets = nextFacets.facets;
  lastAdditional = additional;
  dispatchFacets(nextFacets);

  return cannyResponse;
}

export function createMemoryStorage(
  initial: Partial<BridgeSettings> = {},
): BridgeStorage {
  const map = new Map<string, unknown>([
    [STORAGE_KEYS.luceneMode, initial.luceneMode ?? false],
  ]);
  return {
    async get<T>(key: string, fallback: T): Promise<T> {
      return map.has(key) ? (map.get(key) as T) : fallback;
    },
    async set<T>(key: string, value: T): Promise<void> {
      map.set(key, value);
    },
  };
}
