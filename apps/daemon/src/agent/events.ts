// Agent event bus: typed events → subscribers (IPC WS /agent channel). Live mirroring.

export type AgentEvent =
  | { type: "agent:task_start"; taskId: string; serverUuid: string; prompt: string }
  | { type: "agent:iteration"; taskId: string; n: number }
  | { type: "agent:tool"; taskId: string; tool: string; argsPreview: string }
  | { type: "agent:tool_result"; taskId: string; tool: string; ok: boolean }
  | { type: "agent:status"; taskId: string; status: string }
  | { type: "agent:done"; taskId: string; summary: string };

type Listener = (e: AgentEvent) => void;

const listeners = new Set<Listener>();

export function onAgentEvent(cb: Listener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function emitAgentEvent(e: AgentEvent): void {
  for (const cb of listeners) cb(e);
}
