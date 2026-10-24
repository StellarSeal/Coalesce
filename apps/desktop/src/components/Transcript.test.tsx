import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { ChatMessage } from "@coalesce/shared";

const dom = new Window({ url: "http://localhost:5173", settings: {
  disableCSSFileLoading: true, disableJavaScriptFileLoading: true,
  disableComputedStyleRendering: true,
} });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator,
  HTMLElement: dom.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import("react-dom/client");
const { Transcript } = await import("./Transcript");
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let scrolls: number;
const message = (id: number, content: string, role: ChatMessage["role"] = "assistant"): ChatMessage => ({
  id, sessionId: "session", role, content, agentVisible: true, createdAt: "2026-10-23T00:00:00Z",
});
beforeEach(() => {
  scrolls = 0;
  dom.HTMLElement.prototype.scrollIntoView = () => { scrolls++; };
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
afterAll(async () => {
  await dom.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("live Markdown equals canonical reply after reconciliation; incomplete fences survive", async () => {
  const text = "**Reply** with Unicode: Tiếng Việt\n\n|a|b|\n|-|-|\n|1|2|\n\n[unsafe](javascript:evil)";
  await act(async () => root.render(<Transcript messages={[]} loading liveText={"\u0060\u0060\u0060ts\nconst x = 1"} />));
  expect(host.querySelector("pre code")?.textContent).toContain("const x = 1");
  await act(async () => root.render(<Transcript messages={[]} loading liveText={text} />));
  expect(host.querySelector("strong")?.textContent).toBe("Reply");
  expect(host.querySelector("table")).not.toBeNull();
  expect(host.querySelector("a")?.getAttribute("href")).not.toContain("javascript:");
  const live = host.querySelector(".message-bubble")!.cloneNode(true) as HTMLElement;
  live.querySelector(".message-meta")?.remove();
  await act(async () => root.render(<Transcript messages={[message(1, text)]} loading={false} />));
  expect(host.querySelectorAll(".message-bubble").length).toBe(1);
  expect(host.querySelector(".message-bubble")!.innerHTML).toBe(live.innerHTML);
});

test("tool cards retain expansion across live updates; orphans and redacted args render", async () => {
  const messages = [message(1, JSON.stringify({ text: "Checking", tool_calls: [
    { id: "same", function: { name: "read_file", arguments: '{"path":"config","token":"hidden-value"}' } },
  ] })), message(2, JSON.stringify({ tool_call_id: "same", content: "file contents", ok: true }), "tool"),
    message(3, "orphan output", "tool")];
  await act(async () => root.render(<Transcript messages={messages} loading />));
  const header = host.querySelector<HTMLButtonElement>(".tool-history-header")!;
  expect(header.textContent).toContain("1 tool call");
  expect(host.textContent).toContain("orphan output");
  await act(async () => header.click());
  const row = host.querySelector(".tool-row")!;
  expect(row.querySelector(".tool-dot.ok")).not.toBeNull();
  expect(row.textContent).not.toContain("hidden-value");
  await act(async () => root.render(<Transcript messages={messages} loading liveText="New partial" />));
  expect(host.querySelector(".tool-row")).toBe(row); // expansion survives live updates
  // Only the icon opens the full-call modal; result shown there, secrets still masked.
  await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="Show full read_file call"]')!.click());
  const dialog = host.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("file contents");
  expect(dialog.textContent).not.toContain("hidden-value");
});

test("follow-scroll pauses while reading up, jump restores it, near-bottom resumes it", async () => {
  await act(async () => root.render(<Transcript messages={[]} loading liveText="one" />));
  expect(scrolls).toBeGreaterThan(0);
  const transcript = host.querySelector(".transcript")! as HTMLElement;
  // happy-dom has no layout: supply dimensions, assert scroll policy, not pixels.
  Object.defineProperties(transcript, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 200 },
  });
  transcript.scrollTop = 100;
  await act(async () => transcript.dispatchEvent(new dom.Event("scroll", { bubbles: true }) as unknown as Event));
  const before = scrolls;
  await act(async () => root.render(<Transcript messages={[]} loading liveText="two" />));
  expect(scrolls).toBe(before);
  const jump = host.querySelector<HTMLButtonElement>('[aria-label="Jump to latest messages"]')!;
  expect(jump).not.toBeNull();
  await act(async () => jump.click());
  expect(scrolls).toBeGreaterThan(before);
  expect(host.querySelector('[aria-label="Jump to latest messages"]')).toBeNull();
  transcript.scrollTop = 750;
  await act(async () => transcript.dispatchEvent(new dom.Event("scroll") as unknown as Event));
  const nearBottom = scrolls;
  await act(async () => root.render(<Transcript messages={[]} loading liveText="three" />));
  expect(scrolls).toBeGreaterThan(nearBottom);
});

test("approval card displays target and dispatches exact request ID", async () => {
  const actions: string[] = [];
  await act(async () => root.render(<Transcript messages={[]} loading pendingApproval={{
    type: "agent:approval_request", approvalId: "approval-1", serverUuid: "server-1",
    tool: "power", argsPreview: '{"signal":"restart"}',
  }} onGrantApproval={id => actions.push("grant:" + id)} onDenyApproval={id => actions.push("deny:" + id)} />));
  expect(host.querySelector(".approval-card")!.textContent).toContain("server-1");
  await act(async () => host.querySelector<HTMLButtonElement>(".approve")!.click());
  await act(async () => host.querySelector<HTMLButtonElement>(".deny")!.click());
  expect(actions).toEqual(["grant:approval-1", "deny:approval-1"]);
});
