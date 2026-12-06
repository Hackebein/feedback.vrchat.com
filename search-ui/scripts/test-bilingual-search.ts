import assert from "node:assert/strict";
import { buildAgentSearchBody, queryOpenSearch, searchAgent } from "../server/agent-api";
import { bilingualQuery } from "../server/bilingual-query";
import { createSearchService } from "../server/search-service";
import { bulkIndex, deleteIndex, recreateIndex, searchUrl } from "./opensearch-harness";

const index = `feedback-bilingual-test-${process.pid}`;
const target = { index, opensearchUrl: searchUrl(), opensearchUser: "test", opensearchPassword: "test" };
const service = createSearchService(target);

function report(post_id: string, title: string, board = "android", status = "tracked", created = "2026-01-01") {
  return { post_id, title, created, status, board: { urlName: board }, combined_text: title };
}

async function website(q: string, { page = 0, size = 50, filters = [] as string[], lucene = false } = {}) {
  const response = await service.search(lucene, [{ indexName: `${index}_relevance_desc`, params: {
    query: q, page, hitsPerPage: size, facetFilters: filters, facets: ["board_slug"],
  } }]);
  const row = response.body.results[0] as { hits: Array<{ post_id: string }>; nbHits: number };
  return { ids: row.hits.map((hit) => hit.post_id), total: row.nbHits };
}

async function agent(q: string, { page = 0, limit = 20, board, status }: { page?: number; limit?: number; board?: string; status?: string } = {}) {
  const response = await searchAgent(target, { q, page, limit, board, status });
  assert.ok(response.ok, JSON.stringify(response));
  return { ids: response.body.hits.map((hit) => hit.post_id), total: response.body.nbHits };
}

async function rawIds(body: unknown) {
  const result = await queryOpenSearch(target, body);
  assert.ok(result.ok, JSON.stringify(result));
  return (result.body as { hits: { hits: Array<{ _id: string }> } }).hits.hits.map((hit) => hit._id);
}

function audioQuestion(language: "en" | "ja", timing: "before" | "after", works: boolean) {
  return language === "ja"
    ? `Androidでヘッドホンからスピーカーに切り替え${timing === "after" ? "た後" : "る前"}、マイクが${works ? "使える" : "使えない"}`
    : `Android microphone ${works ? "works" : "stops working"} ${timing} switching from headphones to speakers`;
}

const timingReports = (["before", "after"] as const).flatMap((timing) => [false, true].flatMap((works) => {
  const state = works ? "works" : "fails";
  return [
    report(`en-${timing}-${state}`, `Microphone ${works ? "works" : "does not work"} ${timing} switching from headphones to speakers.`),
    report(`ja-${timing}-${state}`, audioQuestion("ja", timing, works)),
  ];
}));

await recreateIndex(index);
try {
  await bulkIndex(index, [
    ...Array.from({ length: 12 }, (_, slot) => report(`en-inventory-${slot}`, `Inventory crash with item ${slot}`, "android", "open", `2026-01-${String(slot + 1).padStart(2, "0")}`)),
    report("ja-inventory-a", "インベントリを開くとクラッシュする", "android", "open"),
    report("ja-inventory-b", "インベントリで強制終了", "bug-reports", "open"),
    report("mixed-inventory", "Inventory crash インベントリがクラッシュする", "android", "open", "2025-01-01"),
    ...timingReports,
    report("ja-other-platform", audioQuestion("ja", "after", false).replace("Androidで", ""), "ios-mobile-beta"),
    report("ja-reverse", "Androidでスピーカーからヘッドホンに切り替えた後、マイクが使えない"),
    report("ja-negated-positive", "Androidでヘッドホンからスピーカーに切り替えた後、マイクが使えるわけではない"),
    report("ja-negated-failure", "Androidでヘッドホンからスピーカーに切り替えた後、マイクが使えないわけではない"),
    report("en-negated-failure", "Microphone does not stop working after switching from headphones to speakers."),
    report("en-mixed-timing", "Microphone works before switching from headphones to speakers, but microphone does not work after switching from headphones to speakers."),
    report("ja-general-failure", "Androidでオーディオデバイスを切り替えた後、マイクが使えない", "android", "open"),
    report("en-general-failure", "Microphone does not work after switching audio devices", "android", "open"),
  ]);

  for (const q of ["inventory crash", "inventory crash?", "インベントリ クラッシュ", "インベントリ クラッシュ？"]) {
    const native = await rawIds(buildAgentSearchBody({ q, page: 0, limit: 50 }));
    const expanded = await website(q);
    assert.deepEqual(expanded.ids.slice(0, Math.min(10, native.length)), native.slice(0, 10), `${q} native prefix`);
    assert.ok(native.every((id) => expanded.ids.includes(id)), `${q} keeps all original hits`);
    assert.ok(expanded.total > native.length, `${q} adds other-language results`);
    assert.equal(new Set(expanded.ids).size, expanded.total, `${q} never repeats a bilingual hit`);
    const paged: Array<string | undefined> = [];
    for (let page = 0; page * 6 < expanded.total; page += 1) {
      const current = await website(q, { page, size: 6 });
      assert.deepEqual(await agent(q, { page, limit: 6 }), current);
      assert.equal(current.total, expanded.total);
      paged.push(...current.ids);
    }
    assert.deepEqual(paged, expanded.ids, `${q} order is independent of page size`);
  }

  const filters = ["board_slug:android", "status:open"];
  const filtered = await website("inventory crash", { filters });
  assert.ok(filtered.ids.includes("ja-inventory-a"));
  assert.ok(!filtered.ids.includes("ja-inventory-b"));
  const compiled = await service.compile({ query: "inventory crash", facetFilters: filters }, false, index);
  const aggregates = await rawIds({ query: compiled, size: 50 });
  assert.deepEqual(new Set(aggregates), new Set(filtered.ids), "analytics uses the same bilingual result set");
  assert.ok(!(await website("inventory crash", { lucene: true })).ids.includes("ja-inventory-a"));

  for (const language of ["en", "ja"] as const) {
    for (const timing of ["before", "after"] as const) {
      for (const works of [false, true]) {
        const q = audioQuestion(language, timing, works);
        const state = works ? "works" : "fails";
        const other = language === "en" ? "ja" : "en";
        const matched = await website(q);
        const extraNegation = timing === "after" && !works ? ["ja-negated-positive"] : [];
        assert.equal(matched.ids[0]?.slice(0, 3), `${language}-`, q);
        assert.deepEqual(new Set(matched.ids), new Set([`${language}-${timing}-${state}`, `${other}-${timing}-${state}`, ...extraNegation]), q);
        assert.deepEqual(await agent(q), matched);
      }
    }
    const q = audioQuestion(language, "after", false);
    const fallback = await website(q, { filters: ["status:open"] });
    assert.deepEqual(new Set(fallback.ids), new Set(["en-general-failure", "ja-general-failure"]));
    assert.deepEqual(await agent(q, { status: "open" }), fallback);
    assert.deepEqual(await website(audioQuestion(language, "before", false), { filters: ["status:open"] }), { ids: [], total: 0 });
    const ios = q.replace("Android", "iOS");
    assert.deepEqual(await website(ios), { ids: ["ja-other-platform"], total: 1 });
    assert.deepEqual(await agent(ios), { ids: ["ja-other-platform"], total: 1 });
  }

  for (const q of ["inventory does not crash", "インベントリがクラッシュしない", "avatar upload after changing worlds",
    "Androidでヘッドホンからスピーカーに切り替える前と後、マイクが使えない", '"inventory crash"']) {
    assert.equal(bilingualQuery(q), undefined, q);
  }
  for (const q of [
    "Why does my Android microphone stop working after switching from headphones to speakers?",
    "Why does my Android microphone stop working after switching from headphones to speakers",
    "Androidでヘッドホンからスピーカーに切り替えた後、マイクが使えないのはなぜですか？",
  ]) {
    assert.equal(bilingualQuery(q), undefined, q);
    assert.deepEqual(await website(q), { ids: [], total: 0 }, q);
    assert.deepEqual(await agent(q), { ids: [], total: 0 }, q);
  }
  const afterStatement = "After I switch from headphones to speakers on Android, my microphone does not work";
  const afterResults = await website(afterStatement);
  assert.deepEqual(new Set(afterResults.ids), new Set(["en-after-fails", "ja-after-fails", "ja-negated-positive"]));
  assert.deepEqual(await agent(afterStatement), afterResults);
  const beforeResults = await website(afterStatement.replace("After", "Before"));
  assert.deepEqual(new Set(beforeResults.ids), new Set(["en-before-fails", "ja-before-fails"]));
  const affirmative = await website(afterStatement.replace("does not work", "works"));
  assert.deepEqual(new Set(affirmative.ids), new Set(["en-after-works", "ja-after-works"]));
  console.log("Bilingual search keeps native order, applies filters and paging, and preserves timing and polarity in both directions");
} finally {
  await deleteIndex(index);
}
