const STYLE_ID = "vrcfb-theme";

export function ensureBridgeTheme(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
:root {
  --vrcfb-surface: var(--color-background, Canvas);
  --vrcfb-raised: var(--color-card, var(--vrcfb-surface));
  --vrcfb-text: var(--color-foreground, CanvasText);
  --vrcfb-muted: var(--color-secondary-foreground, CanvasText);
  --vrcfb-border: var(--color-border, GrayText);
  --vrcfb-control-border: color-mix(in srgb, var(--vrcfb-border) 84%, var(--vrcfb-muted));
  --vrcfb-accent: var(--color-primary-hc, LinkText);
  --vrcfb-selected: color-mix(in srgb, var(--vrcfb-accent) 10%, var(--vrcfb-raised));
  --vrcfb-hover: var(--color-accent, color-mix(in srgb, var(--vrcfb-text) 7%, var(--vrcfb-raised)));
}
`;
  doc.documentElement.appendChild(style);
}
