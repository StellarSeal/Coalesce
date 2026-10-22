// Agent event bus: typed events → subscribers (IPC WS /agent channel). Live mirroring.
// Events are notifications — the persisted transcript/run state is canonical.

export type AgentEvent =
  | { type: "agent:task_start"; taskId: string; serverUuid: string; prompt: string; runId?: string }
  | { type: "agent:iteration"; taskId: string; n: number }
  | { type: "agent:tool"; taskId: string; tool: string; argsPreview: string; toolCallId?: string }
  | { type: "agent:tool_result"; taskId: string; tool: string; ok: boolean; toolCallId?: string }
  | { type: "agent:status"; taskId: string; status: string }
  | { type: "agent:done"; taskId: string; summary: string; runId?: string };

/** Stamped event: sequence + wall-clock time added at emission. */
export type StampedEvent = AgentEvent & { seq: number; ts: string };

type Listener = (e: StampedEvent) => void;

const listeners = new Set<Listener>();

// Monotonic per-process sequence — lets clients dedupe/order after reconnect.
let seq = 0;

export function onAgentEvent(cb: Listener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function emitAgentEvent(e: AgentEvent): void {
  const stamped: StampedEvent = { ...e, seq: ++seq, ts: new Date().toISOString() };
  for (const cb of listeners) cb(stamped);
}
