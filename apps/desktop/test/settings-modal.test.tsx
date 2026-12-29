import { afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_PREFS, PREFS_KEY } from "../src/lib/prefs";
import { SettingsModal } from "../src/components/SettingsModal";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test("Settings validates context limits and keeps appearance changes reversible if saving fails", async () => {
  const dom = new Window();
  const globals = {
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    const context = { limit: 128000, autoCompact: true, threshold: 0.8 };
    const pending = Promise.withResolvers<Response>();
    const save = mock(() => pending.promise);
    globalThis.fetch = (async (_url, init) => init?.method === "PUT"
      ? save()
      : Response.json({ data: context })) as typeof fetch;
    const saved = JSON.stringify({ ...DEFAULT_PREFS, fontSize: 16 });
    localStorage.setItem(PREFS_KEY, saved);
    const close = mock(() => {});
    const onContextSaved = mock(() => {});
    const button = (text: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text)!;
    await act(async () => root.render(<SettingsModal onClose={close} onContextSaved={onContextSaved} />));
    await act(async () => button("Reset").click());
    expect(document.body.style.fontSize).toBe("13px");
    const limit = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    const setLimit = (value: string) => act(async () => {
      const propsKey = Object.keys(limit).find((key) => key.startsWith("__reactProps$"))!;
      const props = (limit as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[propsKey];
      props.onChange({ target: { value } });
    });
    await setLimit("4095");
    expect(button("Save").disabled).toBe(true);
    expect(limit.getAttribute("aria-invalid")).toBe("true");
    await setLimit("4097");
    expect(button("Save").disabled).toBe(false);
    await act(async () => button("Save").click());
    expect(save).toHaveBeenCalledTimes(1);
    expect(button("Cancel").disabled).toBe(true);
    expect(localStorage.getItem(PREFS_KEY)).toBe(saved);
    await act(async () => pending.resolve(Response.json({ error: "Save failed" }, { status: 500 })));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Save failed");
    expect(localStorage.getItem(PREFS_KEY)).toBe(saved);
    expect(onContextSaved).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await act(async () => button("Cancel").click());
    expect(close).toHaveBeenCalledTimes(1);
    expect(document.body.style.fontSize).toBe("16px");

    await act(async () => root.render(<SettingsModal key="retry" onClose={close} onContextSaved={onContextSaved} />));
    save.mockImplementation(async () => Response.json({ data: context }));
    await act(async () => button("Reset").click());
    await act(async () => button("Save").click());
    expect(onContextSaved).toHaveBeenCalledWith(context);
    expect(close).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(PREFS_KEY)).toBe(JSON.stringify(DEFAULT_PREFS));
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
