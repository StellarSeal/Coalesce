// Streaming: the loop surfaces provider text deltas as live events (coalesced
// + final flush), and deltas stay out of the bounded replay buffer.

import { test, expect } from "bun:test";
import { onAgentEvent, emitAgentEvent, replaySince } from "./events";
import { runToolLoop } from "./loop";

type Seen = Record<string, unknown>[];

function collect(): { seen: Seen; un: () => void } {
  const seen: Seen = [];
  const un = onAgentEvent((e) => seen.push(e as unknown as Record<string, unknown>));
  return { seen, un };
}

test("loop emits coalesced text deltas and a final flush", async () => {
  const { seen, un } = collect();
  try {
    const provider = {
      chat: async (_m: unknown, _t: unknown, onDelta?: (t: string) => void) => {
        onDelta?.("He");
        onDelta?.("Hello"); // within the 150ms window — coalesced away
        return { role: "assistant", content: "Hello" };
      },
    } as never;
    const ctx = { uuid: "u", client: {} } as never;
    const { finalContent } = await runToolLoop(provider, ctx, [{ role: "user", content: "q" }], 12, "task-1");
    expect(finalContent).toBe("Hello");
    const deltas = seen.filter((e) => e.type === "agent:text_delta");
    expect(deltas.map((e) => e.text)).toEqual(["He", "Hello"]); // first + flush, middle coalesced
    expect(deltas.every((e) => e.taskId === "task-1")).toBe(true);
  } finally {
    un();
  }
});

test("no taskId means no stream events at all", async () => {
  const { seen, un } = collect();
  try {
    const provider = {
      chat: async (_m: unknown, _t: unknown, onDelta?: (t: string) => void) => {
        onDelta?.("ignored");
        return { role: "assistant", content: "done" };
      },
    } as never;
    const ctx = { uuid: "u", client: {} } as never;
    await runToolLoop(provider, ctx, [{ role: "user", content: "q" }], 12);
    expect(seen).toHaveLength(0);
  } finally {
    un();
  }
});

test("text deltas are live-only — never enter the replay buffer", () => {
  const { seen, un } = collect();
  try {
    emitAgentEvent({ type: "agent:task_start", taskId: "s", serverUuid: "u", prompt: "p" });
    emitAgentEvent({ type: "agent:text_delta", taskId: "s", text: "partial" });
    emitAgentEvent({ type: "agent:status", taskId: "s", status: "x" });
  } finally {
    un();
  }
  // The buffer is process-global (other test files fill it) — resume strictly
  // after this test's own watermark instead of from 0.
  const startSeq = seen[0].seq as number;
  const types = replaySince(startSeq - 1).map((e) => e.type);
  expect(types).toEqual(["agent:task_start", "agent:status"]);
});
