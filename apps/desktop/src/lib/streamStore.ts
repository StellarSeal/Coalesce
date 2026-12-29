import { useCallback, useSyncExternalStore } from "react";
import type { AgentEventPayload } from "./ipc";
import { liveToolCalls, type ToolCallView } from "./timeline";

export interface RingStore<T> {
  push: (item: T) => void;
  clear: () => void;
  flush: () => void;
  getSnapshot: () => readonly T[];
  subscribe: (listener: () => void) => () => void;
}

const scheduleFrame = (fn: () => void): (() => void) => {
  if (typeof globalThis.requestAnimationFrame === "function") {
    const id = globalThis.requestAnimationFrame(fn);
    return () => globalThis.cancelAnimationFrame?.(id);
  }
  let active = true;
  queueMicrotask(() => {
    if (active) fn();
  });
  return () => {
    active = false;
  };
};

/**
 * Bounded external ring-buffer store with frame-coalesced listener notifications.
 * Keeps high-frequency log/event streams out of root App React state.
 */
export function createRingStore<T>(maxSize = 300): RingStore<T> {
  if (!Number.isSafeInteger(maxSize) || maxSize < 1) throw new RangeError("Ring capacity must be a positive integer");
  const buffer: T[] = [];
  let oldest = 0;
  let snapshot: readonly T[] | null = [];
  let cancelScheduled: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    cancelScheduled = null;
    for (const listener of listeners) listener();
  };

  const cancelEmit = () => {
    cancelScheduled?.();
    cancelScheduled = null;
  };

  return {
    push(item: T) {
      if (buffer.length < maxSize) {
        buffer.push(item);
      } else {
        buffer[oldest] = item;
        oldest = (oldest + 1) % maxSize;
      }
      snapshot = null;
      if (!cancelScheduled && listeners.size > 0) cancelScheduled = scheduleFrame(emit);
    },
    clear() {
      if (buffer.length === 0) return;
      buffer.length = 0;
      oldest = 0;
      snapshot = [];
      cancelEmit();
      emit();
    },
    flush() {
      if (!cancelScheduled) return;
      cancelEmit();
      emit();
    },
    getSnapshot() {
      // Copy in chronological order only when read. React may still hold earlier snapshots.
      snapshot ??= oldest === 0 ? buffer.slice() : buffer.slice(oldest).concat(buffer.slice(0, oldest));
      return snapshot;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) cancelEmit();
      };
    },
  };
}

export const daemonLogStore = createRingStore<string>(300);
export const agentEventStore = createRingStore<AgentEventPayload>(300);

export function useDaemonLogs(): readonly string[] {
  return useSyncExternalStore(daemonLogStore.subscribe, daemonLogStore.getSnapshot, daemonLogStore.getSnapshot);
}

export function useDaemonLogCount(): number {
  const getCount = useCallback(() => daemonLogStore.getSnapshot().length, []);
  return useSyncExternalStore(daemonLogStore.subscribe, getCount, getCount);
}

export function useAgentEvents(): readonly AgentEventPayload[] {
  return useSyncExternalStore(agentEventStore.subscribe, agentEventStore.getSnapshot, agentEventStore.getSnapshot);
}

export function useAgentEventCount(): number {
  const getCount = useCallback(() => agentEventStore.getSnapshot().length, []);
  return useSyncExternalStore(agentEventStore.subscribe, getCount, getCount);
}

export interface SessionTurnSnapshot {
  activity: AgentEventPayload | null;
  liveCalls: readonly ToolCallView[];
  turnStartTs: string | null;
}

const EMPTY_LIVE_CALLS: readonly ToolCallView[] = [];
export const EMPTY_TURN_SNAPSHOT: SessionTurnSnapshot = {
  activity: null,
  liveCalls: EMPTY_LIVE_CALLS,
  turnStartTs: null,
};

/**
 * Subscribe only to events belonging to the active busy session.
 * Idle sessions and background-session event bursts return stable cached snapshots
 * so App never re-renders unnecessarily.
 */
export function useSessionTurnEvents(
  sessionId: string | null,
  activeBusy: boolean
): SessionTurnSnapshot {
  const getSnapshot = useCallback(
    (() => {
      let cachedSessionId: string | null = null;
      let cachedBusy = false;
      let cachedCount = -1;
      let cachedLastRef: AgentEventPayload | null = null;
      let cachedResult: SessionTurnSnapshot = EMPTY_TURN_SNAPSHOT;

      return (): SessionTurnSnapshot => {
        if (!sessionId || !activeBusy) {
          cachedSessionId = sessionId;
          cachedBusy = activeBusy;
          cachedCount = 0;
          cachedLastRef = null;
          cachedResult = EMPTY_TURN_SNAPSHOT;
          return EMPTY_TURN_SNAPSHOT;
        }
        const all = agentEventStore.getSnapshot();
        let count = 0;
        let last: AgentEventPayload | null = null;
        for (let i = 0; i < all.length; i++) {
          const ev = all[i];
          if (ev.taskId === sessionId) {
            count += 1;
            last = ev;
          }
        }
        if (
          cachedSessionId === sessionId &&
          cachedBusy === activeBusy &&
          cachedCount === count &&
          cachedLastRef === last
        ) {
          return cachedResult;
        }
        cachedSessionId = sessionId;
        cachedBusy = activeBusy;
        cachedCount = count;
        cachedLastRef = last;
        if (count === 0) {
          cachedResult = EMPTY_TURN_SNAPSHOT;
          return EMPTY_TURN_SNAPSHOT;
        }
        const sessionEvents = all.filter((e) => e.taskId === sessionId);
        let turnStart = -1;
        for (let i = sessionEvents.length - 1; i >= 0; i--) {
          if (sessionEvents[i].type === "agent:task_start") {
            turnStart = i;
            break;
          }
        }
        const liveCalls = liveToolCalls(sessionEvents.slice(Math.max(0, turnStart)));
        cachedResult = {
          activity: last,
          liveCalls,
          turnStartTs: turnStart >= 0 ? sessionEvents[turnStart]?.ts ?? null : null,
        };
        return cachedResult;
      };
    })(),
    [sessionId, activeBusy]
  );

  return useSyncExternalStore(agentEventStore.subscribe, getSnapshot, getSnapshot);
}

export interface DeltaBatcher {
  enqueue: (ev: AgentEventPayload) => void;
  drain: () => AgentEventPayload[];
  cancel: () => void;
}

/**
 * Coalesces high-frequency agent:text_delta bursts per animation frame while
 * preserving every agent:thought in order.
 */
export function createDeltaBatcher(onFlush: (batch: AgentEventPayload[]) => void): DeltaBatcher {
  let queue: AgentEventPayload[] = [];
  let latestDeltaIndex = new Map<string, number>();
  let scheduled = false;
  let cancelScheduled: (() => void) | null = null;

  const drain = (): AgentEventPayload[] => {
    if (cancelScheduled) {
      cancelScheduled();
      cancelScheduled = null;
    }
    scheduled = false;
    if (queue.length === 0) return [];
    const batch = queue;
    queue = [];
    latestDeltaIndex = new Map();
    return batch;
  };

  return {
    enqueue(ev: AgentEventPayload) {
      if (ev.type === "agent:text_delta" && ev.taskId) {
        const prevIdx = latestDeltaIndex.get(ev.taskId);
        if (prevIdx !== undefined) {
          queue[prevIdx] = ev;
        } else {
          latestDeltaIndex.set(ev.taskId, queue.length);
          queue.push(ev);
        }
      } else {
        // Thoughts reset the text_delta slot boundary so ordering stays exact.
        if (ev.type === "agent:thought" && ev.taskId) {
          latestDeltaIndex.delete(ev.taskId);
        }
        queue.push(ev);
      }
      if (!scheduled) {
        scheduled = true;
        cancelScheduled = scheduleFrame(() => {
          const batch = drain();
          if (batch.length > 0) onFlush(batch);
        });
      }
    },
    drain,
    cancel() {
      if (cancelScheduled) {
        cancelScheduled();
        cancelScheduled = null;
      }
      scheduled = false;
      queue = [];
      latestDeltaIndex = new Map();
    },
  };
}
