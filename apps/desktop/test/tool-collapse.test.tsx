import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ChatMessage } from "@coalesce/shared";
import { buildTimeline } from "../src/lib/timeline";

const window = new Window();
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { Transcript } = await import("../src/components/Transcript");

test("buildTimeline merges consecutive tool-step rows and final reply into one assistant block", () => {
  const messages: ChatMessage[] = [
    { id: 1, sessionId: "s1", role: "user", content: "Check logs", agentVisible: true, createdAt: "2026-12-14T00:00:00Z" },
    {
      id: 2,
      sessionId: "s1",
      role: "assistant",
      content: JSON.stringify({
        text: "Reading logs",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_logs", arguments: '{"path":"logs/latest.log"}' } }],
      }),
      agentVisible: true,
      createdAt: "2026-12-14T00:00:01Z",
    },
    {
      id: 3,
      sessionId: "s1",
      role: "tool",
      content: JSON.stringify({ tool_call_id: "c1", content: "ok", ok: true }),
      agentVisible: true,
      createdAt: "2026-12-14T00:00:02Z",
    },
    {
      id: 4,
      sessionId: "s1",
      role: "assistant",
      content: JSON.stringify({
        text: null,
        tool_calls: [{ id: "c2", type: "function", function: { name: "get_resources", arguments: "{}" } }],
      }),
      agentVisible: true,
      createdAt: "2026-12-14T00:00:03Z",
    },
    {
      id: 5,
      sessionId: "s1",
      role: "tool",
      content: JSON.stringify({ tool_call_id: "c2", content: "ok", ok: true }),
      agentVisible: true,
      createdAt: "2026-12-14T00:00:04Z",
    },
    { id: 6, sessionId: "s1", role: "assistant", content: "Server TPS is 20.0.", agentVisible: true, createdAt: "2026-12-14T00:00:05Z" },
  ];

  const items = buildTimeline(messages);
  expect(items).toHaveLength(2);
  expect(items[0].kind).toBe("user");
  expect(items[1].kind).toBe("assistant");
  if (items[1].kind === "assistant") {
    expect(items[1].calls).toHaveLength(2);
    expect(items[1].calls.map((c) => c.name)).toEqual(["read_logs", "get_resources"]);
    expect(items[1].text).toBe("Server TPS is 20.0.");
  }
});

test("Transcript renders ToolHistory expanded while loading and collapsed above reply when finalized", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <Transcript
          messages={[]}
          loading
          liveText="Checking..."
          liveCalls={[
            { key: "k1", callId: "c1", name: "read_logs", args: "{}", result: null, ok: null, durationMs: null },
          ]}
        />
      );
    });
    const liveHeader = container.querySelector(".tool-history-header")!;
    expect(liveHeader.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".tool-history-body")?.classList.contains("open")).toBe(true);

    const finalized: ChatMessage[] = [
      { id: 1, sessionId: "s1", role: "user", content: "Check logs", agentVisible: true, createdAt: "2026-12-14T00:00:00Z" },
      {
        id: 2,
        sessionId: "s1",
        role: "assistant",
        content: JSON.stringify({
          text: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read_logs", arguments: "{}" } }],
        }),
        agentVisible: true,
        createdAt: "2026-12-14T00:00:01Z",
      },
      {
        id: 3,
        sessionId: "s1",
        role: "tool",
        content: JSON.stringify({ tool_call_id: "c1", content: "ok", ok: true }),
        agentVisible: true,
        createdAt: "2026-12-14T00:00:02Z",
      },
      { id: 4, sessionId: "s1", role: "assistant", content: "All clean.", agentVisible: true, createdAt: "2026-12-14T00:00:03Z" },
    ];

    await act(async () => {
      root.render(<Transcript messages={finalized} loading={false} />);
    });
    const finalHeader = container.querySelector(".tool-history-header")!;
    expect(finalHeader.getAttribute("aria-expanded")).toBe("false");
    expect(finalHeader.textContent).toContain("1 tool call");
    expect(container.querySelector(".tool-history-body")?.classList.contains("open")).toBe(false);

    // ToolHistory sits above the finalized assistant reply bubble (matching live turn layout).
    const assistantBox = container.querySelector(".message-box.assistant")!;
    const children = Array.from(assistantBox.children);
    const toolIdx = children.findIndex((el) => el.classList.contains("tool-history"));
    const bubbleIdx = children.findIndex((el) => el.classList.contains("message-bubble"));
    expect(toolIdx).toBeGreaterThan(-1);
    expect(bubbleIdx).toBeGreaterThan(toolIdx);
  } finally {
    await act(async () => root.unmount());
  }
});
