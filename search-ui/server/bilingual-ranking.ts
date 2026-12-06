import { ESTransporter, type ElasticsearchQuery, type SearchRequest } from "searchkit";
import type { OpenSearchTarget } from "./agent-api";

const NATIVE_PREFIX = 10;
const TRANSLATED_LIMIT = 5;

type BilingualCandidate = {
  index: string;
  query: ElasticsearchQuery;
  translated: ElasticsearchQuery;
  filter?: NonNullable<ElasticsearchQuery["bool"]>["filter"];
};
type ProbeHit = { _id?: string; _score?: number | null };

export async function rankBilingualCandidates(target: OpenSearchTarget, candidates: BilingualCandidate[]): Promise<ElasticsearchQuery[]> {
  if (candidates.length === 0) return [];

  const transport = new ESTransporter({
    host: target.opensearchUrl.replace(/\/$/u, ""),
    auth: { username: target.opensearchUser, password: target.opensearchPassword },
  }, { debug: false });
  const probe = (indexName: string, query: ElasticsearchQuery, size: number): SearchRequest => ({
    indexName,
    request: { indexName },
    body: { size, query, _source: false, track_total_hits: false, sort: [{ _score: "desc" }, { created: "desc" }] },
  });
  const requests = candidates.flatMap(({ index, query, translated, filter }) => [
    probe(index, query, NATIVE_PREFIX),
    probe(index, { bool: { must: [translated], filter } }, NATIVE_PREFIX + TRANSLATED_LIMIT),
  ]);

  try {
    const responses = await transport.msearch(requests);
    return candidates.map(({ query }, position) => {
      const native = responses[position * 2];
      const translated = responses[position * 2 + 1];
      if (!native?.hits || !translated?.hits || native.timed_out || translated.timed_out || translated.hits.hits.length === 0) return query;
      const nativeHits: ProbeHit[] = native.hits.hits;
      const translatedHits: ProbeHit[] = translated.hits.hits;
      const nativeIds = nativeHits.flatMap((hit) => hit._id ? [hit._id] : []);
      const translatedIds = translatedHits.flatMap((hit) => hit._id && !nativeIds.includes(hit._id) ? [hit._id] : []).slice(0, TRANSLATED_LIMIT);
      if (translatedIds.length === 0) return query;
      const order = [...nativeIds, ...translatedIds];
      const upperBound = Math.ceil(nativeHits[0]?._score ?? 0) + 1;
      const ranked: ElasticsearchQuery[] = order.map((id, position) => ({
        constant_score: { filter: { ids: { values: [id] } }, boost: upperBound * (order.length - position) },
      }));
      // Fetched IDs passed the filters on this backing index. An ID that also
      // matches the native query appears once, with its strongest score.
      return { dis_max: { queries: [query, ...ranked] } };
    });
  } catch {
    return candidates.map(({ query }) => query);
  }
}
