import { afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
const selected: string[] = [];
let accessPointCalls = 0;
let scans = 0;
const realIpc = await import("../src/lib/ipc");
mock.module("../src/lib/ipc", () => ({
  ...realIpc,
  rescanAgents: async () => { scans++; return [
    { id: "antigravity", name: "Antigravity", installed: true, version: "1", verified: true },
    { id: "goose", name: "Goose", installed: true, version: "2", verified: true },
    { id: "claude", name: "Claude", installed: false, version: null, verified: false },
  ]; },
  currentAgent: async () => ({ id: "goose", model: "saved" }),
  agentModels: async (id: string) => { if (id === "goose") throw new Error("Model probe failed"); return ["model-one", "model-two"]; },
  selectAgent: async (id: string) => { selected.push(id); },
  listAccessPoints: async () => { accessPointCalls++; return []; },
  storeCredential: async () => {}, pteroConnect: async () => {}, addAccessPoint: async () => {},
  deleteAccessPoint: async () => {}, upsertServer: async () => {}, panelSlug: () => "", providerConfig: async () => {},
}));
const { OnboardingWizard } = await import("../src/components/OnboardingWizard");
const container = document.createElement("div");
const root = createRoot(container);
afterEach(async () => { await act(async () => root.unmount()); });

test("agents-only rescans, preserves selection, lists models/errors, selects and closes", async () => {
  let closed = false;
  await act(async () => { root.render(<OnboardingWizard agentsOnly onDone={() => { closed = true; }} />); });
  expect(scans).toBe(1);
  expect(accessPointCalls).toBe(0);
  expect(selected).toEqual([]);
  expect(container.textContent).toContain("2 configured model(s)");
  expect(container.querySelector("details")?.textContent).toContain("model-one");
  expect(container.textContent).toContain("Model probe failed");
  expect(container.textContent).not.toContain("Pterodactyl Bridge");
  expect(container.querySelector("input")).toBeNull();
  const buttons = Array.from(container.querySelectorAll("button"));
  expect(buttons.find((b) => b.textContent === "Goose")?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => { buttons.find((b) => b.textContent === "Antigravity")!.click(); });
  expect(selected).toEqual(["antigravity"]);
  await act(async () => { buttons.find((b) => b.textContent === "Close")!.click(); });
  expect(closed).toBe(true);
});

