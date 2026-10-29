import { describe, expect, test } from "bun:test";
import { runToolLoop, type LoopMessage } from "../src/agent/loop";
import type { Provider } from "../src/agent/provider";
import type { ToolCtx } from "../src/agent/tools";

/** Minimal provider double: replays scripted replies and honours the signal. */
function stubProvider(replies: unknown[], onChat?: () => void): Provider {
  let i = 0;
  return {
    chat: async (_messages: unknown, _tools: unknown, _onDelta: unknown, signal?: AbortSignal) => {
      onChat?.();
      if (signal?.aborted) throw new Error("stopped by operator");
      return replies[Math.min(i++, replies.length - 1)] as never;
    },
    usage: () => undefined,
  } as unknown as Provider;
}

const assistant = (content: string, toolCalls?: unknown[]) => ({
  role: "assistant" as const,
  content,
  tool_calls: toolCalls,
});

// The loop only reaches the tool registry for names it knows; an unknown name
// fails without side effects, which is what these tests need.
const ctx = {} as ToolCtx;

describe("runToolLoop stop handling", () => {
  test("a plain answer ends the loop without a stop", async () => {
    const provider = stubProvider([assistant("done")]);
    const result = await runToolLoop(provider, ctx, [], 12, undefined, undefined, undefined);
    expect(result.finalContent).toBe("done");
    expect(result.hitLimit).toBe(false);
  });

  test("an already-aborted signal leaves before asking the provider", async () => {
    let asked = 0;
    const provider = stubProvider([assistant("should not run")], () => asked++);
    const controller = new AbortController();
    controller.abort();

    // Breaking out with no content is honest: nothing was produced.
    const result = await runToolLoop(provider, ctx, [], 12, undefined, undefined, controller.signal);
    expect(asked).toBe(0);
    expect(result.finalContent).toBe("");
    expect(result.newMessages).toEqual([]);
  });

  test("a stop mid-batch skips the queued tool calls", async () => {
    const controller = new AbortController();
    // Two calls queued; the stop lands while the first is executing.
    const provider = stubProvider([
      assistant("", [
        { id: "c1", function: { name: "no_such_tool", arguments: "{}" } },
        { id: "c2", function: { name: "no_such_tool", arguments: "{}" } },
      ]),
      assistant("continued"),
    ]);
    const messages: LoopMessage[] = [];
    const executed: string[] = [];
    const onMessage = (m: LoopMessage) => {
      if (m.role === "tool") {
        executed.push(String(m.tool_call_id));
        // The operator presses Stop after the first tool result lands.
        controller.abort(new Error("stopped by operator"));
      }
    };

    const promise = runToolLoop(provider, ctx, messages, 12, undefined, onMessage, controller.signal);
    await expect(promise).rejects.toThrow("stopped by operator");
    // Only the first call ran; the queued second one was never dispatched.
    expect(executed).toEqual(["c1"]);
  });

  test("a stop after the last tool call ends the turn without another request", async () => {
    let asked = 0;
    const controller = new AbortController();
    const provider = stubProvider(
      [
        assistant("", [{ id: "c1", function: { name: "no_such_tool", arguments: "{}" } }]),
        assistant("second reply"),
      ],
      () => asked++
    );
    const onMessage = (m: LoopMessage) => {
      if (m.role === "tool") controller.abort(new Error("stopped by operator"));
    };

    // Nothing left in the batch to unwind, so the loop breaks cleanly — and
    // crucially does not pay for a reply the operator no longer wants.
    const result = await runToolLoop(provider, ctx, [], 12, undefined, onMessage, controller.signal);
    expect(asked).toBe(1);
    expect(result.finalContent).toBe("");
  });
});
