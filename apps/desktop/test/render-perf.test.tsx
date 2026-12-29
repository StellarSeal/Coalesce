import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, Profiler, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ChatMessage } from "@coalesce/shared";
import {
  EMPTY_SESSION_LIVE_STATE,
  applyAgentEvent,
  clearSessionTurnState,
} from "../src/lib/sessionState";
import {
  agentEventStore,
  createDeltaBatcher,
  createRingStore,
  daemonLogStore,
  useSessionTurnEvents,
} from "../src/lib/streamStore";

const dom = new Window();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  HTMLElement: dom.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { Transcript } = await import("../src/components/Transcript");
const { Composer } = await import("../src/components/Composer");

describe("render performance invariants", () => {
  test("sessionState bails out with identical references on no-op transitions", () => {
    const emptyCleared = clearSessionTurnState(EMPTY_SESSION_LIVE_STATE, "sess-1");
    expect(emptyCleared).toBe(EMPTY_SESSION_LIVE_STATE);

    const started = applyAgentEvent(EMPTY_SESSION_LIVE_STATE, {
      type: "agent:task_start",
      taskId: "sess-1",
      prompt: "test",
    });
    expect(started).toBe(EMPTY_SESSION_LIVE_STATE);

    const delta1 = applyAgentEvent(EMPTY_SESSION_LIVE_STATE, {
      type: "agent:text_delta",
      taskId: "sess-1",
      text: "hello",
    });
    const delta2 = applyAgentEvent(delta1, {
      type: "agent:text_delta",
      taskId: "sess-1",
      text: "hello",
    });
    expect(delta2).toBe(delta1);

    const done1 = applyAgentEvent(delta1, { type: "agent:done", taskId: "sess-1" });
    const done2 = applyAgentEvent(done1, { type: "agent:done", taskId: "sess-1" });
    expect(done2).toBe(done1);
  });

  test("createRingStore coalesces burst notifications into a single frame emit", async () => {
    const store = createRingStore<string>(5);
    let notifications = 0;
    const unsub = store.subscribe(() => {
      notifications += 1;
    });

    for (let i = 0; i < 100; i++) {
      store.push(`line-${i}`);
    }
    store.flush();
    expect(notifications).toBe(1);
    expect(store.getSnapshot()).toEqual(["line-95", "line-96", "line-97", "line-98", "line-99"]);

    unsub();
  });

  test("ring capacity must be a positive integer", () => {
    for (const size of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => createRingStore(size)).toThrow(RangeError);
    }
  });

  test("a single-slot ring keeps only the latest item", () => {
    const store = createRingStore<number>(1);
    for (let i = 0; i < 100; i++) store.push(i);
    expect(store.getSnapshot()).toEqual([99]);
  });

  test("ring snapshots stay ordered and immutable across wraps and clears", () => {
    const store = createRingStore<number>(3);
    for (let i = 1; i <= 4; i++) store.push(i);
    const previous = store.getSnapshot();
    expect(store.getSnapshot()).toBe(previous);
    for (let i = 5; i <= 8; i++) store.push(i);
    expect(store.getSnapshot()).toEqual([6, 7, 8]);
    store.clear();
    expect(store.getSnapshot()).toEqual([]);
    store.push(10);
    expect(store.getSnapshot()).toEqual([10]);
    expect(previous).toEqual([2, 3, 4]);
  });

  test("the last unsubscribe cancels the frame before a new subscriber joins", () => {
    const store = createRingStore<number>(2);
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {});
    store.push(1);
    unsubscribe();
    const stop = store.subscribe(() => { notifications += 1; });
    store.flush();
    expect(notifications).toBe(0);
    expect(store.getSnapshot()).toEqual([1]);
    store.push(2);
    store.flush();
    expect(notifications).toBe(1);
    stop();
  });

  test("createDeltaBatcher coalesces text_delta while preserving thought order", () => {
    const flushed: string[] = [];
    const batcher = createDeltaBatcher((batch) => {
      for (const ev of batch) flushed.push(`${ev.type}:${ev.text}`);
    });

    for (let i = 1; i <= 50; i++) {
      batcher.enqueue({ type: "agent:text_delta", taskId: "s1", text: `chunk-${i}` });
    }
    batcher.enqueue({ type: "agent:thought", taskId: "s1", text: "note-1" });
    for (let i = 1; i <= 10; i++) {
      batcher.enqueue({ type: "agent:text_delta", taskId: "s1", text: `after-${i}` });
    }

    const drained = batcher.drain();
    expect(drained).toHaveLength(3);
    expect(drained.map((e) => `${e.type}:${e.text}`)).toEqual([
      "agent:text_delta:chunk-50",
      "agent:thought:note-1",
      "agent:text_delta:after-10",
    ]);
    batcher.cancel();
    expect(flushed).toHaveLength(0);
  });

  test("useSessionTurnEvents skips updates for idle and background sessions", async () => {
    agentEventStore.clear();
    daemonLogStore.clear();

    const container = document.createElement("div");
    const root = createRoot(container);
    let renders = 0;

    function Probe({ sessionId, busy }: { sessionId: string | null; busy: boolean }) {
      renders += 1;
      const snap = useSessionTurnEvents(sessionId, busy);
      return <span>{snap.liveCalls.length}</span>;
    }

    try {
      await act(async () => {
        root.render(<Probe sessionId="sess-1" busy={false} />);
      });
      const afterMount = renders;

      // Background session events + daemon logs while idle -> 0 extra renders.
      await act(async () => {
        for (let i = 0; i < 20; i++) {
          agentEventStore.push({ type: "agent:tool", taskId: "other-session", tool: "read" });
          daemonLogStore.push(`log-${i}`);
        }
        agentEventStore.flush();
        daemonLogStore.flush();
      });
      expect(renders).toBe(afterMount);

      // Even while busy on sess-1, events for other-session -> 0 extra renders.
      await act(async () => {
        root.render(<Probe sessionId="sess-1" busy={true} />);
      });
      const afterBusy = renders;
      await act(async () => {
        for (let i = 0; i < 10; i++) {
          agentEventStore.push({ type: "agent:tool", taskId: "other-session", tool: "read" });
        }
        agentEventStore.flush();
      });
      expect(renders).toBe(afterBusy);
    } finally {
      agentEventStore.clear();
      daemonLogStore.clear();
      await act(async () => root.unmount());
    }
  });

  test("Transcript skips re-rendering when parent updates with unchanged props", async () => {
    const messages: ChatMessage[] = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      sessionId: "sess-1",
      role: i % 2 === 0 ? "user" : "assistant",
      content: i % 2 === 0 ? `Prompt ${i}` : `**Reply ${i}**\n\n\`\`\`ts\nconst v = ${i};\n\`\`\``,
      agentVisible: true,
      createdAt: "2026-01-01T00:00:00Z",
    }));

    const container = document.createElement("div");
    const root = createRoot(container);
    let transcriptUpdates = 0;
    let triggerParent!: () => void;

    const onRender = (_id: string, phase: string, actualDuration: number) => {
      // Memoized Transcript produces zero-work bailout (no DOM/child updates).
      if (phase === "update" && actualDuration > 0.5) transcriptUpdates += 1;
    };

    function Parent() {
      const [n, setN] = useState(0);
      triggerParent = () => setN((x: number) => x + 1);
      return (
        <div data-tick={n}>
          <Profiler id="Transcript" onRender={onRender}>
            <Transcript messages={messages} loading={false} />
          </Profiler>
        </div>
      );
    }

    try {
      await act(async () => {
        root.render(<Parent />);
      });
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          triggerParent();
        });
      }
      expect(transcriptUpdates).toBe(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("Composer renders once per keystroke without cascading draft-promotion effect", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    let updates = 0;
    const noop = () => {};
    const onSend = () => true;

    try {
      await act(async () => {
        root.render(
          <Profiler id="Composer" onRender={(_id, phase) => { if (phase === "update") updates += 1; }}>
            <Composer
              sessionKey="sess-1"
              onSend={onSend}
              onCompact={noop}
              onStop={noop}
              running={false}
              disabled={false}
              contextTokens={0}
            />
          </Profiler>
        );
      });

      const textarea = container.querySelector("textarea")!;
      const propsKey = Object.keys(textarea).find((k) => k.startsWith("__reactProps$"))!;
      const onChange = (textarea as unknown as Record<string, { onChange: (e: { target: { value: string } }) => void }>)[propsKey].onChange;

      updates = 0;
      for (let i = 1; i <= 20; i++) {
        await act(async () => {
          onChange({ target: { value: "a".repeat(i) } });
        });
      }
      expect(updates).toBe(20);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
