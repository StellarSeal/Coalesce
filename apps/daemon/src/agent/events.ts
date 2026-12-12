// Agent event bus: typed events → subscribers (IPC WS /agent channel). Live mirroring.
// Events are notifications — the persisted transcript/run state is canonical.

export type AgentEvent =
  | { type: "agent:task_start"; taskId: string; sessionId?: string; serverUuid: string; serverId?: string; prompt: string; runId?: string }
  | { type: "agent:iteration"; taskId: string; n: number }
  | { type: "agent:thought"; taskId: string; text: string }
  | { type: "agent:text_delta"; taskId: string; text: string }
  | { type: "agent:tool"; taskId: string; tool: string; argsPreview: string; toolCallId?: string }
  | { type: "agent:tool_result"; taskId: string; tool: string; ok: boolean; toolCallId?: string }
  | { type: "agent:status"; taskId: string; status: string }
  | { type: "agent:done"; taskId: string; sessionId?: string; serverId?: string; summary: string; runId?: string }
  | { type: "agent:usage"; taskId: string; contextTokens: number; limit: number }
  | { type: "agent:approval_request"; taskId: string; sessionId?: string; approvalId: string; serverUuid: string; serverId?: string; runId: string; tool: string; argsPreview: string; args?: unknown }
  | { type: "agent:approval_resolved"; taskId: string; sessionId?: string; runId?: string; approvalId: string; approved: boolean };

/** Stamped event: sequence + wall-clock time added at emission. */
export type StampedEvent = AgentEvent & { seq: number; ts: string };

type Listener = (e: StampedEvent) => void;

const listeners = new Set<Listener>();

// Monotonic per-process sequence — lets clients dedupe/order after reconnect.
let seq = 0;

/** Process identity for the attach ack: a client seeing a new epoch knows the
 * daemon restarted, its watermark is stale, and canonical state must be refetched. */
export const eventEpoch = Date.now();

// Bounded replay buffer: a reconnecting client resumes from its watermark
// (last seen seq) instead of losing the turn's live events. Overflow drops the
// oldest events — the client refetches canonical state on reconnect anyway.
const BUFFER_LIMIT = 256;
const buffer: StampedEvent[] = [];

export function onAgentEvent(cb: Listener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function emitAgentEvent(e: AgentEvent): void {
  const stamped: StampedEvent = { ...e, seq: ++seq, ts: new Date().toISOString() };
  // Live-only: text deltas are ephemeral partials — canonical text arrives via
  // persisted messages. Exempt from the replay buffer so a long stream cannot
  // evict durable events (task/tool) from the 256 bound.
  if (stamped.type !== "agent:text_delta") {
    buffer.push(stamped);
    if (buffer.length > BUFFER_LIMIT) buffer.shift();
  }
  for (const cb of listeners) cb(stamped);
}

/** Buffered events after a watermark, for WS resume. A watermark at/ahead of
 * the current seq means the client knew a previous daemon process — replay the
 * whole buffer so the fresh sequence space is not silently skipped. */
export function replaySince(watermark: number): StampedEvent[] {
  const from = watermark >= seq ? 0 : watermark;
  return buffer.filter((e) => e.seq > from);
}
