export const THEMES = [
  { id: "neon", label: "MT3K Neón" },
  { id: "graphite", label: "Graphite" },
  { id: "navy", label: "MT3K Navy" },
] as const;

export type ThemeId = typeof THEMES[number]["id"];
export const THEME_KEY = "mt3k-theme";

export function isThemeId(value: unknown): value is ThemeId {
  return THEMES.some(({ id }) => id === value);
}

export function resolveTheme(search: string, stored: string | null): ThemeId {
  const params = new URLSearchParams(search);
  const override = params.get("theme");
  if (params.get("embed") === "1" && isThemeId(override)) return override;
  return isThemeId(stored) ? stored : "neon";
}

export function selectTheme(id: ThemeId) {
  document.documentElement.dataset.theme = id;
  try { localStorage.setItem(THEME_KEY, id); } catch { /* storage may be disabled */ }
  syncThemeColor();
}

export function syncThemeColor() {
  const color = getComputedStyle(document.documentElement).getPropertyValue("--theme-color").trim();
  if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
}
