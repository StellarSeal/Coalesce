const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHORT_ID_RE = /^[0-9a-f]{8}$/;

/**
 * Check whether `requestedUuid` falls within `scopedUuid`.
 * Empty `scopedUuid` means unscoped mode (allows any server).
 * When scoped, allow only exact match or an unambiguous 8-hex short ID paired
 * with a full 36-char UUID sharing that exact `<short>-` prefix.
 */
export function matchesServerScope(scopedUuid: string, requestedUuid: string): boolean {
  const scope = scopedUuid.trim().toLowerCase();
  if (!scope) return true;
  const target = requestedUuid.trim().toLowerCase();
  if (!target) return false;
  if (scope === target) return true;
  if (SHORT_ID_RE.test(scope) && FULL_UUID_RE.test(target)) {
    return target.startsWith(`${scope}-`);
  }
  if (FULL_UUID_RE.test(scope) && SHORT_ID_RE.test(target)) {
    return scope.startsWith(`${target}-`);
  }
  return false;
}

/** Filter a Pterodactyl server list (raw array or `{ data: [...] }` envelope) to entries permitted by `scopedUuid`. */
export function filterScopedServers<T>(scopedUuid: string, servers: T[]): T[] {
  const scope = scopedUuid.trim();
  if (!scope) return servers;
  return servers.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const rec = entry as Record<string, unknown>;
    const attrs =
      rec.attributes && typeof rec.attributes === "object"
        ? (rec.attributes as Record<string, unknown>)
        : rec;
    const candidates = [attrs.uuid, attrs.identifier, rec.uuid, rec.identifier].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0
    );
    return candidates.some((id) => matchesServerScope(scope, id));
  });
}

/** Filter a `listServers()` response while preserving either array or `{ ...meta, data }` shape. */
export function filterServerListResponse(scopedUuid: string, response: unknown): unknown {
  if (!scopedUuid.trim()) return response;
  if (Array.isArray(response)) return filterScopedServers(scopedUuid, response);
  if (response && typeof response === "object" && Array.isArray((response as { data?: unknown }).data)) {
    const envelope = response as Record<string, unknown> & { data: unknown[] };
    return { ...envelope, data: filterScopedServers(scopedUuid, envelope.data) };
  }
  return response;
}
