// Post-session distillation (N1): a finished chat turn leaves durable, future-
// usable knowledge behind.
//
// Why this exists: an agent's chat history is compacted/scrubbed, so a session
// that diagnosed a crash loop or fixed a config left nothing an operator or a
// later session could consult. `server_memories` only filled when the model
// chose to call memory_write — voluntary, and usually skipped.
//
// Design constraints:
//   - Derive everything from durable rows (messages + session), never from
//     in-memory turn state: a stopped or crashed turn must distil the same way.
//   - Never invent. The note is assembled from executed tool calls and the
//     operator's own words, and says so when nothing was confirmed applied.
//   - Redact before persisting: a distilled note becomes prompt context for
//     every later session, so a leaked token would be re-injected forever.

import type { Db } from "../db";
import type { ChatMessage, ExecutionStatus } from "@coalesce/shared";
import { listMessages, listRunMessages, getSession } from "../db/queries";
import { TOOLS } from "../agent/tools";
import { MCP_TOOLS } from "../agent/mcp-catalog";
import { redact } from "../security/redact";

export { redact };

/** Strip MCP server prefixes (`coalesce__` / `coalesce_`) so CLI and native tools classify identically. */
function normalizeToolName(name: string): string {
  return name.replace(/^coalesce(?:__|_)([a-z0-9_]+)$/i, "$1");
}

/** Tool names the registry marks destructive — they change the server. */
const DESTRUCTIVE_TOOLS = new Set([
  ...TOOLS.filter((t) => t.destructive).map((t) => String((t.schema.function as { name?: string }).name ?? "")),
  ...MCP_TOOLS.filter((t) => t.destructive).map((t) => t.name),
]);

/** Anything that can leave durable knowledge behind, destructive or not. */
const EFFECTFUL_TOOLS = new Set([
  ...DESTRUCTIVE_TOOLS,
  "write_file",
  "send_command",
  "power",
  "docs_write",
  "memory_write",
]);

/** Tools whose whole point is learning something, even with no change applied. */
const INVESTIGATIVE_TOOLS = new Set([
  "read_logs",
  "read_file",
  "files_tree",
  "fetch_files",
  "read_local",
  ...MCP_TOOLS.filter((t) => !t.destructive && t.name !== "memory_write" && t.name !== "docs_write").map((t) => t.name),
]);

const MIN_OPERATOR_CHARS = 12;
const MAX_NOTE_CHARS = 2000;

interface ToolCallRecord {
  name: string;
  ok: boolean;
}

/** Parse the persisted tool-result envelope; tolerate older/shorter shapes. */
function toolResultOk(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { ok?: unknown };
    return parsed.ok !== false;
  } catch {
    return true;
  }
}

/**
 * Pair each assistant tool-call envelope with its tool result.
 * Matches by `tool_call_id` when present so out-of-order CLI results cannot
 * attribute success to the wrong tool; falls back to positional FIFO matching
 * only for legacy envelopes without call IDs.
 */
export function collectToolCalls(messages: ChatMessage[]): ToolCallRecord[] {
  const out: ToolCallRecord[] = [];
  const entries: { name: string; id?: string; consumed: boolean }[] = [];
  const byCallId = new Map<string, { name: string; id?: string; consumed: boolean }[]>();
  for (const m of messages) {
    if (m.role === "assistant") {
      try {
        const packed = JSON.parse(m.content) as { tool_calls?: { id?: string; function?: { name?: string } }[] };
        const calls = Array.isArray(packed?.tool_calls) ? packed.tool_calls : [];
        for (const c of calls) {
          const name = c?.function?.name;
          if (typeof name !== "string") continue;
          const id = typeof c.id === "string" && c.id ? c.id : undefined;
          const entry = { name, id, consumed: false };
          entries.push(entry);
          if (id) {
            const list = byCallId.get(id) ?? [];
            list.push(entry);
            byCallId.set(id, list);
          }
        }
      } catch {
        // Plain assistant prose, not an envelope.
      }
    } else if (m.role === "tool") {
      let callId: string | undefined;
      try {
        const parsed = JSON.parse(m.content) as { tool_call_id?: unknown };
        if (typeof parsed.tool_call_id === "string" && parsed.tool_call_id) {
          callId = parsed.tool_call_id;
        }
      } catch {
        // Legacy plain tool content — fall back to positional matching.
      }
      let matched: { name: string; consumed: boolean } | undefined;
      if (callId) {
        const list = byCallId.get(callId);
        matched = list?.find((e) => !e.consumed);
        // Never fall back to FIFO for an explicit tool_call_id (unknown or already consumed).
        if (!matched) continue;
      } else {
        matched = entries.find((e) => !e.consumed);
        if (!matched) continue;
      }
      matched.consumed = true;
      out.push({ name: matched.name, ok: toolResultOk(m.content) });
    }
  }
  return out;
}

/** The operator's original request, skipping injected compaction summaries. */
function operatorIntent(messages: ChatMessage[]): string {
  const first = messages.find(
    (m) => m.role === "user" && !m.content.trimStart().startsWith("# Conversation Summary")
  );
  return (first?.content ?? "").trim();
}

export interface DistilledNote {
  content: string;
  /** True when a server-changing call actually succeeded. */
  changed: boolean;
  /** What the audit log records; see turnStatus. */
  status: ExecutionStatus;
}

/**
 * The audit status for a finished turn. Stopped and failed turns say so even if
 * a change landed; the note text still lists what was applied.
 */
export function turnStatus(outcome: string, changed: boolean, attempted: boolean): ExecutionStatus {
  if (outcome === "interrupted") return "interrupted";
  if (outcome === "failed") return "failed";
  if (changed) return "success";
  return attempted ? "failed" : "investigated";
}

/**
 * Build the note for a finished turn, or null when there is nothing worth
 * keeping. Pure: takes durable rows, returns text — no writes, no provider.
 */
export function distillNote(messages: ChatMessage[], outcome: string): DistilledNote | null {
  const calls = collectToolCalls(messages).map((c) => ({ ...c, name: normalizeToolName(c.name) }));
  const intent = operatorIntent(messages);
  const effectful = calls.filter((c) => EFFECTFUL_TOOLS.has(c.name));
  const changed = effectful.some((c) => c.ok);
  const investigated = calls.some((c) => INVESTIGATIVE_TOOLS.has(c.name));

  // Worth keeping if something took effect, something was investigated, or a
  // change was attempted and failed — the last is the case a later session most
  // needs to know, so it is never silently dropped.
  if (!changed && !investigated && effectful.length === 0) return null;
  if (intent.length < MIN_OPERATOR_CHARS) return null;

  const names = (list: ToolCallRecord[]) => [...new Set(list.map((c) => c.name))];
  const applied = names(effectful.filter((c) => c.ok));
  // Unverified: the last successful server change has no read after it.
  const lastChange = calls.map((c, i) => (c.ok && DESTRUCTIVE_TOOLS.has(c.name) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  const unverified = lastChange >= 0 && !calls.slice(lastChange + 1).some((c) => c.ok && INVESTIGATIVE_TOOLS.has(c.name));
  const inspected = names(calls.filter((c) => INVESTIGATIVE_TOOLS.has(c.name)));
  const failed = names(calls.filter((c) => !c.ok));

  const lines = [`Outcome: ${outcome}`, `Operator asked: ${intent.slice(0, 400)}`];
  if (applied.length) lines.push(`Server changes applied${unverified ? " (unverified: nothing was read after the change)" : ""}: ${applied.join(", ")}`);
  if (inspected.length) lines.push(`Inspected with: ${inspected.join(", ")}`);
  if (failed.length) lines.push(`Calls that failed: ${failed.join(", ")}`);
  // Explicit rather than implied: an attempted-but-unconfirmed change must not
  // read as a completed fix for the next session.
  if (effectful.length && !changed) lines.push("No change was confirmed as applied.");

  return {
    content: redact(lines.join("\n")).slice(0, MAX_NOTE_CHARS),
    changed,
    status: turnStatus(outcome, changed, effectful.length > 0),
  };
}

export interface DistillDeps {
  db: Db;
  sessionId: string;
  /** Scope distillation to messages produced by this specific run when provided. */
  runId?: string;
  /** How the turn ended, recorded in the note (succeeded | interrupted | ...). */
  outcome: string;
}

/**
 * Persist the distilled note and an execution-log audit row for a finished turn.
 * Returns the note, or null when the turn was not worth remembering.
 *
 * Callers invoke this once per run: `chat_runs` is the durable record that a
 * turn ended, so a replayed run does not double-write.
 */
export function distillSession({ db, sessionId, runId, outcome }: DistillDeps): DistilledNote | null {
  const session = getSession(db, sessionId);
  if (!session) return null;
  // Prefer run-scoped visible rows so multi-turn sessions don't re-distill earlier turns.
  const messages = runId ? listRunMessages(db, sessionId, runId, true) : listMessages(db, sessionId, true);
  const note = distillNote(messages, outcome);
  if (!note) return null;

  const now = new Date().toISOString();
  db.query(
    "INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES (?, ?, ?, ?)"
  ).run(session.serverUuid, "session", note.content, now);
  // Chats previously wrote nothing here at all; this is the durable audit trail.
  db.query(
    "INSERT INTO execution_logs (server_uuid, task, summary, status, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(
    session.serverUuid,
    `chat: ${session.title}`,
    note.content.slice(0, 4000),
    note.status,
    now
  );
  return note;
}
