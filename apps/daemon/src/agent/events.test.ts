// Event identity: every emission is stamped with a monotonic sequence number
// and wall-clock time; tool events carry the provider tool call id; turn
// boundaries carry the durable run id.

import { test, expect } from "bun:test";
import { onAgentEvent, emitAgentEvent, replaySince } from "./events";
import { runToolLoop } from "./loop";

test("events are stamped with unique monotonic seq, timestamp, identity fields", () => {
  const seen: Record<string, unknown>[] = [];
  const un = onAgentEvent((e) => seen.push(e as unknown as Record<string, unknown>));
  try {
    emitAgentEvent({ type: "agent:task_start", taskId: "s1", serverUuid: "u", prompt: "p", runId: "r1" });
    emitAgentEvent({ type: "agent:tool", taskId: "s1", tool: "read_file", argsPreview: "{}", toolCallId: "call-1" });
    emitAgentEvent({ type: "agent:tool_result", taskId: "s1", tool: "read_file", ok: true, toolCallId: "call-1" });
    emitAgentEvent({ type: "agent:done", taskId: "s1", summary: "x", runId: "r1" });
  } finally {
    un();
  }
  expect(seen).toHaveLength(4);
  const seqs = seen.map((e) => e.seq as number);
  expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
  expect(new Set(seqs).size).toBe(4);
  for (const e of seen) expect(isNaN(Date.parse(e.ts as string))).toBe(false);
  expect(seen[0].runId).toBe("r1");
  expect(seen[1].toolCallId).toBe("call-1");
  expect(seen[2].toolCallId).toBe("call-1");
  expect(seen[3].runId).toBe("r1");
});

test("loop tool events carry the provider tool call id", async () => {
  const seen: Record<string, unknown>[] = [];
  const un = onAgentEvent((e) => seen.push(e as unknown as Record<string, unknown>));
  try {
    let n = 0;
    const provider = {
      chat: async () =>
        ++n === 1
          ? { role: "assistant", content: null, tool_calls: [{ id: "call-9", function: { name: "read_file", arguments: "{}" } }] }
          : { role: "assistant", content: "done" },
    } as never;
    const ctx = { uuid: "u", client: { readFile: async () => "x" } } as never;
    await runToolLoop(provider, ctx, [{ role: "user", content: "q" }], 12, "task-1");
    const tool = seen.find((e) => e.type === "agent:tool");
    const result = seen.find((e) => e.type === "agent:tool_result");
    expect(tool?.toolCallId).toBe("call-9");
    expect(result?.toolCallId).toBe("call-9");
  } finally {
    un();
  }
});

test("replay buffer is bounded and keeps the newest events", () => {
  let maxSeq = 0;
  const un = onAgentEvent((e) => {
    maxSeq = e.seq;
  });
  try {
    for (let i = 0; i < 300; i++) emitAgentEvent({ type: "agent:status", taskId: "bulk", status: "x" });
  } finally {
    un();
  }
  const buf = replaySince(0);
  expect(buf.length).toBe(256);
  expect(buf[buf.length - 1].seq).toBe(maxSeq);
  expect(buf[0].seq).toBe(maxSeq - 255);
  // watermark filter: only events strictly after it
  expect(replaySince(maxSeq - 3).map((e) => e.seq)).toEqual([maxSeq - 2, maxSeq - 1, maxSeq]);
  // stale watermark (>= current seq, e.g. from a previous daemon process) → full buffer
  expect(replaySince(maxSeq + 1000).length).toBe(256);
});
