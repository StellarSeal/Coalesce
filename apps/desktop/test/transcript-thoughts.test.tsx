import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

const window = new Window();
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { Transcript } = await import("../src/components/Transcript");

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

afterEach(async () => {
  await act(async () => root.unmount());
});

const render = async (props: Record<string, unknown>) => {
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root.render(<Transcript messages={[]} loading {...props} />);
  });
};

test("thoughts render as separate dim paragraphs while the turn runs", async () => {
  await render({
    thoughts: ["First narration.", "Second narration."],
    liveText: "",
    activity: { type: "agent:tool", tool: "files_read" },
    turnStartTs: new Date().toISOString(),
    liveCalls: [],
  });
  const paras = container.querySelectorAll(".thought-para");
  expect(paras.length).toBe(2);
  expect(paras[0].textContent).toContain("First narration.");
  expect(paras[1].textContent).toContain("Second narration.");
});

test("thoughts disappear once the durable reply replaces the turn", async () => {
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root.render(
      <Transcript messages={[]} loading={false} thoughts={["stale narration"]} />
    );
  });
  expect(container.querySelector(".thought-block")).toBeNull();
});

test("the status line shows the running tool, redacted args and progress", async () => {
  await render({
    thoughts: [],
    liveText: "",
    activity: { type: "agent:tool", tool: "files_read" },
    turnStartTs: new Date(Date.now() - 65_000).toISOString(),
    liveCalls: [
      {
        key: "k1",
        callId: "c1",
        name: "files_read",
        args: JSON.stringify({ path: "logs/latest.log", api_key: "sk-live-123" }),
        result: null,
        ok: null,
        durationMs: null,
      },
    ],
  });
  const line = container.querySelector(".thinking-bubble, .message-meta .think-label");
  const text = (line?.textContent ?? "") + " " + container.textContent;
  expect(text).toContain("running files_read");
  expect(text).toContain("•••"); // secret masked in the args preview
  expect(text).toContain("0/1 tools");
  expect(text).toContain("1:0"); // mm:ss elapsed from the fixed 65s start
});
