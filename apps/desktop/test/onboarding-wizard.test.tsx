import { afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });

let servers: Array<{ id: number; name: string; panelUrl: string; uuid: string; credentialsRef: string; nodeId: number | null }> = [];
let accessPoints: Array<{ id: number; name: string; panelUrl: string; clientKeyRef: string; appKeyRef: string | null; createdAt: string }> = [];
let savedSftpPayload: { uuid: string; host: string; port: number; username: string; password?: string; readOnly?: boolean } | null = null;
const realIpc = await import("../src/lib/ipc");

mock.module("../src/lib/ipc", () => ({
  ...realIpc,
  rescanAgents: async () => [
    { id: "antigravity", name: "Antigravity", installed: true, version: "1.5.30", path: "/bin/agy", verified: true },
  ],
  currentAgent: async () => ({ id: null, model: null }),
  agentModels: async () => ["gemini-2.5-flash-lite", "gemini-2.5-pro"],
  selectAgent: async () => {},
  listAccessPoints: async () => accessPoints,
  listServers: async () => servers,
  getSftpConfig: async () => null,
  saveSftpConfig: async (uuid: string, cfg: { host: string; port: number; username: string; password?: string; readOnly?: boolean }) => {
    savedSftpPayload = { uuid, ...cfg };
    return { serverUuid: uuid, host: cfg.host, port: cfg.port, username: cfg.username, credentialsRef: "sftp/srv-1/password", readOnly: cfg.readOnly ?? true, updatedAt: new Date().toISOString() };
  },
  storeCredential: async () => {},
  pteroConnect: async () => {
    servers = [{ id: 1, name: "SkyBlock", panelUrl: "https://panel.test", uuid: "srv-1", credentialsRef: "ptero/panel/client", nodeId: 1 }];
    return { servers: [{ uuid: "srv-1", name: "SkyBlock", nodeId: 1 }] };
  },
  upsertServer: async () => {},
  addAccessPoint: async () => {
    accessPoints = [{ id: 1, name: "panel", panelUrl: "https://panel.test", clientKeyRef: "ptero/panel/client", appKeyRef: null, createdAt: new Date().toISOString() }];
    return accessPoints[0];
  },
  deleteAccessPoint: async () => {},
  panelSlug: () => "panel",
  providerConfig: async () => {},
}));

const { OnboardingWizard } = await import("../src/components/OnboardingWizard");
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(async () => {
  await act(async () => root.unmount());
  servers = [];
  accessPoints = [];
  savedSftpPayload = null;
});

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  const props = propsKey
    ? (el as unknown as Record<string, { onChange?: (e: { target: { value: string } }) => void }>)[propsKey]
    : undefined;
  props?.onChange?.({ target: { value } });
}

test("OnboardingWizard removes tabs and reveals Finish only after harness/model, API, and SFTP are set", async () => {
  let done = false;
  await act(async () => {
    root.render(<OnboardingWizard onDone={() => { done = true; }} />);
  });

  // No clickable tab bar exists.
  expect(container.querySelector(".setup-nav-tabs")).toBeNull();
  expect(container.textContent).not.toContain("Finish");

  // Step 1: Select harness and model, then advance.
  const buttons = () => Array.from(container.querySelectorAll("button"));
  await act(async () => {
    buttons().find((b) => b.textContent?.includes("Antigravity"))!.click();
  });
  const modelSel = container.querySelector("#onboard-cli-model") as HTMLSelectElement;
  expect(modelSel).not.toBeNull();
  await act(async () => {
    setInputValue(modelSel, "gemini-2.5-flash-lite");
  });
  const nextApiBtn = buttons().find((b) => b.textContent?.includes("Next: Pterodactyl API"))!;
  expect(nextApiBtn.disabled).toBe(false);
  await act(async () => {
    nextApiBtn.click();
  });

  // Step 2: Finish still hidden; connect Pterodactyl API and advance.
  expect(buttons().find((b) => b.textContent === "Finish")).toBeUndefined();
  await act(async () => {
    setInputValue(container.querySelector("#onboard-panel-url") as HTMLInputElement, "https://panel.test");
    setInputValue(container.querySelector("#onboard-client-key") as HTMLInputElement, "ptlc_testkey123");
  });
  const syncBtn = buttons().find((b) => b.textContent?.includes("Sync Panel Infrastructure"))!;
  expect(syncBtn.disabled).toBe(false);
  await act(async () => {
    syncBtn.click();
    await new Promise((r) => setTimeout(r, 20));
  });
  const nextSftpBtn = buttons().find((b) => b.textContent?.includes("Next: SFTP Credentials"))!;
  expect(nextSftpBtn.disabled).toBe(false);
  await act(async () => {
    nextSftpBtn.click();
  });

  // Step 3: Finish hidden until IP, username, and password are all entered.
  expect(buttons().find((b) => b.textContent === "Finish")).toBeUndefined();
  await act(async () => {
    setInputValue(container.querySelector("#onboard-sftp-host") as HTMLInputElement, "192.0.2.10");
    setInputValue(container.querySelector("#onboard-sftp-user") as HTMLInputElement, "op.srv1");
  });
  expect(buttons().find((b) => b.textContent === "Finish")).toBeUndefined();

  await act(async () => {
    setInputValue(container.querySelector("#onboard-sftp-pass") as HTMLInputElement, "s3cr3t");
  });
  const finishBtn = buttons().find((b) => b.textContent === "Finish")!;
  expect(finishBtn).toBeDefined();
  await act(async () => {
    finishBtn.click();
  });

  expect(savedSftpPayload).toEqual({
    uuid: "srv-1",
    host: "192.0.2.10",
    port: 2022,
    username: "op.srv1",
    password: "s3cr3t",
    readOnly: true,
  });
  expect(done).toBe(true);
});
