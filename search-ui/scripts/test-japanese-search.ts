import assert from "node:assert/strict";
import { searchAgent } from "../server/agent-api";
import { japaneseQuestionQuery } from "../server/japanese-question";
import { createSearchService } from "../server/search-service";
import { bulkIndex, deleteIndex, recreateIndex, searchUrl } from "./opensearch-harness";

const index = `feedback-japanese-test-${process.pid}`;
const target = { index, opensearchUrl: searchUrl(), opensearchUser: "test", opensearchPassword: "test" };
const service = createSearchService(target);

function report(post_id: string, title: string, details = "") {
  return { post_id, title, details, combined_text: `${title} ${details}`, created: "2026-01-01",
    status: "open", board: { urlName: "bug-reports" } };
}

async function results(q: string, expected: string[]) {
  const response = await service.search(false, [{ indexName: `${index}_relevance_desc`, params: {
    query: q, page: 0, hitsPerPage: 20, facets: [],
  } }]);
  const website = response.body.results[0] as { hits: Array<{ post_id: string }>; nbHits: number };
  const ids = website.hits.map((hit) => hit.post_id);
  assert.equal(website.nbHits, expected.length, `${q}: ${ids.join(", ")}`);
  assert.deepEqual(new Set(ids), new Set(expected), q);
  const agent = await searchAgent(target, { q, page: 0, limit: 20 });
  assert.ok(agent.ok, JSON.stringify(agent));
  assert.equal(agent.body.nbHits, website.nbHits, q);
  assert.deepEqual(agent.body.hits.map((hit) => hit.post_id), ids, q);
}

await recreateIndex(index);
try {
  await bulkIndex(index, [
    report("before-fails", "ログインする前にソーシャルが更新されない"),
    report("after-fails", "ソーシャルがログイン後更新されない"),
    report("before-works", "ログイン前はソーシャルが更新される"),
    report("after-works", "ソーシャルの動作", "ログイン後はソーシャルが更新された。プロフィールは更新されない。"),
    report("different-trigger", "ワールドに入った後、ソーシャルが更新されない"),
    report("different-topic", "ログイン後、プロフィールが更新されない"),
    report("different-clause", "ログイン後、プロフィールが更新される。別の状況ではソーシャルが更新されない"),
    report("different-fields", "ログイン後にプロフィールが更新される", "ソーシャルが更新されない"),
    report("mixed-timing", "ログイン前は正常。ログイン後はソーシャルが更新されない"),
    report("negated-negative", "ログイン後、ソーシャルが更新されなかったわけではない"),
    report("negated-positive", "ログイン後、ソーシャルが更新されることはない"),
    report("opening-crash", "インベントリを開くと絶対強制クラッシュ。"),
    report("opening-no-crash", "インベントリを開くとクラッシュしなかった"),
    report("opening-no-crash-topic", "インベントリを開いたらクラッシュはしない"),
    report("before-opening-crash", "インベントリを開く前にクラッシュした"),
    report("after-opening-crash", "インベントリを開いた後にクラッシュした"),
    report("unity-upload-fails", "更新後、Unityからアバターがアップロード出来なくなりました"),
    report("avatar-upload-works", "更新後、Unityからアバターがアップロードできました"),
    report("unrelated-upload", "更新後、Blenderからアバターがアップロードできない"),
  ]);

  for (const [q, expected] of [
    ["ログイン前にソーシャルが更新されない", ["before-fails"]],
    ["ログイン後にソーシャルが更新されない", ["after-fails"]],
    ["ログインする前にソーシャルが更新される", ["before-works"]],
    ["ログインしてからソーシャルが更新されます", ["after-works"]],
    ["ワールドに入った後、ソーシャルが更新されない", ["different-trigger"]],
    ["インベントリを開こうとするとクラッシュする", ["opening-crash"]],
    ["インベントリを開いたらクラッシュしなかった", ["opening-no-crash", "opening-no-crash-topic"]],
    ["インベントリを開く前にクラッシュした", ["before-opening-crash"]],
    ["インベントリを開いた後にクラッシュした", ["after-opening-crash"]],
    ["更新後、Unityからアバターがアップロードできない", ["unity-upload-fails"]],
    ["更新後、Unityからアバターがアップロードできます", ["avatar-upload-works"]],
  ] as const) {
    assert.ok(japaneseQuestionQuery(q), q);
    await results(q, [...expected]);
  }

  for (const q of ["なぜログイン後にソーシャルが更新されないのですか？", "ログインしてからソーシャルが更新されますか",
    "インベントリを開いたらクラッシュしなかったのはなぜ"]) {
    assert.ok(!japaneseQuestionQuery(q), q);
    await results(q, []);
  }
  for (const q of ["マイクが使えない", "インベントリがクラッシュする", '"ログイン後にソーシャルが更新されない"',
    "ログイン前後にソーシャルが更新されない", "ログイン後と再起動前にソーシャルが更新されない"]) {
    assert.ok(!japaneseQuestionQuery(q), q);
  }
  console.log("Japanese report phrases preserve timing, polarity and subject in website and agent results");
} finally {
  await deleteIndex(index);
}
