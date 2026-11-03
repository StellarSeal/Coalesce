import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
const { BootSplash } = await import("../src/components/BootSplash");
let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => { container = document.createElement("div"); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); });

const noop = () => {};

test("shows real stage label, not fixed fake lines", async () => {
  await act(async () => { root.render(<BootSplash stage="workspace" error={null} exiting={false} onRetry={noop} onExited={noop} />); });
  expect(container.textContent).toContain("Loading workspace");
  expect(container.textContent).not.toContain("credential vault sealed");
  expect(container.querySelector(".boot-exit")).toBeNull();
});

test("failure shows message and Retry calls back", async () => {
  let retried = 0;
  await act(async () => { root.render(<BootSplash stage="daemon" error="Daemon did not respond" exiting={false} onRetry={() => { retried++; }} onExited={noop} />); });
  expect(container.textContent).toContain("Daemon did not respond");
  await act(async () => { (container.querySelector(".boot-retry") as HTMLButtonElement).click(); });
  expect(retried).toBe(1);
});

test("exit fires onExited once via fallback timeout", async () => {
  let exited = 0;
  await act(async () => { root.render(<BootSplash stage="ready" error={null} exiting={true} onRetry={noop} onExited={() => { exited++; }} />); });
  expect(container.querySelector(".boot-exit")).not.toBeNull();
  await act(async () => { await new Promise((r) => setTimeout(r, 500)); });
  expect(exited).toBe(1);
});
