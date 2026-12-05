import API from "@searchkit/api";
import type { ElasticsearchQuery, ElasticsearchResponseBody, MultipleQueriesQuery, SearchAttribute, SearchRequest } from "searchkit";
import type { OpenSearchTarget } from "./agent-api";
import { AnalyticsError, withoutInnerHits } from "./analytics-api";
import { applyExcludeFacets } from "./facet-exclusion";
import { buildLuceneQueryBody } from "./lucene-query";
import { type PhraseMode, withPhraseFallback } from "./phrase-mode";
import { degradedPlainQuery, instantSearchStrictQuery, isAudioDevicePairQuestion, rejectTooManyNestedClauses, retryWithoutNestedClauses, searchkitConfig } from "./searchkit-config";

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
  function options(lucene: boolean, mode: PhraseMode, degraded: boolean, generalizePair: boolean, transform?: Transform) {
    return {
      getQuery: lucene ? (query: string) => buildLuceneQueryBody(query.trim(), mode)
        : (query: string, attributes: SearchAttribute[]) => degraded
          ? degradedPlainQuery(query, attributes, mode, generalizePair)
          : instantSearchStrictQuery(query, attributes, undefined, mode, generalizePair),
      hooks: {
        beforeSearch: async (requests: SearchRequest[]) => {
          // Full comments/voters are already retrieved from _source. Searchkit's
          // unnamed inner_hits collide when several filters use the same nested path.
          const filtered = applyExcludeFacets(requests).map((request) => ({
            ...request, body: { ...request.body, track_total_hits: true, query: withoutInnerHits(request.body.query) as ElasticsearchQuery },
          }));
          return transform ? transform(filtered) : filtered;
        },
        afterSearch: async (_requests: SearchRequest[], responses: ElasticsearchResponseBody[]) => rejectTooManyNestedClauses(responses),
      },
    };
  }
  async function run(lucene: boolean, requests: MultipleQueriesQuery[], generalizePair: boolean, transform?: Transform) {
    let degraded = false;
    const body = await retryWithoutNestedClauses(lucene, (nextDegraded) => {
      degraded = nextDegraded;
      return withPhraseFallback((mode) => apiClient.handleRequest(requests, options(lucene, mode, nextDegraded, generalizePair, transform)), extractElasticsearchBadRequestDetail);
    });
    return { body, degraded };
  }
  async function search(lucene: boolean, requests: MultipleQueriesQuery[], transform?: Transform) {
    const paired = !lucene && requests.map((request) => isAudioDevicePairQuestion(searchRequestText(request)));
    if (!paired || !paired.some(Boolean)) return run(lucene, requests, false, transform);

    // Both passes need to see the same backing index even if ingest swaps the alias.
    const pinned = transform ? undefined : await resolveIndex();
    const pin = pinned === undefined ? transform : (parts: SearchRequest[]) => parts.map((part) =>
      part.indexName === target.index ? { ...part, indexName: pinned } : part,
    );
    const exact = await run(false, requests, false, pin);
    const pending = exact.body.results.flatMap((row, index) => {
      const request = requests[index];
      return request && paired[index] && "nbHits" in row && row.nbHits === 0 ? [{ request, index }] : [];
    });
    if (pending.length === 0) return exact;

    const general = await run(false, pending.map(({ request }) => request), true, pin);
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
    }));
    if (!query) throw new AnalyticsError("Could not compile the current filter");
    return query;
  }
  return { search, compile };
}
