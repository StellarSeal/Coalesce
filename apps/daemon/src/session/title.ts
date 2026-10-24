// Session auto-title from the first user message.

const DEFAULT_TITLES = new Set(["New chat", "New session", "Chat", "Investigation"]);

// ponytail: heuristic title, upgrade to LLM summary if poor
/** New title when the current one is a default, else null (never clobber a user rename). */
export function autoTitle(currentTitle: string, firstUserMsg: string): string | null {
  if (!DEFAULT_TITLES.has(currentTitle.trim())) return null;
  const line = (firstUserMsg.split(/\r?\n/).find((l) => l.trim()) ?? "").replace(/\s+/g, " ").trim();
  if (!line) return null;
  const chars = [...line]; // code points: never split a surrogate pair
  return chars.length > 60 ? chars.slice(0, 60).join("").trimEnd() + "…" : line;
}
