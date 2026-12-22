import assert from "node:assert/strict";
import { Worker as Thread } from "node:worker_threads";
import { buildSync } from "esbuild";
import { fixtureDatabase } from "./search-worker-fixture.mjs";
import { setSort, toggleRefinement } from "../src/core/filter-state";
import { toStoredPost } from "../src/core/private-search";
import { createMemoryStorage, handleCannySearch, onFacets } from "../src/core/search-handler";
import type { BridgeOptions, SearchFacets } from "../src/core/types";
import { recordViewerVote } from "../src/core/viewer-votes";

const rows = [
  toStoredPost({ _id: "a", title: "Avatar", score: 10, board: { name: "One" } }, "one"),
  toStoredPost({ _id: "b", title: "Avatar", score: 20, board: { name: "Two" } }, "two"),
  toStoredPost({ _id: "c", title: "Camera", score: 3, board: { name: "One" },
    voters: [{ aliasID: "viewer" }] }, "one"),
];

// Run the bundled entry on a real thread. Only IndexedDB and the browser's
// delivery of transferred ports need adapters in Node.
const source = buildSync({
  entryPoints: ["src/core/search-worker.ts"], bundle: true, write: false, target: "es2020",
}).outputFiles[0].text;
let starts = 0;
let failNext = false;
let thread: Thread | undefined;
class TestWorker {
  onerror?: () => void;
  constructor() {
    starts++;
    thread = new Thread(new URL("./search-worker-fixture.mjs", import.meta.url), {
      execArgv: [],
      workerData: { rows, url: "data:text/javascript;base64," + Buffer.from(source).toString("base64") },
    });
    thread.on("error", (e) => { throw e; });
  }
  postMessage(data: unknown, ports: MessagePort[]) {
    if (failNext) {
      queueMicrotask(() => this.onerror?.());
    } else {
      thread!.postMessage({ data, ports }, ports);
    }
  }
  terminate() { void thread!.terminate(); }
}
Object.assign(globalThis, { __SEARCH_WORKER__: source, Worker: TestWorker });

let pageReads = 0;
const viewer = { _id: "viewer" };
const target = {
  __data: { viewer },
  get indexedDB() { pageReads++; return fixtureDatabase(rows); },
} as unknown as Window & typeof globalThis;
let calls = 0;
const paging: { page: number; hitsPerPage: number }[] = [];
let release!: () => void;
const gate = new Promise<void>((resolve) => { release = resolve; });
const options: BridgeOptions = {
  storage: createMemoryStorage(),
  async transport(req) {
    calls++;
    const [{ params }] = JSON.parse(req.body!);
    paging.push({ page: params.page, hitsPerPage: params.hitsPerPage });
    if (params.query === "avatar") await gate;
    const hits = [{ objectID: "public", title: params.query, score: 9 }];
    return { status: 200, statusText: "OK", headers: {},
      responseText: JSON.stringify({ results: [{ hits, facets: {} }, { facets: {} }] }) };
  },
};
const observed: SearchFacets[] = [];
onFacets((facets) => observed.push(facets));
toggleRefinement("board_name", "One");
setSort("score_desc");
const search = (textSearch: string) => handleCannySearch(options, { textSearch }, target);
try {
  const first = search("avatar");
  const second = await search("camera");
  assert.equal(second.result?.posts[1]?.viewerVote, 1);
  assert.equal(second.result?.posts[1]?._id, "c");
  recordViewerVote("a", 1);
  release();
  const older = await first;
  assert.equal(older.stale, true);
  assert.deepEqual(older.result?.posts.map((p) => [p._id, p.score]), [["a", 11], ["public", 10]]);
  assert.equal(older.result?.posts[0]?.viewerVote, 1);
  assert.equal(observed.length, 1);

  const current = await search("avatar");
  assert.deepEqual(current.result, older.result);
  assert.deepEqual(observed.at(-1)?.additional?.board_name, { Two: 1 });
  assert.equal(observed.at(-1)?.facets.board_name?.One, 1);
  assert.equal(pageReads, 0);
  assert.equal(starts, 1);
  assert.equal(calls, 3);

  await handleCannySearch(options, { textSearch: "avatar", page: 1 }, target);
  await handleCannySearch(options, { textSearch: "unrelated", page: 1 }, target);
  assert.deepEqual(paging.slice(-2), [{ page: 0, hitsPerPage: 20 }, { page: 1, hitsPerPage: 10 }]);

  const switching = search("avatar");
  viewer._id = "someone-else";
  assert.deepEqual((await switching).result?.posts, []);
  assert.deepEqual((await search("avatar")).result?.posts.map((p) => p._id), ["public"]);
  viewer._id = "viewer";

  failNext = true;
  const previousCalls = calls;
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (message) => warnings.push(message);
  try {
    const fallback = await search("avatar");
    assert.deepEqual(fallback.result?.posts.map((p) => p._id).sort(), ["a", "public"]);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /in-page private search/);
  assert.ok(pageReads > 0);
  assert.equal(calls, previousCalls + 1);
} finally {
  await thread?.terminate();
}
console.info("search worker tests passed");
