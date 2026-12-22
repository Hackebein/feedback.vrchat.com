import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import API from "@searchkit/api";
import {
  buildAgentSearchBody,
  parseAgentSearchQuery,
  searchAgent,
} from "../server/agent-api";
import { buildLuceneQueryBody } from "../server/lucene-query";
import { createSearchService } from "../server/search-service";
import {
  phraseAnalyzer,
  phraseSearchFields,
  withPhraseFallback,
  type PhraseMode,
} from "../server/phrase-mode";
import {
  FUZZY_CLAUSE_BUDGET,
  PLAIN_CLAUSE_BUDGET,
  degradedPlainQuery,
  fuzzyExpansionLimit,
  instantSearchStrictQuery,
  isTooManyNestedClauses,
  plainQueryClauseEstimate,
  plainQueryLimit,
  retryWithoutNestedClauses,
  searchkitConfig,
  textSearchAttributes,
  withOmittedTerms,
} from "../server/searchkit-config";
import { identifierPiles } from "./search-stress-cases";

const here = dirname(fileURLToPath(import.meta.url));
const mappingPath = join(here, "../../deploy/opensearch/index_mappings.json");
const opensearchUrl = (process.env.OPENSEARCH_URL ?? "http://127.0.0.1:9200").replace(
  /\/$/,
  "",
);
const index = "feedback-search-ranking-test";

function fuzzinessValues(query: unknown): string[] {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === "fuzziness") found.push(String(child));
      else walk(child);
    }
  };
  walk(query);
  return found;
}

function constantBoosts(query: unknown): number[] {
  const found: number[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const constant = record.constant_score;
    if (constant && typeof constant === "object") {
      const boost = (constant as { boost?: unknown }).boost;
      if (typeof boost === "number") found.push(boost);
    }
    for (const child of Object.values(record)) walk(child);
  };
  walk(query);
  return found;
}

function queryMentions(value: unknown, text: string): boolean {
  if (Array.isArray(value)) return value.some((item) => queryMentions(item, text));
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const multi = record.multi_match;
  if (multi && typeof multi === "object" && (multi as { query?: unknown }).query === text) {
    return true;
  }
  return Object.values(record).some((child) => queryMentions(child, text));
}

/** Constant boosts whose filter is a match for this query string. */
function constantBoostsForMatch(query: unknown, text: string): number[] {
  const found: number[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const constant = record.constant_score;
    if (constant && typeof constant === "object") {
      const body = constant as { boost?: unknown; filter?: unknown };
      if (typeof body.boost === "number" && queryMentions(body.filter, text)) {
        found.push(body.boost);
      }
    }
    for (const child of Object.values(record)) walk(child);
  };
  walk(query);
  return found;
}

function proximityGroups(query: unknown): Array<{
  field: string;
  ordered: unknown;
  maxGaps: unknown;
  queries: string[];
}> {
  const found: Array<{ field: string; ordered: unknown; maxGaps: unknown; queries: string[] }> = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const intervals = record.intervals;
    if (intervals && typeof intervals === "object" && !Array.isArray(intervals)) {
      for (const [field, spec] of Object.entries(intervals as Record<string, unknown>)) {
        if (!spec || typeof spec !== "object") continue;
        const allOf = (spec as { all_of?: unknown }).all_of;
        if (!allOf || typeof allOf !== "object") continue;
        const body = allOf as {
          ordered?: unknown;
          max_gaps?: unknown;
          intervals?: Array<{ match?: { query?: unknown } }>;
        };
        found.push({
          field,
          ordered: body.ordered,
          maxGaps: body.max_gaps,
          queries: (body.intervals ?? []).map((item) => String(item.match?.query ?? "")),
        });
      }
    }
    for (const child of Object.values(record)) walk(child);
  };
  walk(query);
  return found;
}

function partKey(group: { queries: string[] }): string {
  return group.queries.map((part) => part.toLowerCase()).join(" ");
}

function fuzzyMatches(query: unknown): Array<{ text: string; expansions: number }> {
  const found: Array<{ text: string; expansions: number }> = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const multi = (value as { multi_match?: unknown }).multi_match;
    if (multi && typeof multi === "object") {
      const body = multi as { query?: unknown; fuzziness?: unknown; max_expansions?: unknown };
      if (
        body.fuzziness === "AUTO:5,100" &&
        typeof body.query === "string" &&
        typeof body.max_expansions === "number"
      ) {
        found.push({ text: body.query, expansions: body.max_expansions });
      }
    }
    for (const child of Object.values(value as Record<string, unknown>)) walk(child);
  };
  walk(query);
  return found;
}

const groupIdsQuery = instantSearchStrictQuery("groupIds", textSearchAttributes);
const groupIdsProximity = proximityGroups(groupIdsQuery);
assert.ok(groupIdsProximity.length > 0, "groupIds should require its split parts to be adjacent");
for (const group of groupIdsProximity) {
  assert.equal(group.ordered, false);
  assert.equal(group.maxGaps, 0);
  assert.deepEqual(
    group.queries.map((part) => part.toLowerCase()),
    ["group", "ids"],
  );
}
assert.equal(
  proximityGroups(instantSearchStrictQuery("group ids", textSearchAttributes).bool?.must).length,
  0,
);
assert.deepEqual(
  instantSearchStrictQuery("widget alpha", textSearchAttributes),
  instantSearchStrictQuery("alpha widget", textSearchAttributes),
);
assert.deepEqual(
  instantSearchStrictQuery("aBc AbC", textSearchAttributes),
  instantSearchStrictQuery("AbC aBc", textSearchAttributes),
);
const fiveWords = ["avatar", "widget", "zebra", "stable", "polygon"];
const fiveBuilt = instantSearchStrictQuery(fiveWords.join(" "), textSearchAttributes);
const fiveFuzzy = fuzzyMatches(fiveBuilt);
const fiveExpansions = fuzzyExpansionLimit(fiveWords.length);
assert.ok(fiveExpansions >= 1, "a 5-word query keeps a fuzzy band");
assert.equal(new Set(fiveFuzzy.map((item) => item.text)).size, fiveWords.length);
for (const word of fiveWords) {
  assert.ok(fiveFuzzy.some((item) => item.text === word), `${word} keeps typo tolerance`);
}
assert.ok(fiveFuzzy.every((item) => item.expansions === fiveExpansions));
// Partial matching adds two report fields per word and one score preference.
assert.ok(plainQueryLimit(fiveWords.join(" ")).clauses <= FUZZY_CLAUSE_BUDGET + fiveWords.length * 2 + 1);
assert.equal(plainQueryLimit(fiveWords.join(" ")).omittedTerms.length, 0);
const extraFields = [...textSearchAttributes, "notes"];
assert.ok(
  fuzzyExpansionLimit(fiveWords.length, extraFields) < fiveExpansions,
  "another searched field shrinks max_expansions",
);
const extraFuzzy = fuzzyMatches(instantSearchStrictQuery(fiveWords.join(" "), extraFields));
assert.ok(extraFuzzy.every((item) => item.expansions === fuzzyExpansionLimit(fiveWords.length, extraFields)));
const tenWords = [...fiveWords, "desktop", "microphone", "performance", "tracking", "companion"];
const tenBuilt = instantSearchStrictQuery(tenWords.join(" "), textSearchAttributes);
const tenFuzzy = fuzzyMatches(tenBuilt);
const tenExpansions = fuzzyExpansionLimit(tenWords.length);
assert.ok(tenExpansions >= 1, "a 10-word query keeps a fuzzy band");
for (const word of tenWords) {
  assert.ok(tenFuzzy.some((item) => item.text === word), `${word} keeps typo tolerance`);
}
assert.ok(tenFuzzy.every((item) => item.expansions === tenExpansions));
assert.ok(plainQueryLimit(tenWords.join(" ")).clauses <= FUZZY_CLAUSE_BUDGET);
assert.equal(plainQueryLimit(tenWords.join(" ")).omittedTerms.length, 0);
const fortyTerms = Array.from({ length: 40 }, (_, index) => `zz${index}`);
assert.deepEqual(plainQueryLimit(fortyTerms.join(" ")).omittedTerms, []);
const fortyQuery = JSON.stringify(instantSearchStrictQuery(fortyTerms.join(" "), textSearchAttributes));
for (const term of fortyTerms) {
  assert.equal(fortyQuery.includes(`"${term}"`), true, term);
}
const hundredTerms = Array.from({ length: 100 }, (_, index) => `zz${index}`);
const hundredLimit = plainQueryLimit(hundredTerms.join(" "));
assert.equal(hundredLimit.omittedTerms.length, 20);
assert.equal(hundredLimit.omittedTerms[0], "zz9");
for (const term of ["zz0", "zz9", "zz90", "zz99"]) {
  assert.equal(hundredLimit.omittedTerms.includes(term), true, term);
}
for (const term of ["zz10", "zz50", "zz89"]) {
  assert.equal(hundredLimit.omittedTerms.includes(term), false, term);
}
assert.ok(hundredLimit.clauses <= PLAIN_CLAUSE_BUDGET);
assert.ok(plainQueryClauseEstimate("bOfD") >= 44);
assert.ok(plainQueryClauseEstimate("bCdE") >= 28);
assert.ok(plainQueryClauseEstimate("b1c2") >= 36);
for (const pile of identifierPiles()) {
  const limit = plainQueryLimit(pile.tokens.join(" "));
  assert.ok(limit.clauses <= PLAIN_CLAUSE_BUDGET, `${pile.label} ${limit.clauses}`);
  assert.equal(limit.omittedTerms.length, 0, pile.label);
}
const degradedGroup = degradedPlainQuery("groupIds", textSearchAttributes);
assert.equal(fuzzinessValues(degradedGroup).includes("AUTO:5,100"), false);
assert.equal(proximityGroups(degradedGroup).length * 2, groupIdsProximity.length);
assert.equal(isTooManyNestedClauses({ error: { root_cause: [{ type: "too_many_nested_clauses" }] } }), true);
assert.equal(isTooManyNestedClauses(new Error("too_many_nested_clauses")), true);
assert.equal(isTooManyNestedClauses("search failed"), false);
let nestedRetries = 0;
assert.equal(
  await retryWithoutNestedClauses(false, async (degraded) => {
    nestedRetries += 1;
    if (!degraded) {
      throw new Error("too_many_nested_clauses");
    }
    return "kept";
  }),
  "kept",
);
assert.equal(nestedRetries, 2);
await assert.rejects(
  retryWithoutNestedClauses(true, async () => {
    throw new Error("too_many_nested_clauses");
  }),
);
await assert.rejects(
  retryWithoutNestedClauses(false, async () => {
    throw new Error("search failed");
  }),
);
const stamped = withOmittedTerms({ results: [{ hits: [] }] }, [hundredTerms.join(" ")], false) as {
  results: Array<{ omittedTerms: string[] }>;
};
assert.deepEqual(stamped.results[0]?.omittedTerms, hundredLimit.omittedTerms);
const luceneStamped = withOmittedTerms({ results: [{ hits: [] }] }, ["score:[10 TO *]"], true) as {
  results: Array<{ omittedTerms: string[] }>;
};
assert.deepEqual(luceneStamped.results[0]?.omittedTerms, []);
assert.equal(
  proximityGroups(instantSearchStrictQuery("ids group", textSearchAttributes).bool?.must).length,
  0,
);
const sdkProximity = proximityGroups(instantSearchStrictQuery("SDK3", textSearchAttributes));
assert.ok(sdkProximity.length > 0, "SDK3 should require its split parts to be adjacent");
for (const group of sdkProximity) {
  assert.equal(group.ordered, false);
  assert.equal(group.maxGaps, 0);
  assert.deepEqual(
    group.queries.map((part) => part.toLowerCase()),
    ["sdk", "3"],
  );
}
const fuzziness = fuzzinessValues(groupIdsQuery);
assert.deepEqual(
  fuzziness.filter((value) => value !== "0"),
  ["AUTO:5,100"],
  `fuzzy clause should be edit-distance 1 for normal identifier lengths, got ${fuzziness.join(",")}`,
);
assert.equal(fuzziness.includes("AUTO"), false);
assert.equal(
  groupIdsProximity.some((group) => group.field.endsWith(".phrase")),
  false,
  "groupIds has no internal stop word",
);
const endOfLineQuery = instantSearchStrictQuery("endOfLine", textSearchAttributes);
const endOfLineProximity = proximityGroups(endOfLineQuery);
assert.ok(endOfLineProximity.some((group) => partKey(group) === "end line"));
assert.ok(
  endOfLineProximity.some(
    (group) => group.field.endsWith(".phrase") && partKey(group) === "end of line",
  ),
  "endOfLine keeps the stop word on .phrase",
);
for (const group of endOfLineProximity) {
  assert.equal(group.ordered, false);
  assert.equal(group.maxGaps, 0);
}
const camelSynonym = instantSearchStrictQuery("fullBodyTracking", textSearchAttributes);
assert.equal(JSON.stringify(camelSynonym).includes('"fbt"'), true);
assert.ok(
  proximityGroups(camelSynonym).some((group) => partKey(group) === "full body tracking"),
);
const camelFbtBoosts = constantBoostsForMatch(camelSynonym, "fbt");
assert.ok(camelFbtBoosts.length > 0, "fullBodyTracking should score the fbt synonym");
assert.deepEqual(
  camelFbtBoosts,
  camelFbtBoosts.map(() => 50),
  `identifier synonym fbt should use the adjacent band, got ${camelFbtBoosts.join(",")}`,
);
const reverseCamelSynonym = instantSearchStrictQuery("trackingBodyFull", textSearchAttributes);
const reverseFbtBoosts = constantBoostsForMatch(reverseCamelSynonym, "fbt");
assert.ok(reverseFbtBoosts.length > 0, "trackingBodyFull should score the fbt synonym");
assert.deepEqual(
  reverseFbtBoosts,
  reverseFbtBoosts.map(() => 50),
  `identifier synonym fbt should use the adjacent band, got ${reverseFbtBoosts.join(",")}`,
);
assert.ok(
  constantBoostsForMatch(instantSearchStrictQuery("fbt", textSearchAttributes), "fbt").includes(
    1000,
  ),
  "a typed fbt term keeps the exact band",
);
assert.ok(
  constantBoostsForMatch(
    instantSearchStrictQuery("full body tracking", textSearchAttributes),
    "fbt",
  ).includes(1000),
  "a typed full body tracking synonym keeps the exact band on fbt",
);
const boosts = constantBoosts(groupIdsQuery);
const bands = [...new Set(boosts)].sort((left, right) => left - right);
assert.ok(
  bands.length >= 3,
  `expected exact, adjacent, and fuzzy score bands, got ${bands.join(",")}`,
);
assert.ok(bands[0]! <= 10, `fuzzy band should stay at or below 10, got ${bands.join(",")}`);
assert.ok(bands[bands.length - 1]! >= 100);
assert.ok(bands[bands.length - 1]! > bands[0]! * 10);
assert.ok(
  bands.some((band) => band > bands[0]! && band < bands[bands.length - 1]!),
  `adjacent band should sit between fuzzy and exact, got ${bands.join(",")}`,
);

assert.ok(
  constantBoostsForMatch(
    instantSearchStrictQuery("full body tracking", textSearchAttributes),
    "tracking",
  ).includes(1000),
  "a recognized multiword synonym favors the literal phrase terms",
);

const quoted = instantSearchStrictQuery('"full body"', textSearchAttributes);
const quotedBool = quoted as { bool?: { must?: unknown } };
assert.ok(Array.isArray(quotedBool.bool?.must), "quoted text is a required phrase");

type Fixture = {
  post_id: string;
  title: string;
  details: string;
  status?: string;
  score?: number;
  commentCount?: number;
  created: string;
  board?: { name: string; urlName: string };
  author?: { name: string };
  comments?: Array<{ value: string; pinned?: boolean }>;
  voteSettings?: { highEngagement?: boolean };
};

const docs: Fixture[] = [
  {
    post_id: "keyword-no-audio-comment",
    title: "Playback controls",
    details: "Feedback on the listener settings.",
    created: "2020-01-01T00:00:00.000Z",
    comments: [{ value: "There is no audio when I join this world." }],
  },
  { post_id: "keyword-audio-working", title: "Audio plays normally", details: "Music plays in the world.",
    created: "2020-01-01T00:00:00.000Z" },
  { post_id: "keyword-calibration-exact", title: "Calibration wizard stalls on a profile", details: "The window stops responding.",
    created: "2020-01-01T00:00:00.000Z" },
  { post_id: "keyword-calibration-related", title: "Calibration wizard loading loop", details: "It happens with any saved profile.",
    created: "2020-01-02T00:00:00.000Z", comments: [{ value: "A saved motion preset was imported." }] },
  { post_id: "keyword-calibration-comment", title: "Input setup", details: "Tracking setup issue.",
    created: "2020-01-03T00:00:00.000Z", comments: [{ value: "The calibration wizard profile stalls for me, too." }] },
  { post_id: "keyword-calibration-generic", title: "Calibration profile options", details: "Save input settings.",
    created: "2020-01-04T00:00:00.000Z" },
  { post_id: "keyword-japanese-exact", title: "遊泳中の姿勢補正でカクつきが発生する", details: "",
    created: "2020-01-01T00:00:00.000Z", board: { name: "Bug Reports", urlName: "bug-reports" } },
  { post_id: "keyword-japanese-related", title: "遊泳中に姿勢補正がずれる", details: "",
    created: "2020-01-02T00:00:00.000Z", board: { name: "Android", urlName: "android" } },
  { post_id: "keyword-japanese-other-platform", title: "遊泳時に姿勢補正がずれる", details: "",
    created: "2020-01-03T00:00:00.000Z", board: { name: "iOS", urlName: "ios-mobile-beta" } },
  { post_id: "keyword-japanese-split", title: "遊泳", details: "姿勢補正の設定",
    created: "2020-01-04T00:00:00.000Z" },
  { post_id: "keyword-japanese-distant", title: "別々の設定", details: `遊泳。${"追加説明。".repeat(12)}姿勢補正。`,
    created: "2020-01-05T00:00:00.000Z" },
  { post_id: "keyword-japanese-fragments", title: "遊泳の姿勢を設定すると補正イベントが表示されました", details: "",
    created: "2020-01-06T00:00:00.000Z" },
  {
    post_id: "collider-name-title",
    title: "VRCPhysBoneCollider gizmo stays visible",
    details: "The disabled component still renders its gizmo.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "collider-name-details",
    title: "New collider visualization",
    details: "Disabled Phys Bone Colliders should hide their gizmos.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "collider-name-focused",
    title: "PhysBone Colliders on animated avatar branches stop moving when the root teleports",
    details: "The collider remains stuck when its animated PhysBone chain moves to a new position.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "collider-name-sdk-mention",
    title: "New overlay for VRCPhysBoneCollider",
    details: "Add an option to hide the icon in the inspector.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "collider-name-comment",
    title: "Reproduction in the inspector",
    details: "The scene behaves differently after editing the attachment.",
    comments: [{ value: "Confirmed with a PhysBone Collider on the attachment." }],
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "collider-name-split",
    title: "Exporting a PhysBone",
    details: "Collider assignment is unrelated to the armature weights.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "collider-name-legacy",
    title: "Dynamic Bone to PhysBone conversion",
    details: "Dynamic Bone Colliders must be removed after conversion.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "generic-armature-bones",
    title: "Reassign bone weights",
    details: "A skinned mesh with weighted armature bones and a capsule collider.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "receiver-name-title",
    title: "ContactReceiver lost events",
    details: "The local parameter fails when the root scales.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "receiver-name-details",
    title: "Missing parameter output",
    details: "VRC Contact-Receivers stop firing when the root scales.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "receiver-name-comment",
    title: "Missing interaction signal",
    details: "Test event registration on a separate attachment.",
    comments: [{ value: "Confirmed with VRCContactReceiver in a second scene." }],
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "receiver-name-sender",
    title: "Contact Sender height",
    details: "A generic receiver was mentioned for an unrelated device.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "receiver-name-split",
    title: "Two unrelated notes",
    details: "Check each of these separately.",
    comments: [{ value: "Contact" }, { value: "Receiver" }],
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "receiver-name-author",
    title: "An unrelated rigging note",
    details: "The clip needs another anchor.",
    author: { name: "VRCContactReceiver" },
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "inventory-crash",
    title: "Inventory crash",
    details: "Opening the item list exits the game.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "inventory-crashes",
    title: "The inventory crashes on open",
    details: "Opening the item list exits the game.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "inventory-crashing",
    title: "Inventory keeps crashing",
    details: "Opening the item list exits the game.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "inventory-crashed",
    title: "Opening the inventory crashed the game",
    details: "Opening the item list exits the game.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "separate-inventory-and-crash",
    title: "Community update",
    details: "The inventory gained a new sorting option. A crash at startup was also addressed in a separate fix for an unrelated loading issue.",
    created: "2019-01-01T00:00:00.000Z",
  },
  {
    post_id: "exact-groupids",
    title: "Add groupIds to the API",
    details: "The groupIds field is required on the request",
    status: "open",
    score: 12,
    commentCount: 2,
    created: "2019-01-01T00:00:00.000Z",
    board: { name: "Bug Reports", urlName: "bug-reports" },
    author: { name: "Ada" },
  },
  {
    post_id: "camel-role",
    title: "Expose roleIds",
    details: "Need roleIds and {groupId} in the payload",
    status: "open",
    created: "2019-02-01T00:00:00.000Z",
    board: { name: "Bug Reports", urlName: "bug-reports" },
  },
  {
    post_id: "group-words",
    title: "Group lobbies",
    details: "Filter by group rank and group name in Group lobbies",
    status: "open",
    score: 3,
    commentCount: 1,
    created: "2024-12-01T00:00:00.000Z",
    board: { name: "Bug Reports", urlName: "bug-reports" },
  },
  {
    post_id: "group-id-words",
    title: "Show the group id",
    details: "Display group id on the profile",
    status: "open",
    score: 8,
    commentCount: 4,
    created: "2024-11-01T00:00:00.000Z",
    board: { name: "Bug Reports", urlName: "bug-reports" },
  },
  {
    post_id: "group-sentence",
    title: "The group is ready",
    details: "An id is shown later",
    status: "open",
    created: "2021-02-01T00:00:00.000Z",
  },
  {
    post_id: "group-has-id",
    title: "The group has an id",
    details: "A group has an id field in the form",
    status: "open",
    created: "2021-04-01T00:00:00.000Z",
  },
  {
    post_id: "ids-group",
    title: "Label placement",
    details:
      "The panel says ids group in that order and then repeats a lot of unrelated words about layout padding and windows so this is not a short field",
    status: "open",
    created: "2016-06-01T00:00:00.000Z",
  },
  {
    post_id: "closed-groupids",
    title: "Retired request",
    details:
      "The old payload included groupIds but this request is finished and kept only for history",
    status: "closed",
    created: "2017-01-01T00:00:00.000Z",
  },
  {
    post_id: "grop-ids",
    title: "gropIds typo",
    details: "The notes say gropIds instead of the real field",
    status: "open",
    created: "2021-01-01T00:00:00.000Z",
  },
  {
    post_id: "url-doc",
    title: "Docs link",
    details: "See http://example.com/docs/groupIds for the field",
    status: "open",
    created: "2020-05-01T00:00:00.000Z",
    board: { name: "Bug Reports", urlName: "bug-reports" },
  },
  {
    post_id: "csharp",
    title: "C# scripting",
    details: "Write the mod in C#",
    status: "open",
    created: "2020-01-02T00:00:00.000Z",
  },
  {
    post_id: "cplusplus",
    title: "C++ bindings",
    details: "Expose the native API to C++",
    status: "open",
    created: "2020-01-03T00:00:00.000Z",
  },
  {
    post_id: "letter-c",
    title: "Logged in with C",
    details: "Option C was selected",
    status: "open",
    created: "2024-06-01T00:00:00.000Z",
  },
  {
    post_id: "vrcplus",
    title: "VRC+ perks",
    details: "VRC+ should include this feature",
    status: "open",
    created: "2020-03-01T00:00:00.000Z",
  },
  {
    post_id: "full-body",
    title: "Add full body tracking",
    details: "full body tracking for avatars",
    status: "open",
    created: "2020-04-01T00:00:00.000Z",
  },
  {
    post_id: "reversed-body",
    title: "Tracking body is full",
    details: "the body comes before full here",
    status: "open",
    created: "2024-04-01T00:00:00.000Z",
  },
  {
    post_id: "fbt-only",
    title: "FBT calibration",
    details: "Calibrate fbt before play",
    status: "open",
    created: "2018-04-01T00:00:00.000Z",
  },
  {
    post_id: "full-body-camel",
    title: "fullBodyTracking option",
    details: "Expose fullBodyTracking in the menu",
    status: "open",
    created: "2019-04-01T00:00:00.000Z",
  },
  {
    post_id: "end-of-line-camel",
    title: "endOfLine handling",
    details: "Honor endOfLine in the file",
    status: "open",
    created: "2019-02-01T00:00:00.000Z",
  },
  {
    post_id: "end-of-line",
    title: "Wrap end of line",
    details: "Break at the end of line in the editor",
    status: "open",
    created: "2020-02-01T00:00:00.000Z",
  },
  {
    post_id: "end-line",
    title: "Marker",
    details: "The label says end line with nothing between",
    status: "open",
    created: "2016-02-01T00:00:00.000Z",
  },
  {
    post_id: "end-foo-line",
    title: "Spacing",
    details: "The label says end foo line with a word between",
    status: "open",
    created: "2020-02-02T00:00:00.000Z",
  },
  {
    post_id: "end-sentence",
    title: "The end is ready",
    details: "A line is shown later",
    status: "open",
    created: "2021-02-02T00:00:00.000Z",
  },
  {
    post_id: "performance",
    title: "Avatar performance",
    details: "Improve avatar performance in crowds",
    status: "open",
    created: "2019-06-01T00:00:00.000Z",
  },
  {
    post_id: "performence",
    title: "Avatar performence",
    details: "The performence is bad",
    status: "open",
    created: "2022-01-01T00:00:00.000Z",
  },
  {
    post_id: "avatar-only",
    title: "New avatar",
    details: "Upload an avatar",
    status: "open",
    created: "2023-01-01T00:00:00.000Z",
  },
  {
    post_id: "avatr-typo",
    title: "Avatr typo",
    details: "avatr is misspelled here",
    status: "open",
    created: "2018-01-01T00:00:00.000Z",
  },
  {
    post_id: "udonsharp",
    title: "UdonSharp compiler",
    details: "UdonSharp error on build",
    status: "open",
    created: "2019-07-01T00:00:00.000Z",
  },
  {
    post_id: "udon-word",
    title: "Udon graph",
    details: "Use udon nodes",
    status: "open",
    created: "2024-08-01T00:00:00.000Z",
  },
  {
    post_id: "player",
    title: "playerId mismatch",
    details: "playerId and playerID should match",
    status: "open",
    created: "2020-08-01T00:00:00.000Z",
  },
  {
    post_id: "sdk3",
    title: "SDK3 upload fails",
    details: "SDK3 rejects the package",
    status: "open",
    created: "2020-09-01T00:00:00.000Z",
  },
  {
    post_id: "sdk-word",
    title: "The sdk manual",
    details: "Read the sdk documentation",
    status: "open",
    created: "2020-09-02T00:00:00.000Z",
  },
  {
    post_id: "sdk-prose",
    title: "Upload with sdk 3",
    details: "The sdk 3 package fails",
    status: "open",
    created: "2020-09-03T00:00:00.000Z",
  },
  {
    post_id: "menu-bare",
    title: "Menu overlap",
    details: "Menu overlaps nameplate",
    status: "open",
    created: "2025-01-01T00:00:00.000Z",
  },
  {
    post_id: "menu-bug",
    title: "Fix the menu",
    details: "the menu covers the nameplate",
    status: "open",
    created: "2025-01-02T00:00:00.000Z",
  },
  {
    post_id: "menu-only",
    title: "Open the menu",
    details: "the menu is missing a label",
    status: "open",
    created: "2025-01-03T00:00:00.000Z",
  },
  {
    post_id: "menu-load",
    title: "Menu does not load",
    details: "The button does nothing",
    status: "open",
    created: "2025-01-04T00:00:00.000Z",
  },
  {
    post_id: "working-only",
    title: "It is working",
    details: "The feature is working again",
    status: "open",
    created: "2024-07-01T00:00:00.000Z",
  },
  {
    post_id: "optimization",
    title: "Avatar optimization",
    details: "Run an optimization pass",
    status: "open",
    created: "2019-09-01T00:00:00.000Z",
  },
  {
    post_id: "optmization",
    title: "Avatar optmization",
    details: "optmization typo in the title",
    status: "open",
    created: "2021-09-01T00:00:00.000Z",
  },
  {
    post_id: "merch",
    title: "Store merch",
    details: "Buy a shirt",
    status: "closed",
    created: "2024-01-01T00:00:00.000Z",
    board: { name: "Feature Requests", urlName: "feature-requests" },
  },
  {
    post_id: "nearby-report-words",
    title: "Mirror calibration changes after switching the camera",
    details: "I can reproduce this in a clean project.",
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "question-incoming-voice",
    title: "Can't hear anyone even though the volume is up",
    details: "Other players can hear me. My microphone shows as working.",
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "question-outgoing-voice",
    title: "No one can hear me even though my microphone is working",
    details: "I can still hear all the other players and the volume is up.",
    created: "2024-01-02T00:00:00.000Z",
  },
  {
    post_id: "question-before-login",
    title: "App crashes before logging in",
    details: "The app closes on the initial screen.",
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "statement-login-freezes",
    title: "Game freezes when logging in",
    details: "Opening the login screen freezes the app.",
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "statement-login-froze",
    title: "Game froze at login",
    details: "The app would not respond on the login screen.",
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "head-chop-component",
    title: "HeadChop does nothing on a non-humanoid avatar",
    details: "The head chop component is ignored by the avatar.",
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "contact-sender-component",
    title: "Contact Sender parameter is ignored",
    details: "A VRCContactSender sends the wrong tag.",
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "sender-secondary",
    title: "Contact Receiver fails to trigger",
    details: "A Contact Sender already overlaps the receiver.",
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "question-after-login",
    title: "App crashes after logging in",
    details: "The crash starts once the home world loads.",
    created: "2024-01-02T00:00:00.000Z",
  },
  {
    post_id: "question-when-login",
    title: "App crashes when logging in",
    details: "The crash closes the client every time.",
    created: "2024-01-03T00:00:00.000Z",
  },
  {
    post_id: "question-when-but-before-login",
    title: "App crashes when logging in",
    details: "The crash occurs after loading before login.",
    created: "2024-01-04T00:00:00.000Z",
  },
  {
    post_id: "question-logged-in-once",
    title: "App crashes signing in",
    details: "Once I sign in, the client crashes.",
    created: "2024-01-05T00:00:00.000Z",
  },
  {
    post_id: "question-logged-in-as-soon-as",
    title: "Client crashes",
    details: "As soon as I log in, the client crashes.",
    created: "2024-01-06T00:00:00.000Z",
  },
  {
    post_id: "question-before-login-recovery",
    title: "App crashes before logging in",
    details: "Once I log in, everything works, so the crash occurs before login.",
    created: "2024-01-07T00:00:00.000Z",
  },
  {
    post_id: "question-login-frequency",
    title: "App crashes once a day while logging in",
    details: "The crash may happen once a day during login.",
    created: "2024-01-08T00:00:00.000Z",
  },
  {
    post_id: "question-android-microphone",
    title: "Switching audio device breaks microphone",
    details: "When switching your audio device mid-game, the app microphone stops working.",
    board: { name: "Android", urlName: "android" },
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "question-android-world",
    title: "Game freezes",
    details: "When joining a world, the game freezes.",
    board: { name: "Android", urlName: "android" },
    created: "2024-01-01T00:00:00.000Z",
  },
  {
    post_id: "question-other-platform-microphone",
    title: "Switching audio device breaks microphone",
    details: "When switching your audio device mid-game, the app microphone stops working.",
    board: { name: "iOS", urlName: "ios-mobile-beta" },
    created: "2024-01-02T00:00:00.000Z",
  },
  {
    post_id: "question-android-mentioned",
    title: "Android microphone breaks after switching audio devices",
    details: "After switching audio devices, the microphone stops working.",
    board: { name: "Bug Reports", urlName: "bug-reports" },
    created: "2024-01-03T00:00:00.000Z",
  },
  {
    post_id: "question-before-audio-change",
    title: "Microphone breaks when switching audio devices",
    details: "The microphone stops working before changing the audio input.",
    board: { name: "Android", urlName: "android" },
    created: "2024-01-04T00:00:00.000Z",
  },
  {
    post_id: "question-controller-input-change",
    title: "Microphone stops working when switching controller inputs",
    details: "The audio device stays connected.",
    board: { name: "Android", urlName: "android" },
    created: "2024-01-05T00:00:00.000Z",
  },
  {
    post_id: "question-disconnected-audio-words",
    title: "Android microphone stops working",
    details: "I use an audio device. Changing the graphics settings will not help.",
    board: { name: "Android", urlName: "android" },
    created: "2024-01-06T00:00:00.000Z",
  },
  {
    post_id: "question-audio-output-device-change",
    title: "Microphone breaks when switching audio output",
    details: "When switching the audio output device, the microphone stops working.",
    board: { name: "Android", urlName: "android" },
    created: "2024-01-07T00:00:00.000Z",
  },
  {
    post_id: "question-different-audio-device",
    title: "Android microphone breaks",
    details: "When I switch to a different audio device, the microphone stops working.",
    board: { name: "Android", urlName: "android" },
    created: "2024-01-08T00:00:00.000Z",
  },
  ...([
    ["pair-exact-after", "after switching from headphones to speakers", "closed"],
    ["pair-exact-before", "before switching from headphones to speakers", "closed"],
    ["pair-reverse", "after switching audio devices from speakers to headphones", "open"],
    ["pair-general-after", "when switching audio devices", "open"],
    ["pair-general-before", "before changing the audio output device", "open"],
    ["pair-input-only", "when switching audio devices", "open"],
  ] as const).map(([post_id, event, status]) => ({
    post_id,
    title: `Audio output crackles ${event}`,
    details: post_id === "pair-input-only" ? "Changing the audio input causes the crackling." : "",
    board: { name: "Android", urlName: "android" },
    status,
    created: "2024-01-01T00:00:00.000Z",
  })),
  {
    post_id: "distant-report-words",
    title: "Mirror changes after switching the camera calibration",
    details: "I can reproduce this in a clean project.",
    created: "2024-01-02T00:00:00.000Z",
  },
  {
    post_id: "cross-field-report-words",
    title: "Mirror jitters on launch",
    details: "Calibration makes the displayed image stable again.",
    created: "2024-01-03T00:00:00.000Z",
  },
  {
    post_id: "status-open",
    title: "Open avatar idea",
    details: "An avatar idea still open",
    status: "open",
    created: "2020-02-01T00:00:00.000Z",
    voteSettings: { highEngagement: true },
    comments: [{ value: "groupIds mentioned in a comment", pinned: true }],
  },
  {
    post_id: "status-closed",
    title: "Closed avatar idea",
    details: "An avatar idea that was closed",
    status: "closed",
    created: "2020-02-02T00:00:00.000Z",
    comments: [{ value: "not pinned", pinned: false }],
  },
];

function withCombined(doc: Fixture): Fixture & { combined_text: string } {
  const comments = (doc.comments ?? []).map((comment) => comment.value).join("\n");
  const combined = [doc.title, doc.details, doc.author?.name ?? "", comments]
    .filter((part) => part.length > 0)
    .join("\n");
  return { ...doc, combined_text: combined };
}

async function os(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${opensearchUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 800)}`);
  }
  return text ? (JSON.parse(text) as unknown) : {};
}

function hitIds(payload: unknown): string[] {
  return hitRanks(payload).map((rank) => rank.slice(0, rank.lastIndexOf("@")));
}

function hitRanks(payload: unknown): string[] {
  const hits = (
    payload as {
      hits?: { hits?: Array<{ _score?: number; _source?: { post_id?: string } }> };
    }
  ).hits?.hits;
  return (hits ?? []).map((hit) => `${hit._source?.post_id ?? ""}@${hit._score ?? 0}`);
}

async function search(query: unknown): Promise<string[]> {
  return hitIds(await searchPayload(query));
}

async function searchPayload(query: unknown): Promise<unknown> {
  return os("POST", `/${index}/_search`, {
    size: 50,
    track_total_hits: true,
    _source: ["post_id"],
    query,
    sort: [{ _score: "desc" }, { created: "desc" }],
  });
}

function hasPhraseType(query: unknown): boolean {
  if (Array.isArray(query)) return query.some((item) => hasPhraseType(item));
  if (!query || typeof query !== "object") return false;
  for (const [key, child] of Object.entries(query as Record<string, unknown>)) {
    if (key === "type" && child === "phrase") return true;
    if (hasPhraseType(child)) return true;
  }
  return false;
}

async function assertSameRanks(label: string, queries: unknown[]): Promise<void> {
  const ranks: string[][] = [];
  for (const query of queries) {
    ranks.push(hitRanks(await searchPayload(query)));
  }
  const first = ranks[0] ?? [];
  assert.ok(first.length > 0, `${label}: expected hits`);
  for (let index = 1; index < ranks.length; index += 1) {
    assert.deepEqual(
      ranks[index],
      first,
      `${label}:\n${first.join(" ")}\n${(ranks[index] ?? []).join(" ")}`,
    );
  }
}

function assertFirst(ids: string[], id: string, label: string): void {
  assert.equal(ids[0], id, `${label}: first was ${ids[0] || "(none)"} [${ids.join(", ")}]`);
}

function assertHas(ids: string[], id: string, label: string): void {
  assert.equal(ids.includes(id), true, `${label}: missing ${id} [${ids.join(", ")}]`);
}

function assertLacks(ids: string[], id: string, label: string): void {
  assert.equal(ids.includes(id), false, `${label}: included ${id} [${ids.join(", ")}]`);
}

function assertBefore(ids: string[], earlier: string, later: string, label: string): void {
  const left = ids.indexOf(earlier);
  const right = ids.indexOf(later);
  assert.ok(
    left !== -1 && right !== -1 && left < right,
    `${label}: expected ${earlier} before ${later} [${ids.join(", ")}]`,
  );
}

async function tokens(analyzer: string, text: string): Promise<string[]> {
  const payload = (await os("POST", `/${index}/_analyze`, { analyzer, text })) as {
    tokens?: Array<{ token: string }>;
  };
  return (payload.tokens ?? []).map((token) => token.token);
}

async function main(): Promise<void> {
  await fetch(`${opensearchUrl}/${index}`, { method: "DELETE" });
  const mapping = JSON.parse(readFileSync(mappingPath, "utf8")) as unknown;
  await os("PUT", `/${index}`, mapping);

  const indexedGroupIds = await tokens("text_index", "groupIds");
  assert.ok(indexedGroupIds.includes("groupid"), indexedGroupIds.join(","));
  assert.ok(indexedGroupIds.includes("group"), indexedGroupIds.join(","));
  assert.ok(indexedGroupIds.includes("id"), indexedGroupIds.join(","));
  assert.deepEqual(await tokens("text_search", "groupIds"), ["group", "id"]);
  const sdkQueryTokens = await tokens("text_search", "SDK3");
  assert.equal(sdkQueryTokens.includes("sdk"), true, sdkQueryTokens.join(","));
  assert.equal(sdkQueryTokens.includes("3"), true, sdkQueryTokens.join(","));
  const phraseTokens = await tokens("text_phrase", "full body tracking");
  assert.equal(phraseTokens.includes("fbt"), false, phraseTokens.join(","));
  assert.equal(phraseTokens.includes("full"), true, phraseTokens.join(","));
  const menuPhraseTokens = await tokens("text_phrase", "the menu");
  assert.equal(menuPhraseTokens.includes("the"), true, menuPhraseTokens.join(","));
  assert.equal(menuPhraseTokens.includes("menu"), true, menuPhraseTokens.join(","));
  const groupPhraseTokens = await tokens("text_phrase", "groupIds");
  assert.equal(groupPhraseTokens.includes("group"), true, groupPhraseTokens.join(","));
  assert.equal(groupPhraseTokens.includes("id"), true, groupPhraseTokens.join(","));
  const exactGroupIds = await tokens("text_exact_index", "groupIds");
  assert.ok(exactGroupIds.includes("groupids"), exactGroupIds.join(","));
  assert.ok(exactGroupIds.includes("group"), exactGroupIds.join(","));
  assert.ok(exactGroupIds.includes("ids"), exactGroupIds.join(","));
  assert.deepEqual(await tokens("text_exact_search", "groupIds"), ["groupids"]);
  assert.deepEqual(await tokens("text_search", "C#"), ["csharp"]);
  assert.deepEqual(await tokens("text_exact_search", "C++"), ["cplusplus"]);
  assert.deepEqual(await tokens("text_search", "C++"), await tokens("text_index", "C++"));
  assert.deepEqual(await tokens("text_exact_search", "vrc+"), ["vrcplus"]);
  assert.deepEqual(await tokens("text_exact_search", "avatr"), ["avatr"]);

  const bulk: string[] = [];
  for (const doc of docs) {
    bulk.push(JSON.stringify({ index: { _id: doc.post_id } }));
    bulk.push(JSON.stringify(withCombined(doc)));
  }
  bulk.push("");
  const bulkResponse = await fetch(`${opensearchUrl}/${index}/_bulk?refresh=true`, {
    method: "POST",
    headers: { "content-type": "application/x-ndjson" },
    body: bulk.join("\n"),
  });
  const bulkText = await bulkResponse.text();
  if (!bulkResponse.ok || bulkText.includes('"errors":true')) {
    throw new Error(`bulk index failed ${bulkResponse.status} ${bulkText.slice(0, 800)}`);
  }

  const plain = (q: string) => search(instantSearchStrictQuery(q, textSearchAttributes));
  const lucene = (q: string) => search(buildLuceneQueryBody(q));

  const inventoryReport = "VRChat crashes when I open my inventory";
  assertHas(await plain(inventoryReport), "inventory-crashes", "inventory report keeps the opening condition");
  assertLacks(await plain("Why does VRChat crash when I open my inventory?"), "inventory-crashes", "full question uses its literal search terms");
  assertFirst(await plain("I can't hear anyone even though the volume is up"), "question-incoming-voice", "incoming voice report");
  assertFirst(await plain("I couldn't hear anyone even though the volume is up"), "question-incoming-voice", "past-tense incoming voice report");
  assertFirst(await plain("Nobody can hear me even though my microphone is working"), "question-outgoing-voice", "outgoing voice statement");
  const noAudio = await plain("no audio");
  assertHas(noAudio, "keyword-no-audio-comment", "explicit absence can match a comment");
  assertLacks(noAudio, "keyword-audio-working", "explicit absence excludes a normal audio report");
  assertHas(await plain("audio"), "keyword-audio-working", "the unqualified topic includes normal audio");
  const calibration = await plain("calibration wizard profile stalled");
  assertBefore(calibration, "keyword-calibration-exact", "keyword-calibration-related", "all keyword matches rank first");
  assertBefore(calibration, "keyword-calibration-comment", "keyword-calibration-related", "all terms in comments keep their priority");
  assertLacks(calibration, "keyword-calibration-generic", "partial results need three matching keyword groups");
  assert.deepEqual(await plain('calibration wizard profile stalled "saved motion preset"'), ["keyword-calibration-related"]);
  assert.deepEqual(await plain('calibration wizard profile stalled "motion saved preset"'), []);
  assertLacks(await plain("calibration wizard profile not stalled"), "keyword-calibration-related", "explicit negation keeps all terms required");
  const japaneseKeywords = "遊泳 姿勢補正 カクつき";
  const japaneseMatches = await plain(japaneseKeywords);
  assertBefore(japaneseMatches, "keyword-japanese-exact", "keyword-japanese-related", "all Japanese keywords rank first");
  assertLacks(japaneseMatches, "keyword-japanese-split", "two Japanese phrases must occur in the same report field");
  assertLacks(japaneseMatches, "keyword-japanese-distant", "Japanese description phrases must be nearby");
  assertLacks(japaneseMatches, "keyword-japanese-fragments", "each Japanese phrase must appear in order");
  assert.deepEqual(await plain("Android " + japaneseKeywords), ["keyword-japanese-related"]);
  assertLacks(await plain(japaneseKeywords + "？"), "keyword-japanese-related", "full questions skip the partial phrase query");
  assertLacks(await plain('遊泳 姿勢補正 "カクつき"'), "keyword-japanese-related", "quoted Japanese text remains required");
  assertLacks(await plain("遊泳 姿勢補正 できない"), "keyword-japanese-related", "negation keeps the strict keyword path");
  assertHas(await plain("Every time I open my inventory, VRChat crashes"), "inventory-crashes", "event-first report statement");
  const beforeLoginStatement = await plain("Before I can log in, VRChat crashes");
  assertHas(beforeLoginStatement, "question-before-login", "event-first statement preserves before");
  assertLacks(beforeLoginStatement, "question-after-login", "before statement excludes after");
  const afterLoginStatement = await plain("After I log in, VRChat crashes");
  assertHas(afterLoginStatement, "question-after-login", "event-first statement preserves after");
  assertLacks(afterLoginStatement, "question-before-login", "after statement excludes before");
  for (const word of ["freeze", "freezes", "froze", "frozen"]) {
    const matches = await plain(`login ${word}`);
    assertHas(matches, "statement-login-freezes", `${word} finds freezes`);
    if (word === "froze" || word === "frozen") {
      assertHas(matches, "statement-login-froze", `${word} finds froze`);
    }
  }
  assertLacks(await plain('"login frozen"'), "statement-login-freezes", "quoted queries skip irregular expansion");
  const headChop = await plain("head chop");
  assertHas(headChop, "head-chop-component", "head chop name");
  assertLacks(headChop, "generic-armature-bones", "head chop excludes general rigging");
  for (const variant of ["HeadChop", "VRCHeadChop", "VRC Head Chops", "head-chop"]) {
    assert.deepEqual(await plain(variant), headChop, `${variant} shares the whole name result set`);
  }
  const sender = await plain("contact sender");
  assertBefore(sender, "contact-sender-component", "sender-secondary", "primary sender ranks before nearby secondary mentions");
  assertLacks(sender, "generic-armature-bones", "sender excludes general rigging");
  for (const variant of ["ContactSender", "VRCContactSender", "VRC Contact Senders", "contact-sender"]) {
    assert.deepEqual(await plain(variant), sender, `${variant} shares the whole name result set`);
  }
  const beforeLogin = await plain("crash before login");
  assertHas(beforeLogin, "question-before-login", "compact before-login phrase");
  assertHas(beforeLogin, "question-when-but-before-login", "explicit before resolves when");
  assertHas(beforeLogin, "question-before-login-recovery", "the failure happens before login");
  assertLacks(beforeLogin, "question-after-login", "before excludes after");
  assertLacks(beforeLogin, "question-when-login", "before requires explicit evidence");
  assertLacks(beforeLogin, "question-logged-in-once", "before excludes once");
  assertLacks(beforeLogin, "question-logged-in-as-soon-as", "before excludes as soon as");
  const afterLogin = await plain("crash after login");
  assertFirst(afterLogin, "question-after-login", "explicit after ranks ahead of when");
  assertHas(afterLogin, "question-when-login", "after allows when");
  assertHas(afterLogin, "question-logged-in-once", "once in the report is after evidence");
  assertHas(afterLogin, "question-logged-in-as-soon-as", "as soon as in the report is after evidence");
  assertLacks(afterLogin, "question-before-login", "after excludes before");
  assertLacks(afterLogin, "question-when-but-before-login", "after cannot cross a conflicting before");
  assertLacks(afterLogin, "question-before-login-recovery", "a report about recovery after a before-login crash");
  assertLacks(afterLogin, "question-login-frequency", "once a day describes frequency");
  const asSoonAsLogin = await plain("VRChat crashes as soon as I log in");
  assertHas(asSoonAsLogin, "question-logged-in-as-soon-as", "as soon as in the search is after");
  assertLacks(asSoonAsLogin, "question-before-login-recovery", "as soon as cannot match a crash before login");

  const androidMicrophone = "My Android microphone stops working after switching audio devices";
  const androidResults = await plain(androidMicrophone);
  assertHas(androidResults, "question-android-microphone", "the board supplies Android and the report supplies when");
  const platformAtEnd = "My microphone stops working after changing audio devices on Android";
  const platformAtEndResults = await plain(platformAtEnd);
  assertHas(platformAtEndResults, "question-android-microphone", "Android can scope the report phrase from the end");
  assertLacks(platformAtEndResults, "question-other-platform-microphone", "Android at the end stays mandatory");
  const iosAtEndResults = await plain(platformAtEnd.replace("Android", "iOS"));
  assertHas(iosAtEndResults, "question-other-platform-microphone", "iOS at the end can match the iOS board");
  assertLacks(iosAtEndResults, "question-android-microphone", "iOS at the end excludes the Android board-only report");
  const beforeOnAndroid = await plain(platformAtEnd.replace("after", "before"));
  assertHas(beforeOnAndroid, "question-before-audio-change", "before followed by a platform scope");
  assertLacks(beforeOnAndroid, "question-android-microphone", "platform scope preserves before timing");
  assertLacks(await plain(platformAtEnd.replace("Android", "Android 13")), "question-android-microphone", "version remains a condition");
  const joiningOnAndroid = await plain("The game freezes after joining a world on Android");
  assertHas(joiningOnAndroid, "question-android-world", "platform scope also applies to an ordinary event");
  assertHas(androidResults, "question-android-mentioned", "Android can still match text on another board");
  assertLacks(androidResults, "question-other-platform-microphone", "an otherwise identical iOS report does not match");
  assertLacks(androidResults, "question-before-audio-change", "before changing the same device conflicts with after switching");
  for (const phrasing of [
    "after changing audio devices", "when changing audio devices", "once I switch audio devices",
    "immediately after switching audio devices", "after switching inputs",
    "after switching to another audio device", "after changing to a different audio device",
  ]) {
    const matches = await plain(androidMicrophone.replace("after switching audio devices", phrasing));
    assertHas(matches, "question-android-microphone", phrasing);
    assertLacks(matches, "question-other-platform-microphone", phrasing);
    assertLacks(matches, "question-controller-input-change", phrasing);
  }
  const whenChangingAudio = await plain(androidMicrophone.replace("after switching", "when changing"));
  assertLacks(whenChangingAudio, "question-disconnected-audio-words", "when changing needs a complete audio event");
  assertHas(androidResults, "question-audio-output-device-change", "generic audio devices include output devices");
  assertHas(androidResults, "question-different-audio-device", "a report can describe switching to a different device");
  const afterChangingInputs = await plain(androidMicrophone.replace("switching audio devices", "changing audio inputs"));
  assertLacks(afterChangingInputs, "question-audio-output-device-change", "an output switch does not satisfy audio input timing");
  const beforeAudioChange = await plain(androidMicrophone.replace("after switching", "before changing"));
  assertHas(beforeAudioChange, "question-before-audio-change", "before changing audio inputs");
  assertLacks(beforeAudioChange, "question-android-microphone", "when is still insufficient for before");
  assertLacks(beforeAudioChange, "question-android-mentioned", "after switching conflicts with before changing");
  const onceLoggedIn = await plain("VRChat crashes once I log in");
  assertHas(onceLoggedIn, "question-after-login", "once supplies after timing for another event");
  assertLacks(onceLoggedIn, "question-before-login", "once does not admit a before report");
  const rightBeforeLogin = await plain("VRChat crashes right before I can log in");
  assertHas(rightBeforeLogin, "question-before-login", "right before keeps the timing on login");
  assertLacks(rightBeforeLogin, "question-after-login", "right before excludes after");
  const androidWithExtraWord = await plain(androidMicrophone.replace("microphone", "app microphone"));
  assertHas(androidWithExtraWord, "question-android-microphone", "another subject word can match alongside platform");
  assertLacks(androidWithExtraWord, "question-other-platform-microphone", "a report phrase requires the platform");
  const iosResults = await plain("iOS microphone");
  assertHas(iosResults, "question-other-platform-microphone", "iOS matches the board");
  assertLacks(iosResults, "question-android-microphone", "iOS does not match the Android board");
  assertLacks(await plain('"Android" microphone'), "question-android-microphone", "quoted Android still requires report text");
  assert.deepEqual(plainQueryLimit(androidMicrophone).omittedTerms, []);
  assert.ok(plainQueryLimit(androidMicrophone).clauses <= PLAIN_CLAUSE_BUDGET);
  const pairQuestion = "My Android audio output crackles after switching from headphones to speakers";
  const beforePairQuestion = pairQuestion.replace("after", "before");
  const reversePairQuestion = pairQuestion.replace("from headphones to speakers", "from speakers to headphones");
  const trailingPairQuestion = "My audio output crackles once I switch from headphones to speakers on Android";
  const searchTarget = { index, opensearchUrl, opensearchUser: "test", opensearchPassword: "test" };
  const pairSearch = createSearchService(searchTarget);
  const pairCases = [
    { query: pairQuestion, expected: ["pair-exact-after"], total: 1 },
    { query: pairQuestion, facetFilters: ["status:open", "board_slug:android"], expected: ["pair-general-after"], total: 1 },
    { query: pairQuestion.replace("switching from", "switching"), expected: ["pair-exact-after"], total: 1 },
    { query: beforePairQuestion, expected: ["pair-exact-before"], total: 1 },
    { query: beforePairQuestion, facetFilters: ["status:open"], expected: ["pair-general-before"], total: 1 },
    { query: reversePairQuestion, expected: ["pair-reverse"], total: 1 },
    { query: pairQuestion, page: 1, expected: [], total: 1 },
    { query: pairQuestion, facetFilters: ["board_slug:ios-mobile-beta"], expected: [], total: 0 },
    { query: trailingPairQuestion, facetFilters: ["status:open"], expected: ["pair-general-after"], total: 1 },
  ];
  const pairResponse = await pairSearch.search(false, pairCases.map(({ query, facetFilters, page }) => ({
    indexName: index,
    params: { query, ...(facetFilters && { facetFilters }), page: page ?? 0, hitsPerPage: 1, facets: [] },
  })));
  const pairResults = pairResponse.body.results as Array<{ hits: Array<{ post_id: string }>; nbHits: number }>;
  assert.deepEqual(pairResults.map((row) => ({ total: row.nbHits, expected: row.hits.map((hit) => hit.post_id) })),
    pairCases.map(({ expected, total }) => ({ total, expected })),
    "website fallback respects exact totals, filters, direction, timing, and batch order");
  const agentPair = { q: pairQuestion, board: "android", limit: 1, page: 0 };
  const agentExact = await searchAgent(searchTarget, agentPair);
  const agentGeneral = await searchAgent(searchTarget, { ...agentPair, status: "open" });
  assert.ok(agentExact.ok && agentGeneral.ok);
  assert.deepEqual(agentExact.body.hits.map((hit) => hit.post_id), ["pair-exact-after"]);
  assert.deepEqual(agentGeneral.body.hits.map((hit) => hit.post_id), ["pair-general-after"]);
  assert.equal(agentGeneral.body.q, pairQuestion, "the agent echoes the original wording");
  assert.deepEqual(await search(await pairSearch.compile({ query: pairQuestion, facetFilters: ["status:open"] }, false, index)),
    ["pair-general-after"], "analytics uses the selected fallback with the same filters");

  assert.ok(plainQueryLimit(inventoryReport).clauses <= PLAIN_CLAUSE_BUDGET);
  const colliderQuestion = "My PhysBone Colliders stop moving when the PhysBone chain animates";
  const animatedCollider = await plain(colliderQuestion);
  assertHas(animatedCollider, "collider-name-focused", "the component and symptom fit in a report phrase");
  assertLacks(animatedCollider, "generic-armature-bones", "the report phrase requires the whole component name");
  assert.deepEqual(plainQueryLimit(colliderQuestion).omittedTerms, []);
  assert.ok(plainQueryLimit(colliderQuestion).clauses <= PLAIN_CLAUSE_BUDGET);

  const mirrorCalibration = await plain("mirror calibration");
  assertBefore(mirrorCalibration, "nearby-report-words", "distant-report-words", "nearby report terms");
  assertHas(mirrorCalibration, "cross-field-report-words", "terms in different report fields remain eligible");
  assert.deepEqual(await plain("calibration mirror"), mirrorCalibration, "ordinary proximity is unordered");

  const groupIds = await plain("groupIds");
  assertFirst(groupIds, "exact-groupids", "groupIds");
  assertHas(groupIds, "camel-role", "groupIds groupId stem");
  assertHas(groupIds, "url-doc", "groupIds inside a url");
  assertLacks(groupIds, "group-words", "groupIds");
  assertHas(groupIds, "group-id-words", "groupIds finds spaced group ids");
  assertHas(groupIds, "ids-group", "groupIds finds adjacent ids group");
  assertHas(groupIds, "grop-ids", "groupIds fuzzy typo");
  assertBefore(groupIds, "exact-groupids", "group-id-words", "exact identifier outranks adjacent split");
  assertBefore(groupIds, "group-id-words", "grop-ids", "adjacent split outranks fuzzy typo");
  assertBefore(groupIds, "ids-group", "grop-ids", "reversed adjacent split outranks fuzzy typo");
  assertLacks(groupIds, "group-sentence", "groupIds");
  assertLacks(groupIds, "group-has-id", "groupIds");
  assertLacks(groupIds, "merch", "groupIds");

  const groupIdsCase = await plain("GroupIDs");
  assertFirst(groupIdsCase, "exact-groupids", "GroupIDs");
  assertHas(groupIdsCase, "group-id-words", "GroupIDs");
  assertHas(groupIdsCase, "ids-group", "GroupIDs");
  assertLacks(groupIdsCase, "group-words", "GroupIDs");
  assertLacks(groupIdsCase, "group-sentence", "GroupIDs");
  assertLacks(groupIdsCase, "group-has-id", "GroupIDs");

  const groupWords = await plain("group ids");
  assertFirst(groupWords, "exact-groupids", "group ids");
  assertHas(groupWords, "group-id-words", "group ids");
  assertHas(groupWords, "camel-role", "group ids");
  assertHas(groupWords, "ids-group", "group ids");
  assertHas(groupWords, "group-sentence", "group ids across sentences");
  assertHas(groupWords, "group-has-id", "group ids");
  assertLacks(groupWords, "group-words", "group ids");

  const gropIds = await plain("gropIds");
  assertFirst(gropIds, "grop-ids", "gropIds");
  assertHas(gropIds, "exact-groupids", "gropIds");
  assertBefore(gropIds, "grop-ids", "exact-groupids", "gropIds");
  assertLacks(gropIds, "group-words", "gropIds");

  const gruopIds = await plain("gruopIds");
  assertHas(gruopIds, "exact-groupids", "gruopIds");
  assertLacks(gruopIds, "group-words", "gruopIds");

  const roleIds = await plain("roleIds");
  assertFirst(roleIds, "camel-role", "roleIds");
  assertLacks(roleIds, "exact-groupids", "roleIds");
  assertLacks(roleIds, "group-words", "roleIds");

  const playerId = await plain("playerId");
  assertFirst(playerId, "player", "playerId");
  const playerID = await plain("playerID");
  assertFirst(playerID, "player", "playerID");

  const sdk3 = await plain("SDK3");
  assertFirst(sdk3, "sdk3", "SDK3");
  assertHas(sdk3, "sdk-prose", "SDK3 finds sdk 3");
  assertLacks(sdk3, "sdk-word", "SDK3");
  const sdkAnd3 = await plain("sdk 3");
  assertHas(sdkAnd3, "sdk3", "sdk 3");
  assertHas(sdkAnd3, "sdk-prose", "sdk 3");
  assertLacks(sdkAnd3, "sdk-word", "sdk 3");

  const avatr = await plain("avatr");
  assertFirst(avatr, "avatr-typo", "avatr");
  assertHas(avatr, "avatar-only", "avatr");
  assertHas(avatr, "performance", "avatr");
  assertBefore(avatr, "avatr-typo", "avatar-only", "avatr");
  assertLacks(avatr, "merch", "avatr");

  const opt = await plain("optmization");
  assertFirst(opt, "optmization", "optmization");
  assertHas(opt, "optimization", "optmization");
  assertBefore(opt, "optmization", "optimization", "optmization");

  const avatarPerformance = await plain("avatar performance");
  assertFirst(avatarPerformance, "performance", "avatar performance");
  assertHas(avatarPerformance, "performence", "avatar performance");
  assertBefore(avatarPerformance, "performance", "performence", "avatar performance");
  assertLacks(avatarPerformance, "avatar-only", "avatar performance");
  assertLacks(avatarPerformance, "merch", "avatar performance");

  const collider = await plain("physbone collider");
  assertLacks(collider, "collider-name-legacy", "whole collider name");
  assertLacks(collider, "collider-name-split", "collider name split across fields");
  assertLacks(collider, "generic-armature-bones", "generic bone weights");
  for (const id of ["collider-name-title", "collider-name-details", "collider-name-comment"]) {
    assertHas(collider, id, "whole collider name");
  }
  assertBefore(collider, "collider-name-title", "collider-name-comment", "collider title and comment");
  assertBefore(collider, "collider-name-focused", "collider-name-sdk-mention", "focused common collider spelling outranks a rare SDK mention");
  for (const spelling of [
    "Phys Bone Collider",
    "PhysBoneCollider",
    "VRCPhysBoneCollider",
    "VRC Phys Bone Colliders",
    "(phys-bone collider)?",
    "PhysBones Colliders",
  ]) {
    assert.deepEqual(await plain(spelling), collider, spelling);
  }
  const disabledCollider = await plain("physbone collider disabled");
  assertHas(disabledCollider, "collider-name-title", "collider plus symptom");
  assertLacks(disabledCollider, "collider-name-comment", "required collider symptom");

  const receiver = await plain("contact receiver");
  assertLacks(receiver, "receiver-name-sender", "separate sender and receiver mentions");
  assertLacks(receiver, "receiver-name-split", "receiver name split across comments");
  assertLacks(receiver, "receiver-name-author", "component name in author field");
  for (const id of ["receiver-name-title", "receiver-name-details", "receiver-name-comment"]) {
    assertHas(receiver, id, "whole receiver name");
  }
  assertBefore(receiver, "receiver-name-title", "receiver-name-comment", "receiver title and comment");
  for (const spelling of ["ContactReceiver", "VRCContactReceiver", "VRC Contact Receivers", "contact-receiver"]) {
    assert.deepEqual(await plain(spelling), receiver, spelling);
  }
  assertHas(await plain("contact receiver's parameter"), "receiver-name-title", "possessive component");
  assertLacks(await plain("contact receiver scales"), "receiver-name-comment", "required receiver symptom");
  assertHas(await plain("bone weights"), "generic-armature-bones", "ordinary bone weight query");
  assert.deepEqual(
    await plain("Contact Receiver contactreceiver"),
    receiver,
    "repeated spellings keep one component clause",
  );

  const componentStress = ["PhysBone Collider", "Contact Receiver", ...hundredTerms].join(" ");
  const componentBudget = plainQueryLimit(componentStress);
  assert.ok(componentBudget.clauses <= PLAIN_CLAUSE_BUDGET);
  assert.ok(componentBudget.omittedTerms.length > 0);
  assert.equal(componentBudget.omittedTerms.includes("physbone collider"), false);
  assert.equal(componentBudget.omittedTerms.includes("contact receiver"), false);
  await plain(componentStress);

  const crashForms = ["crash", "crashes", "crashing", "crashed"];
  for (const form of crashForms) {
    const query = "inventory " + form;
    const hits = await plain(query);
    for (const expected of crashForms) {
      assertBefore(hits, "inventory-" + expected, "separate-inventory-and-crash", query);
    }
  }

  const phrase = await plain('"full body"');
  assertHas(phrase, "full-body", "quoted full body");
  assertLacks(phrase, "reversed-body", "quoted full body");

  const unquoted = await plain("full body");
  assertHas(unquoted, "full-body", "unquoted full body");
  assertHas(unquoted, "reversed-body", "unquoted full body");

  const csharp = await plain("C#");
  assertHas(csharp, "csharp", "C#");
  assertLacks(csharp, "letter-c", "C#");
  const cplusplus = await plain("C++");
  assertHas(cplusplus, "cplusplus", "C++");
  assertLacks(cplusplus, "letter-c", "C++");

  const vrcPlus = await plain("vrc+");
  assertHas(vrcPlus, "vrcplus", "vrc+");
  assertLacks(vrcPlus, "merch", "vrc+");

  const udonSharp = await plain("UdonSharp");
  assertFirst(udonSharp, "udonsharp", "UdonSharp");

  const luceneGroupIds = await lucene("groupIds");
  assertHas(luceneGroupIds, "exact-groupids", "lucene groupIds");
  assertHas(luceneGroupIds, "camel-role", "lucene groupIds");
  assertLacks(luceneGroupIds, "group-words", "lucene groupIds");
  assertHas(luceneGroupIds, "group-id-words", "lucene groupIds");
  assertHas(luceneGroupIds, "group-sentence", "lucene groupIds");
  assertHas(luceneGroupIds, "group-has-id", "lucene groupIds");

  const luceneStatus = await lucene("status:Open");
  assertHas(luceneStatus, "status-open", "status:Open");
  assertLacks(luceneStatus, "status-closed", "status:Open");
  assertLacks(luceneStatus, "merch", "status:Open");

  const luceneStatusUpper = await lucene("status:OPEN");
  assertHas(luceneStatusUpper, "exact-groupids", "status:OPEN");
  assertLacks(luceneStatusUpper, "status-closed", "status:OPEN");

  const luceneBoard = await lucene("board.urlName:Bug-Reports");
  assertHas(luceneBoard, "exact-groupids", "board.urlName:Bug-Reports");
  assertLacks(luceneBoard, "merch", "board.urlName:Bug-Reports");

  const luceneCsharp = await lucene("C#");
  assertHas(luceneCsharp, "csharp", "lucene C#");
  assertLacks(luceneCsharp, "letter-c", "lucene C#");

  const lucenePlus = await lucene("C++");
  assertHas(lucenePlus, "cplusplus", "lucene C++");
  assertLacks(lucenePlus, "letter-c", "lucene C++");

  const luceneVrc = await lucene("vrc+");
  assertHas(luceneVrc, "vrcplus", "lucene vrc+");
  assertLacks(luceneVrc, "letter-c", "lucene vrc+");

  const luceneUrl = await lucene("http://example.com");
  assertHas(luceneUrl, "url-doc", "lucene url");
  assertLacks(luceneUrl, "merch", "lucene url");

  const lucenePhrase = await lucene('"full body"');
  assertHas(lucenePhrase, "full-body", "lucene phrase");
  assertLacks(lucenePhrase, "reversed-body", "lucene phrase");

  const luceneAnd = await lucene("status:closed AND title:merch");
  assert.deepEqual(luceneAnd, ["merch"]);

  const luceneOr = await lucene("status:open OR status:closed");
  assertHas(luceneOr, "status-open", "status or");
  assertHas(luceneOr, "status-closed", "status or");

  const luceneNot = await lucene("avatar NOT status:closed");
  assertHas(luceneNot, "status-open", "not closed");
  assertLacks(luceneNot, "status-closed", "not closed");
  assertLacks(luceneNot, "merch", "not closed");

  const lucenePinned = await lucene("comments.pinned:True");
  assertHas(lucenePinned, "status-open", "comments.pinned:True");
  assertLacks(lucenePinned, "status-closed", "comments.pinned:True");

  const luceneVote = await lucene("voteSettings.highEngagement:True");
  assert.deepEqual(luceneVote, ["status-open"]);

  const luceneFuzzy = await lucene("groupIds~1");
  assertHas(luceneFuzzy, "exact-groupids", "groupIds~1");
  assertHas(luceneFuzzy, "closed-groupids", "groupIds~1");
  assertLacks(luceneFuzzy, "group-words", "groupIds~1");
  assertLacks(luceneFuzzy, "menu-bare", "groupIds~1");

  const luceneFuzzyAnd = await lucene("status:open AND groupIds~1");
  assertHas(luceneFuzzyAnd, "exact-groupids", "status and fuzzy");
  assertLacks(luceneFuzzyAnd, "menu-bare", "status and fuzzy");
  assertLacks(luceneFuzzyAnd, "group-words", "status and fuzzy");
  assertLacks(luceneFuzzyAnd, "closed-groupids", "status and fuzzy");
  await assertSameRanks("fuzzy and order", [
    buildLuceneQueryBody("status:open AND groupIds~1"),
    buildLuceneQueryBody("groupIds~1 AND status:open"),
  ]);
  const luceneWildAnd = await lucene("status:open AND groupIds*");
  assertHas(luceneWildAnd, "exact-groupids", "status and wildcard");
  assertLacks(luceneWildAnd, "menu-bare", "status and wildcard");
  assertLacks(luceneWildAnd, "group-words", "status and wildcard");
  assertLacks(luceneWildAnd, "closed-groupids", "status and wildcard");
  await assertSameRanks("wildcard and order", [
    buildLuceneQueryBody("status:open AND groupIds*"),
    buildLuceneQueryBody("groupIds* AND status:open"),
  ]);
  const luceneNotFuzzy = await lucene("NOT groupIds~1");
  assertLacks(luceneNotFuzzy, "exact-groupids", "not fuzzy");
  assertHas(luceneNotFuzzy, "menu-bare", "not fuzzy");

  const luceneParen = await lucene("(groupIds");
  assertHas(luceneParen, "exact-groupids", "(groupIds");
  assertLacks(luceneParen, "group-words", "(groupIds");

  const luceneRole = await lucene("title:roleIds");
  assert.deepEqual(luceneRole, ["camel-role"]);

  const plainQuery = (q: string) => instantSearchStrictQuery(q, textSearchAttributes);
  assert.equal(hasPhraseType(plainQuery("group ids")), false);
  assert.equal(hasPhraseType(plainQuery('"full body"')), true);
  for (const [left, right] of [
    ["group ids", "ids group"],
    ["Group IDs", "ids group"],
    ["avatar performance", "performance avatar"],
    ["full body", "body full"],
    ["full body tracking", "tracking body full"],
    ["sdk 3", "3 sdk"],
    ["the menu", "menu the"],
    ["vrchat plus", "plus vrchat"],
    ['avatar "full body"', '"full body" avatar'],
  ] as const) {
    assert.deepEqual(plainQuery(left), plainQuery(right), `${left} vs ${right}`);
    await assertSameRanks(left, [plainQuery(left), plainQuery(right)]);
  }

  const tracking = await plain("full body tracking");
  assertHas(tracking, "fbt-only", "full body tracking synonym");
  assertHas(tracking, "full-body", "full body tracking");
  assert.deepEqual(await plain("tracking body full"), tracking);
  const unquotedBody = await plain("full body");
  assertLacks(unquotedBody, "fbt-only", "full body is not the fbt phrase");
  assert.deepEqual(await plain("body full"), unquotedBody);

  const quotedForward = await plain('"full body"');
  const quotedReverse = await plain('"body full"');
  assert.notDeepEqual(quotedForward, quotedReverse);
  assertHas(quotedForward, "full-body", "quoted phrase order");
  assertLacks(quotedReverse, "full-body", "quoted phrase order");
  const mixedForward = await plain('avatar "full body"');
  const mixedReversePhrase = await plain('avatar "body full"');
  assert.deepEqual(mixedForward, await plain('"full body" avatar'));
  assert.notDeepEqual(mixedForward, mixedReversePhrase);

  await assertSameRanks("lucene fields", [
    buildLuceneQueryBody("status:open board.urlName:bug-reports"),
    buildLuceneQueryBody("board.urlName:bug-reports status:open"),
  ]);
  await assertSameRanks("lucene and", [
    buildLuceneQueryBody("status:open AND title:avatar"),
    buildLuceneQueryBody("title:avatar AND status:open"),
  ]);
  await assertSameRanks("lucene or", [
    buildLuceneQueryBody("status:open OR status:closed"),
    buildLuceneQueryBody("status:closed OR status:open"),
  ]);
  await assertSameRanks("lucene precedence", [
    buildLuceneQueryBody("title:avatar AND status:open OR status:closed"),
    buildLuceneQueryBody("status:closed OR status:open AND title:avatar"),
  ]);
  await assertSameRanks("lucene not", [
    buildLuceneQueryBody("avatar NOT status:closed"),
    buildLuceneQueryBody("NOT status:closed AND avatar"),
  ]);
  const luceneQuoted = await lucene('"full body"');
  const luceneQuotedReverse = await lucene('"body full"');
  assert.notDeepEqual(luceneQuoted, luceneQuotedReverse);
  assertHas(luceneQuoted, "full-body", "lucene quoted order");
  assertLacks(luceneQuotedReverse, "full-body", "lucene quoted order");

  assert.deepEqual(plainQuery("the"), { match_all: {} });
  assert.deepEqual(plainQuery("the a an"), { match_all: {} });
  assert.deepEqual(plainQuery("the menu"), plainQuery("menu"));
  assert.deepEqual(plainQuery("not working"), plainQuery("working"));
  assert.deepEqual(plainQuery("there menu"), plainQuery("menu"));
  const theMenu = await plain("the menu");
  assertHas(theMenu, "menu-bare", "the menu");
  assertHas(theMenu, "menu-bug", "the menu");
  assertHas(theMenu, "menu-only", "the menu");
  assertHas(theMenu, "menu-load", "the menu");
  const theOnly = hitRanks(await searchPayload(plainQuery("the")));
  assert.equal(
    theOnly.some((rank) => rank.startsWith("menu-bare@")),
    true,
    theOnly.join(" "),
  );
  assert.equal(
    theOnly.every((rank) => rank.endsWith("@1")),
    true,
    theOnly.join(" "),
  );
  const notWorking = await plain("not working");
  assertHas(notWorking, "working-only", "not working");
  assertLacks(notWorking, "merch", "not working");

  const quotedTracking = await plain('"full body tracking"');
  assertHas(quotedTracking, "full-body", "quoted full body tracking");
  assertLacks(quotedTracking, "fbt-only", "quoted full body tracking");
  assertLacks(quotedTracking, "reversed-body", "quoted full body tracking");
  const fbt = await plain("fbt");
  assertHas(fbt, "fbt-only", "fbt synonym");
  assertHas(fbt, "full-body", "fbt synonym");
  const camelTracking = await plain("fullBodyTracking");
  assertFirst(camelTracking, "full-body-camel", "fullBodyTracking");
  assertHas(camelTracking, "fbt-only", "fullBodyTracking synonym");
  assertHas(camelTracking, "full-body", "fullBodyTracking adjacent phrase");
  assertBefore(camelTracking, "full-body-camel", "fbt-only", "fullBodyTracking");
  assertBefore(camelTracking, "full-body", "fbt-only", "fullBodyTracking adjacent before synonym");
  assertHas(camelTracking, "reversed-body", "fullBodyTracking synonym");
  const trackingCamelReverse = await plain("trackingBodyFull");
  assertHas(trackingCamelReverse, "fbt-only", "trackingBodyFull synonym");
  assertHas(trackingCamelReverse, "full-body", "trackingBodyFull");
  assertHas(trackingCamelReverse, "full-body-camel", "trackingBodyFull");
  assertBefore(
    trackingCamelReverse,
    "full-body",
    "fbt-only",
    "trackingBodyFull adjacent before synonym",
  );
  assertBefore(
    trackingCamelReverse,
    "full-body-camel",
    "fbt-only",
    "trackingBodyFull camel before synonym",
  );
  const endOfLine = await plain("endOfLine");
  assertFirst(endOfLine, "end-of-line-camel", "endOfLine");
  assertHas(endOfLine, "end-of-line", "endOfLine matches end of line");
  assertHas(endOfLine, "end-line", "endOfLine matches adjacent end line");
  assertLacks(endOfLine, "end-foo-line", "endOfLine");
  assertLacks(endOfLine, "end-sentence", "endOfLine");
  const endLine = await plain("end line");
  assertHas(endLine, "end-of-line", "end line bag");
  assertHas(endLine, "end-foo-line", "end line bag");
  assertHas(endLine, "end-sentence", "end line bag");
  const quotedEnd = await plain('"end of line"');
  assertHas(quotedEnd, "end-of-line", "quoted end of line");
  assertHas(quotedEnd, "end-of-line-camel", "quoted end of line");
  assertLacks(quotedEnd, "end-line", "quoted end of line");
  assertLacks(quotedEnd, "end-foo-line", "quoted end of line");

  const luceneTracking = await lucene('"full body tracking"');
  assertHas(luceneTracking, "full-body", "lucene quoted tracking");
  assertLacks(luceneTracking, "fbt-only", "lucene quoted tracking");
  assertLacks(luceneTracking, "reversed-body", "lucene quoted tracking");
  const luceneTitleTracking = await lucene('title:"full body tracking"');
  assert.deepEqual(luceneTitleTracking, ["full-body", "full-body-camel"]);
  const luceneOrPhrase = await lucene('status:closed OR title:"full body tracking"');
  assertHas(luceneOrPhrase, "full-body", "or phrase");
  assertHas(luceneOrPhrase, "merch", "or phrase");
  assertHas(luceneOrPhrase, "status-closed", "or phrase");
  assertLacks(luceneOrPhrase, "fbt-only", "or phrase");
  const quotedMenu = await plain('"the menu"');
  assertHas(quotedMenu, "menu-bug", "quoted the menu");
  assertHas(quotedMenu, "menu-only", "quoted the menu");
  assertLacks(quotedMenu, "menu-bare", "quoted the menu");
  assertLacks(quotedMenu, "menu-load", "quoted the menu");
  const quotedGroup = await plain('"group ids"');
  assertHas(quotedGroup, "exact-groupids", "quoted group ids");
  assertHas(quotedGroup, "group-id-words", "quoted group ids");
  assertLacks(quotedGroup, "group-sentence", "quoted group ids");
  assertLacks(quotedGroup, "group-has-id", "quoted group ids");
  assertLacks(quotedGroup, "ids-group", "quoted group ids");
  assertLacks(quotedGroup, "group-words", "quoted group ids");

  const statusGroup = await lucene("status:(Open OR Closed)");
  assertHas(statusGroup, "status-open", "status group case");
  assertHas(statusGroup, "status-closed", "status group case");
  assertHas(statusGroup, "merch", "status group case");
  await assertSameRanks("status group case", [
    buildLuceneQueryBody("status:(Open OR Closed)"),
    buildLuceneQueryBody("status:(open OR closed)"),
  ]);
  const statusRange = await lucene("status:[Closed TO Open]");
  assertHas(statusRange, "status-open", "status range case");
  assertHas(statusRange, "status-closed", "status range case");
  await assertSameRanks("status range case", [
    buildLuceneQueryBody("status:[Closed TO Open]"),
    buildLuceneQueryBody("status:[closed TO open]"),
  ]);
  const pinnedGroup = await lucene("comments.pinned:(True)");
  assertHas(pinnedGroup, "status-open", "pinned group case");
  assertLacks(pinnedGroup, "status-closed", "pinned group case");

  const agentForward = parseAgentSearchQuery({
    q: "group",
    board: "bug-reports",
    status: "open",
  });
  const agentReverse = parseAgentSearchQuery({
    status: "open",
    q: "group",
    board: "bug-reports",
  });
  assert.deepEqual(agentForward, agentReverse);
  assert.equal(agentForward.ok, true);
  if (!agentForward.ok) {
    throw new Error("expected agent query to parse");
  }
  const agentBody = buildAgentSearchBody(agentForward.params);
  const agentQuery = agentBody.query;
  const swappedAgent = {
    bool: {
      must: (agentQuery as { bool: { must: unknown[] } }).bool.must,
      filter: [...((agentQuery as { bool: { filter: unknown[] } }).bool.filter ?? [])].reverse(),
    },
  };
  await assertSameRanks("agent filters", [agentQuery, swappedAgent]);

  const gateway = API(searchkitConfig(opensearchUrl, "admin", "admin"));
  async function uiRanks(
    facetFilters: unknown,
    numericFilters?: string[],
  ): Promise<string[]> {
    const response = await gateway.handleRequest(
      [
        {
          indexName: `${index}_relevance_desc`,
          params: {
            query: "group",
            hitsPerPage: 30,
            facetFilters,
            ...(numericFilters ? { numericFilters } : {}),
          },
        },
      ],
      { getQuery: instantSearchStrictQuery },
    );
    const result = response.results[0];
    if (!result || !("hits" in result)) {
      throw new Error("website search returned no hits");
    }
    return result.hits.map((hit) => `${hit.objectID}@${hit._score ?? 0}`);
  }
  const relevanceTied = await gateway.handleRequest(
    [
      {
        indexName: `${index}_relevance_desc`,
        params: { query: "the", hitsPerPage: 100 },
      },
    ],
    { getQuery: instantSearchStrictQuery },
  );
  const relevanceResult = relevanceTied.results[0];
  if (!relevanceResult || !("hits" in relevanceResult)) {
    throw new Error("relevance tiebreak search returned no hits");
  }
  const tiedHits = relevanceResult.hits.map((hit) => {
    const row = hit as { post_id?: string; created?: string; _score?: number };
    return {
      id: row.post_id ?? "",
      created: row.created ?? "",
      score: row._score ?? 0,
    };
  });
  assert.ok(tiedHits.length > 1, "relevance tiebreak expected more than one hit");
  assert.equal(
    tiedHits.every((hit) => hit.score === tiedHits[0]?.score),
    true,
    tiedHits.map((hit) => `${hit.id}@${hit.score}`).join(" "),
  );
  for (let hitIndex = 1; hitIndex < tiedHits.length; hitIndex += 1) {
    const previous = tiedHits[hitIndex - 1];
    const current = tiedHits[hitIndex];
    assert.ok(
      previous && current && previous.created >= current.created,
      `relevance tiebreak: ${previous?.id} ${previous?.created} before ${current?.id} ${current?.created}`,
    );
  }
  assert.deepEqual(
    tiedHits.filter((hit) => hit.id.startsWith("menu-")).map((hit) => hit.id),
    ["menu-load", "menu-only", "menu-bug", "menu-bare"],
  );

  const facetsForward = await uiRanks([["status:open"], ["board_slug:bug-reports"]]);
  const facetsReverse = await uiRanks([["board_slug:bug-reports"], ["status:open"]]);
  assert.ok(facetsForward.length > 1, facetsForward.join(" "));
  assert.deepEqual(facetsReverse, facetsForward);
  const valuesForward = await uiRanks([["status:open", "status:closed"]]);
  const valuesReverse = await uiRanks([["status:closed", "status:open"]]);
  assert.ok(valuesForward.length > 1, valuesForward.join(" "));
  assert.deepEqual(valuesReverse, valuesForward);
  const numericForward = await uiRanks(undefined, ["score>=5", "commentCount>=2"]);
  const numericReverse = await uiRanks(undefined, ["commentCount>=2", "score>=5"]);
  assert.ok(numericForward.length > 1, numericForward.join(" "));
  assert.deepEqual(numericReverse, numericForward);
  assert.equal(numericForward.some((hit) => hit.startsWith("exact-groupids@")), true);
  assert.equal(numericForward.some((hit) => hit.startsWith("group-words@")), false);

  const oldIndex = `${index}-oldmap`;
  await fetch(`${opensearchUrl}/${oldIndex}`, { method: "DELETE" });
  const created = await fetch(`${opensearchUrl}/${oldIndex}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      settings: {
        number_of_shards: 1,
        number_of_replicas: 0,
        analysis: {
          analyzer: {
            text_index: { tokenizer: "standard", filter: ["lowercase"] },
          },
        },
      },
      mappings: { properties: { title: { type: "text", analyzer: "text_index" } } },
    }),
  });
  if (!created.ok) {
    throw new Error(`old mapping create failed ${created.status} ${await created.text()}`);
  }
  async function phraseStatus(indexName: string, mode: PhraseMode): Promise<{ status: number; body: string }> {
    const response = await fetch(`${opensearchUrl}/${indexName}/_search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: {
          multi_match: {
            query: "full body",
            type: "phrase",
            fields: phraseSearchFields(["title"], mode),
            analyzer: phraseAnalyzer(mode),
          },
        },
      }),
    });
    return { status: response.status, body: await response.text() };
  }
  try {
    const oldModes: PhraseMode[] = [];
    const recovered = await withPhraseFallback(async (mode) => {
      oldModes.push(mode);
      const result = await phraseStatus(oldIndex, mode);
      if (result.status === 400) {
        throw new Error(result.body);
      }
      if (result.status !== 200) {
        throw new Error(result.body);
      }
      return result;
    }, (error) => (error instanceof Error ? error.message : undefined));
    assert.deepEqual(oldModes, ["strict", "compatible"]);
    assert.equal(recovered.status, 200, recovered.body);

    const swappedModes: PhraseMode[] = [];
    const swapped = await withPhraseFallback(async (mode) => {
      swappedModes.push(mode);
      const result = await phraseStatus(index, mode);
      if (result.status === 400) {
        throw new Error(result.body);
      }
      if (result.status !== 200) {
        throw new Error(result.body);
      }
      return result;
    }, (error) => (error instanceof Error ? error.message : undefined));
    assert.deepEqual(swappedModes, ["strict"]);
    assert.equal(swapped.status, 200, swapped.body);
  } finally {
    await fetch(`${opensearchUrl}/${oldIndex}`, { method: "DELETE" });
  }

  console.info("search ranking tests passed");
}

await main();
