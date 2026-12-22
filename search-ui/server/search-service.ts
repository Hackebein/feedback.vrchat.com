import API from "@searchkit/api";
import type { ElasticsearchQuery, ElasticsearchResponseBody, MultipleQueriesQuery, SearchAttribute, SearchRequest } from "searchkit";
import type { OpenSearchTarget } from "./agent-api";
import { AnalyticsError, withoutInnerHits } from "./analytics-api";
import { bilingualQuery, type BilingualQuery } from "./bilingual-query";
import { rankBilingualCandidates } from "./bilingual-ranking";
import { applyExcludeFacets } from "./facet-exclusion";
import { buildLuceneQueryBody } from "./lucene-query";
import { type PhraseMode, withPhraseFallback } from "./phrase-mode";
import {
  degradedPlainQuery,
  instantSearchStrictQuery,
  isAudioDevicePairQuestion,
  rejectTooManyNestedClauses,
  restorePostAuthorBuckets,
  retryWithoutNestedClauses,
  searchkitConfig,
  withPostAuthorFacetCount,
} from "./searchkit-config";

export function extractElasticsearchBadRequestDetail(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const msg = err.message;
  try {
    const parsed = JSON.parse(msg) as { responses?: Array<{ status?: number; error?: unknown }>; status?: number };
    const first = parsed.responses?.[0];
    if (parsed.status === 400 || first?.status === 400) {
      if (first?.error !== undefined && first.error !== null) return typeof first.error === "string" ? first.error : JSON.stringify(first.error);
      return msg;
    }
  } catch { /* not Searchkit JSON */ }
  return /Elasticsearch request failed with status 400\b/.test(msg) ? msg : undefined;
}

export function searchRequestText({ params }: MultipleQueriesQuery): string {
  if (typeof params === "string") return new URLSearchParams(params).get("query") ?? "";
  return params && typeof params === "object" && "query" in params && typeof params.query === "string" ? params.query : "";
}

export function createSearchService(target: OpenSearchTarget, resolveIndex = async () => target.index) {
  const apiClient = API(searchkitConfig(target.opensearchUrl, target.opensearchUser, target.opensearchPassword));
  type Transform = (requests: SearchRequest[]) => SearchRequest[];
  type Plans = Map<string, BilingualQuery | undefined>;
  function options(lucene: boolean, mode: PhraseMode, degraded: boolean, generalizePair: boolean, plans: Plans, pinned?: string, transform?: Transform) {
    const expand = mode === "strict" && !degraded;
    return {
      getQuery: lucene ? (query: string) => buildLuceneQueryBody(query.trim(), mode)
        : (query: string, attributes: SearchAttribute[]): ElasticsearchQuery => {
          const native = plans.get(query)?.native;
          if (native) return expand ? native : { match_none: {} };
          return degraded
            ? degradedPlainQuery(query, attributes, mode, generalizePair)
            : instantSearchStrictQuery(query, attributes, undefined, mode, generalizePair);
        },
      hooks: {
        beforeSearch: async (requests: SearchRequest[]) => {
          // Full comments/voters are already retrieved from _source. Searchkit's
          // unnamed inner_hits collide when several filters use the same nested path.
          const filtered = applyExcludeFacets(requests).map((request) => withPostAuthorFacetCount({
            ...request,
            indexName: pinned && request.indexName === target.index ? pinned : request.indexName,
            body: { ...request.body, track_total_hits: true, query: withoutInnerHits(request.body.query) as ElasticsearchQuery },
          }));
          const candidates = expand && pinned ? filtered.flatMap((part, position) => {
            const translated = plans.get(searchRequestText(part.request))?.translated;
            const query = part.body.query;
            return translated && query && part.indexName === pinned ? [{ index: pinned, query, translated, filter: query.bool?.filter, position }] : [];
          }) : [];
          const ranked = await rankBilingualCandidates(target, candidates);
          candidates.forEach(({ position }, index) => { filtered[position]!.body.query = ranked[index]!; });
          return transform ? transform(filtered) : filtered;
        },
        afterSearch: async (_requests: SearchRequest[], responses: ElasticsearchResponseBody[]) => {
          const checked = await rejectTooManyNestedClauses(responses);
          return checked.map(restorePostAuthorBuckets);
        },
      },
    };
  }
  async function run(lucene: boolean, requests: MultipleQueriesQuery[], generalizePair: boolean, plans: Plans, pinned?: string, transform?: Transform) {
    let degraded = false;
    const body = await retryWithoutNestedClauses(lucene, (nextDegraded) => {
      degraded = nextDegraded;
      return withPhraseFallback((mode) => apiClient.handleRequest(requests, options(lucene, mode, nextDegraded, generalizePair, plans, pinned, transform)), extractElasticsearchBadRequestDetail);
    });
    return { body, degraded };
  }
  async function search(lucene: boolean, requests: MultipleQueriesQuery[], transform?: Transform, backingIndex?: string) {
    const texts = lucene ? [] : requests.map(searchRequestText);
    const plans: Plans = new Map(texts.map((text) => [text, bilingualQuery(text)]));
    const paired = texts.map((text) => plans.get(text)?.paired || isAudioDevicePairQuestion(text));
    // Ranked candidates and both device-pair passes must read the same backing index.
    const pinned = backingIndex ?? (paired.some(Boolean) || [...plans.values()].some(Boolean) ? await resolveIndex() : undefined);
    const exact = await run(lucene, requests, false, plans, pinned, transform);
    const pending = exact.body.results.flatMap((row, index) => {
      const request = requests[index];
      return request && paired[index] && "nbHits" in row && row.nbHits === 0 ? [{ request, index }] : [];
    });
    if (pending.length === 0) return exact;

    const fallbackRequests = pending.map(({ request }) => request);
    const fallbackPlans: Plans = new Map(fallbackRequests.map((request) => {
      const text = searchRequestText(request);
      return [text, bilingualQuery(text, true)];
    }));
    const general = await run(false, fallbackRequests, true, fallbackPlans, pinned, transform);
    const results = [...exact.body.results];
    pending.forEach(({ index }, position) => {
      results[index] = general.body.results[position] ?? results[index]!;
    });
    return { body: { ...exact.body, results }, degraded: exact.degraded };
  }
  async function compile(params: Record<string, unknown>, lucene: boolean, index: string): Promise<ElasticsearchQuery> {
    let query: ElasticsearchQuery | undefined;
    // Identical settings, nested filters, query modes, and recovery to the Posts request.
    await search(lucene, [{ indexName: target.index, params: { ...params, facets: [], hitsPerPage: 0, page: 0 } }], (requests) => requests.map((request) => {
      query = request.body.query;
      return { ...request, indexName: index, body: { query, size: 0, _source: false, track_total_hits: true } };
    }), index);
    if (!query) throw new AnalyticsError("Could not compile the current filter");
    return query;
  }
  return { search, compile };
}
