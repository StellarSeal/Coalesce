export interface ClientPrefs {
  fontFamily: string;
  fontSize: number;
  accent: string;
  bg: string;
}

export const DEFAULT_PREFS: ClientPrefs = {
  fontFamily: "JetBrains Mono",
  fontSize: 13,
  accent: "#A17AFF",
  bg: "#0a0a0a",
};

export const PREFS_KEY = "coalesce.prefs";

export function loadPrefs(): ClientPrefs {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** Apply prefs as CSS custom properties — the stylesheet already reads these vars. */
export function applyPrefs(p: ClientPrefs) {
  const s = document.documentElement.style;
  s.setProperty("--font-mono", `"${p.fontFamily.replace(/"/g, "")}", ui-monospace, Consolas, monospace`);
  s.setProperty("--accent", p.accent);
  s.setProperty("--accent-muted", `${p.accent}26`);
  s.setProperty("--bg-app", p.bg);
  document.body.style.fontSize = `${p.fontSize}px`;
}
