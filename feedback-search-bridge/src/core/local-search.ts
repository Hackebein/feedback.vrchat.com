import { normalizeGatewayHit, readHitsPerPage, readPageIndex } from "./mapping";
import {
  createPrivateSearch,
  mergeSearchHits,
  paginateMergedHits,
  readSortKey,
} from "./private-search";
import { scanPrivateIndex } from "./private-store";
import type { CannySearchBody, CannySearchResponse, SearchFacets } from "./types";
import { voteSource, type VoteSource } from "./viewer-votes";

export type LocalQuery = {
  viewer: string;
  body: CannySearchBody;
  luceneMode: boolean;
};

export type MergeInput = {
  gatewayHits: Record<string, unknown>[];
  viewerVotes: Map<string, number>;
  scoreDeltas: Map<string, number>;
};

export type PrepareMerge = (votes: VoteSource[]) => Promise<MergeInput>;

export type LocalResult = {
  facets: SearchFacets;
  page?: CannySearchResponse["result"];
};

export type WorkerReply =
  | { votes: VoteSource[] }
  | { result: LocalResult }
  | { error: string };

/** Keep private post bodies in the worker until we know which page to return. */
export async function runLocalSearch(
  { viewer, body, luceneMode }: LocalQuery,
  prepareMerge: PrepareMerge,
  fallbackTarget?: Window & typeof globalThis,
): Promise<LocalResult> {
  const { add, matches, scores, facets } = createPrivateSearch(body, luceneMode);
  try {
    // Let the page handle input between batches if the browser blocks workers.
    await scanPrivateIndex(viewer, add, fallbackTarget, fallbackTarget ? 64 : undefined);
  } catch (error) {
    if (!fallbackTarget) throw error;
    // Storage can be disabled. Never mix a partial scan into the gateway page.
    return { facets: { facets: {}, stats: {} } };
  }
  if (!matches.length) return { facets };

  // Paging and vote overlays depend on which private posts matched. The page
  // owns both the privileged gateway transport and the live vote state.
  const { gatewayHits, viewerVotes, scoreDeltas } = await prepareMerge(
    matches.map(({ payload }) => voteSource(viewer, payload)),
  );
  const local = matches.map((post) => ({
    ...post,
    payload: normalizeGatewayHit(post.payload, viewerVotes, {
      restoreScraperVote: false,
      scoreDelta: scoreDeltas.get(post._id) ?? 0,
    }),
  }));
  const merged = mergeSearchHits(
    gatewayHits, local, readSortKey(body), body.textSearch ?? "", luceneMode, scores,
  );
  return { facets, page: paginateMergedHits(merged, readPageIndex(body), readHitsPerPage(body)) };
}
