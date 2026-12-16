import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const source = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/core/filter-sidebar.ts"),
  "utf8",
);

assert.match(source, /#\$\{PANEL_ID\} \.vrcfb-list\s*\{[^}]*max-height:\s*14rem/);
assert.match(source, /#\$\{PANEL_ID\} \.vrcfb-list\s*\{[^}]*overflow:\s*auto/);
const desktop = source.match(/^@media \(min-width: 821px\) \{([\s\S]*?)^\}/m)?.[1];
assert.ok(desktop);
assert.match(desktop, /\.sidebarContainerWrapper:has\(> \$\{SIDEBAR_CONTAINER_SELECTOR\} > #\$\{PANEL_ID\}\)/);
assert.match(desktop, /^\s+height:\s*calc\(100dvh[^;]*\);$/m);
assert.match(desktop, /min-height:\s*0;/);
assert.match(desktop, /overflow-y:\s*auto;/);
assert.match(desktop, /overscroll-behavior-y:\s*contain;/);

const outsideDesktop = source.replace(desktop, "");
assert.doesNotMatch(outsideDesktop, /overscroll-behavior-y:\s*contain;/);

console.info("sidebar css tests passed");
