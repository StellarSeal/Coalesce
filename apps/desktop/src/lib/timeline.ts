// Tool timeline model: decode persisted chat history into renderable items.
// One card per composite call identity (assistant envelope + provider call id);
// tool results are matched within the envelope they follow, never globally.
// Pure data module — no React, no imports (keeps it runnable under bun test).

export interface ToolCallView {
  key: string;
  /** Provider tool_call id; null for malformed/legacy entries without one. */
  callId: string | null;
  name: string;
  /** Raw JSON arguments string — redact/redactArgs for display copies only. */
  args: string;
  result: string | null;
  /** Outcome as known at execution time; null = unknown (never invented). */
  ok: boolean | null;
  /** Only set when unambiguous (single-call envelope): result createdAt − envelope createdAt. */
  durationMs: number | null;
}

export interface OrphanResultView {
  key: string;
  content: string;
}

export type TimelineItem =
  | { kind: "user"; key: string; content: string }
  | { kind: "assistant"; key: string; text: string; summary: boolean; calls: ToolCallView[]; orphanResults: OrphanResultView[] }
  | { kind: "orphan-tool"; key: string; content: string };

interface MinimalMessage {
  id: number | string;
  role: string;
  content: string;
  createdAt?: string;
}

interface ParsedToolMessage {
  callId: string | null;
  content: string;
  ok: boolean | null;
}

/** Persisted assistant envelope: {"text": ..., "tool_calls": [...]}. Legacy
 * rows are raw plain text — parseEnvelope returns null for those. */
export function parseEnvelope(content: string): { text: string; calls: { callId: string | null; name: string; args: string }[] } | null {
  try {
    const p = JSON.parse(content) as { text?: unknown; tool_calls?: unknown };
    if (p === null || typeof p !== "object" || !("text" in p) && !("tool_calls" in p)) return null;
    const raw = Array.isArray(p.tool_calls) ? p.tool_calls : [];
    const calls = raw.map((tc) => {
      const fn = (tc as { function?: { name?: unknown; arguments?: unknown } }).function;
      const id = (tc as { id?: unknown }).id;
      return {
        callId: typeof id === "string" ? id : null,
        name: typeof fn?.name === "string" && fn.name ? fn.name : "tool",
        args: typeof fn?.arguments === "string" ? fn.arguments : "",
      };
    });
    return { text: typeof p.text === "string" ? p.text : "", calls };
  } catch {
    return null;
  }
}

/** Persisted tool message: {"tool_call_id": ..., "content": ..., "ok": ...}.
 * Legacy rows are the raw result string — callId/ok stay null (unknown). */
export function parseToolMessage(content: string): ParsedToolMessage {
  try {
    const p = JSON.parse(content) as { tool_call_id?: unknown; content?: unknown; ok?: unknown };
    if (p !== null && typeof p === "object" && "content" in p) {
      return {
        callId: typeof p.tool_call_id === "string" ? p.tool_call_id : null,
        content: String(p.content ?? ""),
        ok: typeof p.ok === "boolean" ? p.ok : null,
      };
    }
  } catch {
    // raw legacy result string
  }
  return { callId: null, content, ok: null };
}

/** Display copy of tool arguments: secret-ish values masked (nested objects and
 * arrays included), size bounded. The executable arguments are untouched —
 * UI redaction only, not data security. */
export function redactArgs(args: string, limit = 200): string {
  try {
    const p = JSON.parse(args);
    if (p === null || typeof p !== "object") return truncate(args, limit);
    const SECRET_KEY = /(?:key|token|secret|password|credential)/i;
    const mask = (v: unknown): void => {
      if (v === null || typeof v !== "object") return;
      if (Array.isArray(v)) {
        for (const el of v) mask(el);
        return;
      }
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) {
        const val = o[k];
        if (SECRET_KEY.test(k) && val !== null && val !== undefined && typeof val !== "object") {
          o[k] = "\u2022\u2022\u2022";
        } else {
          mask(val);
        }
      }
    };
    mask(p);
    return truncate(JSON.stringify(p), limit);
  } catch {
    return truncate(args, limit);
  }
}

export function truncate(s: string, limit: number): string {
  return s.length <= limit ? s : s.slice(0, limit) + "\u2026 (truncated)";
}

/** Decode a message list into timeline items, preserving text/tool order.
 * Tool messages are consumed by the envelope they follow; unmatched ones
 * surface as orphan results (legacy/malformed records render safely). */
export function buildTimeline(messages: MinimalMessage[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.role === "user") {
      items.push({ kind: "user", key: `u-${m.id}`, content: m.content });
      i += 1;
      continue;
    }
    if (m.role === "assistant") {
      const env = parseEnvelope(m.content);
      // Following consecutive tool messages belong to this envelope.
      const tools: { msg: MinimalMessage; parsed: ParsedToolMessage }[] = [];
      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool") {
        tools.push({ msg: messages[j], parsed: parseToolMessage(messages[j].content) });
        j += 1;
      }
      if (!env) {
        // Legacy raw assistant text — no calls to match; following tools orphan.
        items.push({ kind: "assistant", key: `a-${m.id}`, text: m.content, summary: m.content.startsWith("# Conversation Summary"), calls: [], orphanResults: tools.map(({ msg, parsed }) => ({ key: `t-${msg.id}`, content: parsed.content })) });
        i = j;
        continue;
      }
      const calls: ToolCallView[] = env.calls.map((c, idx) => ({
        key: `a-${m.id}-${idx}-${c.callId ?? c.name}`,
        callId: c.callId,
        name: c.name,
        args: c.args,
        result: null,
        ok: null,
        durationMs: null,
      }));
      const orphanResults: OrphanResultView[] = [];
      for (const { msg, parsed } of tools) {
        // Match within this envelope only, in order (repeated ids stay deterministic).
        const call = parsed.callId === null ? null : calls.find((c) => c.callId === parsed.callId && c.result === null);
        if (call) {
          call.result = parsed.content;
          call.ok = parsed.ok;
          if (calls.length === 1 && msg.createdAt) {
            const start = Date.parse(m.createdAt ?? "");
            const end = Date.parse(msg.createdAt);
            if (!isNaN(start) && !isNaN(end) && end >= start) call.durationMs = end - start;
          }
        } else {
          orphanResults.push({ key: `t-${msg.id}`, content: parsed.content });
        }
      }
      items.push({ kind: "assistant", key: `a-${m.id}`, text: env.text, summary: env.text.startsWith("# Conversation Summary"), calls, orphanResults });
      i = j;
      continue;
    }
    if (m.role === "tool") {
      // Leading tool message with no envelope ahead of it.
      const parsed = parseToolMessage(m.content);
      items.push({ kind: "orphan-tool", key: `t-${m.id}`, content: parsed.content });
      i += 1;
      continue;
    }
    // Unknown role (system rows are not sent over IPC) — skip defensively.
    i += 1;
  }

  // Merge consecutive assistant tool-step rows + final reply of the same turn
  // into a single assistant timeline item with one combined ToolHistory.
  const merged: TimelineItem[] = [];
  for (const curr of items) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.kind === "assistant" &&
      !prev.summary &&
      prev.calls.length > 0 &&
      curr.kind === "assistant" &&
      !curr.summary
    ) {
      prev.calls = [...prev.calls, ...curr.calls];
      prev.orphanResults = [...prev.orphanResults, ...curr.orphanResults];
      if (curr.text) prev.text = curr.text;
      continue;
    }
    merged.push(curr);
  }
  return merged;
}

interface LiveToolEvent {
  type: string;
  tool?: string;
  argsPreview?: string;
  ok?: boolean;
  toolCallId?: string;
  ts?: string;
}

/** Live tool history for a running turn from agent:tool / agent:tool_result
 * events. Results pair by toolCallId, else the latest open call of that tool. */
export function liveToolCalls(events: LiveToolEvent[]): ToolCallView[] {
  const calls: (ToolCallView & { startTs?: string })[] = [];
  events.forEach((e, i) => {
    if (e.type === "agent:tool") {
      calls.push({
        key: e.toolCallId ?? `live-${i}`,
        callId: e.toolCallId ?? null,
        name: e.tool ?? "tool",
        args: e.argsPreview ?? "",
        result: null,
        ok: null,
        durationMs: null,
        startTs: e.ts,
      });
    } else if (e.type === "agent:tool_result") {
      const c = e.toolCallId
        ? calls.find((x) => x.callId === e.toolCallId)
        : [...calls].reverse().find((x) => x.ok === null && x.name === e.tool);
      if (!c) return;
      c.ok = e.ok ?? null;
      if (c.startTs && e.ts) c.durationMs = Math.max(0, Date.parse(e.ts) - Date.parse(c.startTs));
    }
  });
  return calls.map(({ startTs: _s, ...c }) => c);
}
