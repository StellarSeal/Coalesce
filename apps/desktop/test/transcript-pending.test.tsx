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

const durable = [
  { id: 1, sessionId: "s1", role: "assistant" as const, content: "old reply", agentVisible: true, createdAt: "2026-10-29T00:00:00Z" },
];

// Each test needs its own root: React cannot render into an unmounted one.
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

afterEach(async () => {
  await act(async () => root.unmount());
});

const render = async (pendingUserText: string | null) => {
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root.render(
      <Transcript
        messages={durable}
        loading
        activity={{ type: "agent:iteration", n: 0 }}
        pendingUserText={pendingUserText}
      />
    );
  });
};

test("operator message stays visible while the turn is running", async () => {
  await render("diagnose the restart loop");
  expect(container.textContent).toContain("diagnose the restart loop");
  // The running turn's own affordance renders alongside it, not instead of it.
  expect(container.textContent).toContain("Coalesce Agent");
});

test("nothing pending renders no operator bubble", async () => {
  await render(null);
  expect(container.textContent).not.toContain("diagnose the restart loop");
  expect(container.textContent).toContain("Coalesce Agent");
});