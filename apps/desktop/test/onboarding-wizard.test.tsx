import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });

let servers: Array<{ id: number; name: string; panelUrl: string; uuid: string; credentialsRef: string; nodeId: number | null }> = [];
let accessPoints: Array<{ id: number; name: string; panelUrl: string; clientKeyRef: string; appKeyRef: string | null; createdAt: string }> = [];
let savedSftpPayload: { uuid: string; host: string; port: number; username: string; password?: string; readOnly?: boolean } | null = null;
const realIpc = await import("../src/lib/ipc");
const storeCredential = mock(async (_ref: string, _value: string) => {});
const selectAgent = mock(async () => {});

mock.module("../src/lib/ipc", () => ({
  ...realIpc,
  rescanAgents: async () => [
    { id: "antigravity", name: "Antigravity", installed: true, version: "1.5.30", path: "/bin/agy", verified: true },
  ],
  currentAgent: async () => ({ id: null, model: null }),
  agentModels: async () => ["gemini-2.5-flash-lite", "gemini-2.5-pro"],
  selectAgent,
  listAccessPoints: async () => accessPoints,
  listServers: async () => servers,
  getSftpConfig: async () => null,
  saveSftpConfig: async (uuid: string, cfg: { host: string; port: number; username: string; password?: string; readOnly?: boolean }) => {
    savedSftpPayload = { uuid, ...cfg };
    return { serverUuid: uuid, host: cfg.host, port: cfg.port, username: cfg.username, credentialsRef: "sftp/srv-1/password", readOnly: cfg.readOnly ?? true, updatedAt: new Date().toISOString() };
  },
  storeCredential,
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
const { ConnectionsView } = await import("../src/views/ConnectionsView");
const container = document.createElement("div");
document.body.appendChild(container);
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  servers = [];
  accessPoints = [];
  savedSftpPayload = null;
  selectAgent.mockClear();
  storeCredential.mockClear();
});

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  const props = propsKey
    ? (el as unknown as Record<string, { onChange?: (e: { target: { value: string } }) => void }>)[propsKey]
    : undefined;
  props?.onChange?.({ target: { value } });
}

test("Connections opens a cancellable panel form, preserves the selected agent and refreshes servers on success", async () => {
  const refresh = mock(() => {});
  await act(async () => {
    root.render(<ConnectionsView initialAccessPoints={[]} initialHarnesses={[]} initialMcpProviders={[]} onServersChanged={refresh} />);
  });
  const button = (label: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)!;
  const open = button("Add Panel");
  open.focus();
  await act(async () => open.click());
  expect(container.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Add Panel");
  expect(document.activeElement?.id).toBe("onboard-panel-url");
  expect(container.querySelector(".setup-step-progress")).toBeNull();
  await act(async () => {
    setInputValue(container.querySelector("#onboard-client-key")!, "ptlc_discard");
    button("Cancel").click();
  });
  expect(document.activeElement).toBe(open);
  expect(refresh).not.toHaveBeenCalled();
  expect(storeCredential).not.toHaveBeenCalled();
  await act(async () => open.click());
  expect((container.querySelector("#onboard-client-key") as HTMLInputElement).value).toBe("");
  await act(async () => {
    setInputValue(container.querySelector("#onboard-panel-url")!, "https://panel.test/");
    setInputValue(container.querySelector("#onboard-client-key")!, "ptlc_test");
  });
  await act(async () => button("Connect panel").click());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(container.textContent).toContain("https://panel.test");
  expect(container.textContent).toContain("Imported 1 server");
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(selectAgent).not.toHaveBeenCalled();
  expect(savedSftpPayload).toBeNull();
  expect(storeCredential).toHaveBeenCalledTimes(1);

  // A duplicate add must not replace the existing key before verifying the connection.
  await act(async () => open.click());
  await act(async () => {
    setInputValue(container.querySelector("#onboard-panel-url")!, "https://panel.test");
    setInputValue(container.querySelector("#onboard-client-key")!, "ptlc_duplicate");
  });
  await act(async () => button("Connect panel").click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Update Keys");
  expect(storeCredential).toHaveBeenCalledTimes(1);
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});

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
  const syncBtn = buttons().find((b) => b.textContent?.includes("Connect panel"))!;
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
