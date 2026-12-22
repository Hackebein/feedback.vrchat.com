import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { toggleRefinement } from "../src/core/filter-state";
import { createMemoryStorage, handleCannySearch, onFacets } from "../src/core/search-handler";
import { installFacetRestore } from "../src/core/search-refresh";
import type { BridgeOptions } from "../src/core/types";

const location = new URL("https://feedback.vrchat.com/feature-requests");
const board = { value: "" };
const title = { value: "" };
const details = { value: "" };
const doc = Object.assign(new EventTarget(), {
  getElementById: () => null,
  querySelector(selector: string) {
    if (selector.includes("Post Title")) return title;
    if (selector.includes("Details")) return details;
    if (selector.includes("Search this board")) return board;
    return null;
  },
});
const history = {
  state: {} as unknown,
  replaceState(state: unknown) { this.state = state; },
  pushState() { assert.fail("Restoring counts must not navigate"); },
};
const target = Object.assign(new EventTarget(), {
  location, document: doc, history,
}) as unknown as Window & typeof globalThis;
const commit = (draftTitle = title.value, draftDetails = details.value) => {
  history.replaceState({ usr: { createForm: { title: draftTitle, details: draftDetails } } });
};

const requests: string[] = [];
const counts = new Map([["", 100], ["avatar", 20], ["tracking", 9], ["avatar tracking", 3]]);
const options: BridgeOptions = {
  storage: createMemoryStorage(),
  transport: async ({ body }) => {
    const [{ params }] = JSON.parse(body!);
    assert.deepEqual(params.facetFilters, [["board_name:Feature Requests"]]);
    requests.push(params.query);
    const facets = { status: { open: counts.get(params.query) } };
    return {
      status: 200, statusText: "OK", headers: {},
      responseText: JSON.stringify({ results: [{ hits: [], facets }] }),
    };
  },
};
toggleRefinement("board_name", "Feature Requests");
const shown: number[] = [];
const stopCounts = onFacets(({ facets }) => shown.push(facets.status.open));
const stopRestore = installFacetRestore(options, target);
const search = (textSearch: string) => handleCannySearch(options, { textSearch }, target);

// Canny normally loads the list before committing its router state.
await search("");
title.value = "avatar";
await search("avatar");
commit();
details.value = "tracking";
await search("avatar tracking");
commit();
assert.deepEqual(requests, ["", "avatar", "avatar tracking"]);

// A cached list can return without a search. Keep the remaining field.
details.value = "";
commit();
await setImmediate();
title.value = "";
commit();
await setImmediate();
assert.deepEqual(shown, [100, 20, 3, 20, 100]);

// Clear the title before Canny commits a slow response. Its request must
// still resolve, without briefly showing counts for the discarded draft.
title.value = "avatar";
details.value = "tracking";
const pending = search("avatar tracking");
title.value = "";
const cleared = new Event("input");
Object.defineProperty(cleared, "target", {
  value: { value: "", matches: (selector: string) => selector.includes("Post Title") },
});
doc.dispatchEvent(cleared);
const late = await pending;
assert.ok(late.result);
assert.equal(late.stale, true);
assert.equal(shown.at(-1), 100);

// Use only the committed part of the remaining field.
details.value = "tracking in progress";
commit("avatar", "tracking");
await setImmediate();
assert.equal(requests.at(-1), "tracking");
assert.equal(shown.at(-1), 9);

// Returning from the draft restores the previous board search. A clear
// while the URL still contains that search should refresh only once.
details.value = "";
board.value = "avatar";
location.search = "?search=avatar";
commit();
await setImmediate();
board.value = "";
doc.dispatchEvent(new Event("input"));
location.search = "";
commit();
await setImmediate();
assert.deepEqual(requests.slice(-3), ["tracking", "avatar", ""]);
assert.deepEqual(shown.slice(-3), [9, 20, 100]);

location.pathname = "/feature-requests/create";
title.value = "uncovered";
commit();
await setImmediate();
assert.equal(requests.at(-1), "");
stopRestore();
stopCounts();
console.info("facet restore tests passed");
