import { GATEWAY_ORIGIN } from "./config";
import { isLocationCovered, onRouteChange } from "./coverage";

const ATTRIBUTION_CLASS = "vrcfb-attribution";
const CANNY_ATTRIBUTION_SELECTOR = ".cannyAttribution";

/**
 * Adds a "Search by …" line next to Canny's "Powered by Canny" footer that
 * links to our gateway home page, reusing Canny's `.attribution` styling.
 */
export function installAttribution(target: Window & typeof globalThis): void {
  const mount = (): void => {
    const doc = target.document;
    if (!isLocationCovered(target)) {
      doc.querySelectorAll(`.${ATTRIBUTION_CLASS}`).forEach((line) => line.remove());
      return;
    }

    for (const container of doc.querySelectorAll(CANNY_ATTRIBUTION_SELECTOR)) {
      if (container.querySelector(`.${ATTRIBUTION_CLASS}`)) continue;
      const line = doc.createElement("div");
      line.className = `firstLine ${ATTRIBUTION_CLASS}`;
      const link = doc.createElement("a");
      link.className = "attribution";
      link.href = GATEWAY_ORIGIN;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = "Search by Hackebein";
      line.appendChild(link);
      container.appendChild(line);
    }
  };

  mount();

  const observer = new MutationObserver(mount);
  observer.observe(target.document.documentElement, {
    childList: true,
    subtree: true,
  });
  onRouteChange(target, mount);
}
