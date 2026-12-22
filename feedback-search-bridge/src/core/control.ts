import { ensureBridgeTheme } from "./bridge-theme";
import { createCannyDropdown } from "./canny-dropdown";
import { BOARD_TOOLBAR_CLASS, findBoardSearchInput, findBoardToolbar } from "./canny-query";
import { isLocationCovered, onCoverageChange, onRouteChange } from "./coverage";
import {
  DEFAULT_SORT,
  getEffectiveSort,
  needsListRefresh,
  onFilterStateChange,
  setSort,
} from "./filter-state";
import { LUCENE_CLASS, SORT_OPTIONS } from "./filter-sidebar";
import { LUCENE_HELP_INTRO, LUCENE_HELP_ROWS, SORT_HELP } from "./lucene-help";
import { installSearchQueryWatch, readActiveSearchQuery } from "./search-refresh";
import type { BridgeSettings, BridgeStorage } from "./types";
import { writeBridgeSettings } from "./state";
import {
  getPrivateIndexStatus,
  onPrivateIndexStatus,
  type PrivateIndexStatus,
} from "./private-index";

const STYLE_ID = "vrcfb-control-style";
const CONTROL_ID = "vrcfb-control-root";
const HELP_ID = "vrcfb-lucene-help";

const CONTROL_CSS = `
.searchBar:has(#${CONTROL_ID}) {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.${BOARD_TOOLBAR_CLASS}:has(#${CONTROL_ID}) > :has(> button[aria-label="Sort and filter posts"]) {
  display: none;
}
.${BOARD_TOOLBAR_CLASS}:has(#${CONTROL_ID}) > :has(input[aria-label="Search this board"]) {
  flex: 1 1 12rem;
  min-width: 0;
  margin-inline-start: 0;
}
.${BOARD_TOOLBAR_CLASS}:has(#${CONTROL_ID}) > :has(input[aria-label="Search this board"]) > div {
  width: 100%;
}
#${CONTROL_ID} {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  min-height: 36px;
  color: var(--vrcfb-text);
  font: inherit;
  font-size: 13px;
}
@media (max-width: 820px) {
  .${BOARD_TOOLBAR_CLASS}:has(#${CONTROL_ID}) > :has(input[aria-label="Search this board"]) { flex-basis: 100%; }
  .${BOARD_TOOLBAR_CLASS} > #${CONTROL_ID} { flex: 1 1 auto; }
}
#${CONTROL_ID} .vrcfb-syntax-toggle {
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  gap: 7px;
  min-height: 36px;
  padding: 4px 10px;
  border: 1px solid var(--vrcfb-control-border);
  border-radius: 8px;
  background: var(--vrcfb-surface);
  white-space: nowrap;
  cursor: pointer;
}
#${CONTROL_ID} .vrcfb-syntax-toggle:hover { background: var(--vrcfb-hover); }
#${CONTROL_ID} .vrcfb-syntax-toggle:has(input:checked) {
  color: var(--vrcfb-accent);
  background: var(--vrcfb-selected);
}
#${CONTROL_ID} .vrcfb-syntax-toggle input {
  appearance: none;
  box-sizing: border-box;
  position: relative;
  width: 26px;
  height: 15px;
  margin: 0;
  border: 1px solid var(--vrcfb-control-border);
  border-radius: 99px;
  background: var(--vrcfb-hover);
  cursor: pointer;
}
#${CONTROL_ID} .vrcfb-syntax-toggle input::before {
  content: "";
  position: absolute;
  inset: 2px auto 2px 2px;
  width: 9px;
  border-radius: 50%;
  background: var(--vrcfb-muted);
}
#${CONTROL_ID} .vrcfb-syntax-toggle input:checked { border-color: var(--vrcfb-accent); }
#${CONTROL_ID} .vrcfb-syntax-toggle input:checked::before {
  inset-inline: auto 2px;
  background: var(--vrcfb-accent);
}
#${CONTROL_ID} :focus-visible,
#${HELP_ID}:focus-visible {
  outline: 2px solid var(--vrcfb-accent);
  outline-offset: 2px;
}
#${CONTROL_ID} .vrcfb-control-sort {
  display: none;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
html.${LUCENE_CLASS} #${CONTROL_ID} .vrcfb-control-sort {
  display: inline-flex;
}
#${CONTROL_ID} .vrcfb-help-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 1px solid var(--vrcfb-control-border);
  border-radius: 8px;
  background: var(--vrcfb-surface);
  color: var(--vrcfb-muted);
  font: inherit;
  font-weight: 650;
  cursor: pointer;
}
#${CONTROL_ID} .vrcfb-help-btn:hover,
#${CONTROL_ID} .vrcfb-help-btn[aria-expanded="true"] {
  color: var(--vrcfb-accent);
  background: var(--vrcfb-selected);
}
#${CONTROL_ID} .vrcfb-private-status {
  padding: 3px 8px;
  border-radius: 999px;
  color: var(--vrcfb-muted);
  background: var(--vrcfb-hover);
  white-space: nowrap;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
}
#${CONTROL_ID} .vrcfb-private-status[hidden] {
  display: none;
}
#${HELP_ID} {
  position: fixed;
  z-index: 2147482001;
  box-sizing: border-box;
  width: min(500px, calc(100vw - 24px));
  overflow: auto;
  overscroll-behavior: contain;
  padding: 15px;
  border-radius: 12px;
  background: var(--vrcfb-raised);
  color: var(--vrcfb-text);
  border: 1px solid var(--vrcfb-border);
  box-shadow: 0 10px 24px rgba(0, 0, 0, 0.19);
  font: inherit;
  font-size: 13px;
  line-height: 1.45;
}
#${HELP_ID}[hidden] {
  display: none;
}
#${HELP_ID} h3 {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 650;
}
#${HELP_ID} h4 {
  margin: 16px 0 6px;
  font-size: 13px;
  font-weight: 650;
  color: inherit;
}
#${HELP_ID} ul {
  margin: 0 0 10px;
  padding-left: 16px;
  color: var(--vrcfb-muted);
}
#${HELP_ID} table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
#${HELP_ID} th,
#${HELP_ID} td {
  padding: 6px 6px 6px 0;
  border-bottom: 1px solid var(--vrcfb-border);
  vertical-align: top;
  text-align: left;
}
#${HELP_ID} th {
  color: var(--vrcfb-muted);
  font-weight: 600;
  padding-bottom: 6px;
}
#${HELP_ID} code {
  font: 11px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--vrcfb-accent);
  overflow-wrap: anywhere;
}
`;

function ensureStyles(): void {
  ensureBridgeTheme(document);
  if (document.getElementById(STYLE_ID)) {
    return;
  }
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CONTROL_CSS;
  document.documentElement.appendChild(style);
}

function buildHelpPanel(): HTMLElement {
  const panel = document.createElement("aside");
  panel.id = HELP_ID;
  panel.hidden = true;
  panel.tabIndex = -1;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Lucene search syntax help");

  const heading = document.createElement("h3");
  heading.textContent = "Lucene search";

  const introList = document.createElement("ul");
  for (const line of LUCENE_HELP_INTRO) {
    const item = document.createElement("li");
    item.textContent = line;
    introList.append(item);
  }

  const sortHeading = document.createElement("h4");
  sortHeading.textContent = "Sorting";
  const sortList = document.createElement("ul");
  for (const line of SORT_HELP) {
    const item = document.createElement("li");
    item.textContent = line;
    sortList.append(item);
  }

  const fieldsHeading = document.createElement("h4");
  fieldsHeading.textContent = "Field reference";

  const table = document.createElement("table");
  const thead = document.createElement("thead");
  thead.innerHTML = "<tr><th>Field</th><th>Kind</th><th>Example</th></tr>";
  table.appendChild(thead);
  const tbody = document.createElement("tbody");
  for (const row of LUCENE_HELP_ROWS) {
    const tr = document.createElement("tr");
    const fieldCell = document.createElement("td");
    const fieldCode = document.createElement("code");
    fieldCode.textContent = row.field;
    fieldCell.appendChild(fieldCode);
    const kindCell = document.createElement("td");
    kindCell.textContent = row.kind;
    const exampleCell = document.createElement("td");
    const exampleCode = document.createElement("code");
    exampleCode.textContent = row.example;
    exampleCell.appendChild(exampleCode);
    tr.append(fieldCell, kindCell, exampleCell);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  panel.append(heading, introList, sortHeading, sortList, fieldsHeading, table);
  return panel;
}

function positionHelpPanel(panel: HTMLElement, anchor: HTMLElement): void {
  const rect = anchor.getBoundingClientRect();
  const gap = 12;
  const below = window.innerHeight - rect.bottom - 2 * gap;
  const above = rect.top - 2 * gap;
  const showAbove = below < 270 && above > below;
  panel.style.left = `${Math.max(gap, Math.min(rect.left, window.innerWidth - panel.offsetWidth - gap))}px`;
  panel.style.top = showAbove ? "auto" : `${rect.bottom + gap}px`;
  panel.style.bottom = showAbove ? `${window.innerHeight - rect.top + gap}px` : "auto";
  panel.style.maxHeight = `${Math.max(0, Math.min(560, showAbove ? above : below))}px`;
}

function createControlRoot(
  storage: BridgeStorage,
  initial: BridgeSettings,
  target: Window & typeof globalThis,
  onChange: (next: BridgeSettings) => void,
  onSearchRefresh: () => void,
  helpPanel: HTMLElement,
): HTMLElement {
  let current = { ...initial };
  const root = document.createElement("div");
  root.id = CONTROL_ID;

  const luceneLabel = document.createElement("label");
  luceneLabel.className = "vrcfb-syntax-toggle";
  const luceneInput = document.createElement("input");
  luceneInput.type = "checkbox";
  luceneInput.setAttribute("role", "switch");
  luceneInput.checked = current.luceneMode;
  luceneInput.addEventListener("change", () => {
    current = { ...current, luceneMode: luceneInput.checked };
    void writeBridgeSettings(storage, current).then(() => {
      onChange(current);
      if (readActiveSearchQuery(target) || needsListRefresh()) {
        onSearchRefresh();
      }
    });
  });
  luceneLabel.append(luceneInput, document.createTextNode("Lucene syntax"));

  const sortLabel = document.createElement("label");
  sortLabel.className = "vrcfb-control-sort";
  sortLabel.appendChild(document.createTextNode("Sort"));
  const sortDropdown = createCannyDropdown({
    doc: document,
    label: "Sort posts",
    options: SORT_OPTIONS,
    value:
      getEffectiveSort(readActiveSearchQuery(target)) || DEFAULT_SORT,
    searchable: false,
    variant: "compact",
    onChange: (value) => {
      setSort(value);
      onSearchRefresh();
    },
  });
  const syncSortDropdown = (): void => {
    sortDropdown.setValue(
      getEffectiveSort(readActiveSearchQuery(target)) || DEFAULT_SORT,
    );
  };
  onFilterStateChange(syncSortDropdown);
  installSearchQueryWatch(target, syncSortDropdown);
  sortLabel.appendChild(sortDropdown.root);

  const helpBtn = document.createElement("button");
  helpBtn.type = "button";
  helpBtn.className = "vrcfb-help-btn";
  helpBtn.textContent = "?";
  helpBtn.title = "Lucene syntax and sorting help";
  helpBtn.setAttribute("aria-label", helpBtn.title);
  helpBtn.setAttribute("aria-controls", HELP_ID);
  helpBtn.setAttribute("aria-expanded", "false");

  helpBtn.addEventListener("click", () => {
    const open = helpPanel.hidden;
    helpPanel.hidden = !open;
    helpBtn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      positionHelpPanel(helpPanel, helpBtn);
      helpPanel.focus({ preventScroll: true });
    }
  });

  root.append(luceneLabel, sortLabel, helpBtn);

  const privateStatus = document.createElement("span");
  privateStatus.className = "vrcfb-private-status";
  privateStatus.hidden = true;
  const renderPrivateStatus = (currentStatus: PrivateIndexStatus): void => {
    let label = "";
    if (currentStatus.phase === "listing") {
      label =
        currentStatus.postCount > 0
          ? `Indexing… ${currentStatus.postCount}`
          : "Indexing…";
    } else if (currentStatus.phase === "comments") {
      label = `Comments ${currentStatus.commentDone}/${currentStatus.commentTotal}`;
    } else if (currentStatus.postCount > 0) {
      label = `${currentStatus.postCount} private`;
    }
    privateStatus.textContent = label;
    privateStatus.hidden = !label;
    privateStatus.title = label
      ? "Local index of private boards this account can see"
      : "";
  };
  renderPrivateStatus(getPrivateIndexStatus());
  onPrivateIndexStatus(renderPrivateStatus);
  root.append(privateStatus);

  document.addEventListener("vrcfb-settings-changed", ((event: CustomEvent<BridgeSettings>) => {
    current = event.detail;
    luceneInput.checked = current.luceneMode;
  }) as EventListener);

  return root;
}

export function mountBridgeControl(
  storage: BridgeStorage,
  initial: BridgeSettings,
  target: Window & typeof globalThis,
  onChange: (next: BridgeSettings) => void,
  onSearchRefresh: () => void,
): void {
  ensureStyles();

  const existingHelpPanel = document.getElementById(HELP_ID);
  const helpPanel = existingHelpPanel ?? buildHelpPanel();
  if (!existingHelpPanel) {
    document.documentElement.appendChild(helpPanel);

    helpPanel.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      const helpBtn = document.querySelector<HTMLElement>(`#${CONTROL_ID} .vrcfb-help-btn`);
      helpPanel.hidden = true;
      helpBtn?.setAttribute("aria-expanded", "false");
      helpBtn?.focus();
      event.stopPropagation();
    });
    target.addEventListener("resize", () => {
      const helpBtn = document.querySelector<HTMLElement>(`#${CONTROL_ID} .vrcfb-help-btn`);
      if (helpBtn && !helpPanel.hidden) positionHelpPanel(helpPanel, helpBtn);
    });

    document.addEventListener(
      "click",
      (event) => {
        if (helpPanel.hidden) {
          return;
        }
        const target = event.target;
        const helpBtn = document.querySelector(`#${CONTROL_ID} .vrcfb-help-btn`);
        if (
          target instanceof Node &&
          !helpPanel.contains(target) &&
          !(helpBtn instanceof Node && helpBtn.contains(target))
        ) {
          helpPanel.hidden = true;
          if (helpBtn instanceof HTMLElement) {
            helpBtn.setAttribute("aria-expanded", "false");
          }
        }
      },
      true,
    );
  }

  let root: HTMLElement | undefined;
  const mount = (): void => {
    const toolbar = isLocationCovered(target) ? findBoardToolbar(document) : null;
    if (!toolbar) {
      root?.remove();
      helpPanel.hidden = true;
      root?.querySelector(".vrcfb-help-btn")?.setAttribute("aria-expanded", "false");
      return;
    }
    if (root?.parentElement === toolbar) return;

    const firstMount = !root;
    root ??= createControlRoot(
      storage,
      initial,
      target,
      onChange,
      onSearchRefresh,
      helpPanel,
    );
    const searchInput = findBoardSearchInput(document);
    const searchGroup = Array.from(toolbar.children).find((child) => child.contains(searchInput));
    if (searchGroup) searchGroup.after(root);
    else toolbar.append(root);
    // Closing an inline draft remounts this toolbar over a cached board list.
    // Facet restoration handles that transition without invalidating the list.
    if (firstMount && readActiveSearchQuery(target)) {
      target.setTimeout(() => onSearchRefresh(), 100);
    }
  };

  mount();
  const observer = new MutationObserver(mount);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
  onRouteChange(target, mount);
  onCoverageChange(mount);
}
