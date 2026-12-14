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

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function sanitizePrefs(raw: Partial<ClientPrefs>): ClientPrefs {
  const fontFamily =
    typeof raw.fontFamily === "string" && raw.fontFamily.trim()
      ? raw.fontFamily.replace(/["\\;\r\n]/g, "").trim().slice(0, 64) || DEFAULT_PREFS.fontFamily
      : DEFAULT_PREFS.fontFamily;
  const parsedSize = typeof raw.fontSize === "number" && Number.isFinite(raw.fontSize) ? raw.fontSize : DEFAULT_PREFS.fontSize;
  const fontSize = Math.min(22, Math.max(11, Math.round(parsedSize)));
  const accent = typeof raw.accent === "string" && HEX_COLOR_RE.test(raw.accent) ? raw.accent : DEFAULT_PREFS.accent;
  const bg = typeof raw.bg === "string" && HEX_COLOR_RE.test(raw.bg) ? raw.bg : DEFAULT_PREFS.bg;
  return { fontFamily, fontSize, accent, bg };
}

export function loadPrefs(): ClientPrefs {
  try {
    const parsed = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") as Partial<ClientPrefs>;
    return sanitizePrefs(parsed && typeof parsed === "object" ? parsed : {});
  } catch {
    return DEFAULT_PREFS;
  }
}

/** Apply validated prefs as CSS custom properties — the stylesheet already reads these vars. */
export function applyPrefs(p: ClientPrefs) {
  const safe = sanitizePrefs(p);
  const s = document.documentElement.style;
  s.setProperty("--font-mono", `"${safe.fontFamily}", ui-monospace, Consolas, monospace`);
  s.setProperty("--accent", safe.accent);
  s.setProperty("--accent-muted", `${safe.accent}26`);
  s.setProperty("--bg-app", safe.bg);
  document.body.style.fontSize = `${safe.fontSize}px`;
}
