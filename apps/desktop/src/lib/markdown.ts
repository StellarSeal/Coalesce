// Markdown rendering policy: one renderer config for live and final text.

/** URL protocol allowlist for rendered markdown. http(s) + mailto pass;
 * protocol-less (relative, anchors, queries) pass; everything else
 * (javascript:, data:, vscript:, …) is dropped to an empty string. */
export const safeUrl = (url: string): string => {
  const u = url.trim();
  if (/^(https?:|mailto:)/i.test(u)) return u;
  return /^[a-z][a-z0-9+.-]*:/i.test(u) ? "" : u;
};
