import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { SftpConfig } from "@coalesce/shared";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });

let servers: Array<{ id: number; name: string; panelUrl: string; uuid: string; credentialsRef: string; nodeId: number | null }> = [];
let accessPoints: Array<{ id: number; name: string; panelUrl: string; clientKeyRef: string; appKeyRef: string | null; createdAt: string }> = [];
let savedSftpPayload: { uuid: string; host: string; port: number; username: string; password?: string; readOnly?: boolean } | null = null;
const realIpc = await import("../src/lib/ipc");
const storeCredential = mock(async (_ref: string, _value: string) => {});
const selectAgent = mock(async () => {});
let loadSftp: (uuid: string) => Promise<SftpConfig | null> = async () => null;
let pendingSave: Promise<void> | undefined;
const removeSftp = mock(async (_uuid: string) => {});
const resetHost = mock(async (_host: string, _port: number) => {});
const unlinkPanel = mock(async (id: number) => { accessPoints = accessPoints.filter((ap) => ap.id !== id); });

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
  getSftpConfig: (uuid: string) => loadSftp(uuid),
  deleteSftpConfig: removeSftp,
  deleteSftpKnownHost: resetHost,
  saveSftpConfig: async (uuid: string, cfg: { host: string; port: number; username: string; password?: string; readOnly?: boolean }) => {
    savedSftpPayload = { uuid, ...cfg };
    await pendingSave;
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
  deleteAccessPoint: unlinkPanel,
  panelSlug: () => "panel",
  providerConfig: async () => {},
}));

const { OnboardingWizard } = await import("../src/components/OnboardingWizard");
const { ConnectionsView } = await import("../src/views/ConnectionsView");
const { FilesSftpView } = await import("../src/views/FilesSftpView");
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
  loadSftp = async () => null;
  pendingSave = undefined;
  removeSftp.mockClear();
  resetHost.mockClear();
  unlinkPanel.mockClear();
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

test("Connections and setup confirm panel removal and focus Cancel before unlinking", async () => {
  accessPoints = [{ id: 3, name: "Example", panelUrl: "https://panel.test", clientKeyRef: "example", appKeyRef: null, createdAt: "" }];
  const button = (label: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(label))!;
  await act(async () => root.render(<ConnectionsView initialAccessPoints={accessPoints} initialHarnesses={[]} initialMcpProviders={[]} />));
  await act(async () => button("Remove").click());
  expect(unlinkPanel).not.toHaveBeenCalled();
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain("https://panel.test");
  expect(document.activeElement?.textContent).toBe("Cancel");
  await act(async () => button("Cancel").click());
  expect(unlinkPanel).not.toHaveBeenCalled();
  await act(async () => root.render(<OnboardingWizard onDone={() => {}} />));
  for (const step of ["Antigravity", "Next: Pterodactyl API", "Unlink"]) {
    await act(async () => button(step).click());
  }
  expect(unlinkPanel).not.toHaveBeenCalled();
  expect(document.activeElement?.textContent).toBe("Cancel");
  await act(async () => button("Unlink panel").click());
  expect(unlinkPanel).toHaveBeenCalledTimes(1);
  expect(unlinkPanel).toHaveBeenCalledWith(3);
  expect(container.textContent).not.toContain("https://panel.test");
});

test("Switching SFTP servers clears credentials, ignores late responses and saves read-only changes on Finish", async () => {
  const panelUrl = "https://panel.test";
  const clientKeyRef = "ptero/panel/client";
  accessPoints = [{ id: 1, name: "panel", panelUrl, clientKeyRef, appKeyRef: null, createdAt: "" }];
  servers = [1, 2, 3].map((id) => ({ id, name: "Server " + id, panelUrl, uuid: "srv-" + id, credentialsRef: clientKeyRef, nodeId: id }));
  const cfg = (uuid: string): SftpConfig => ({
    serverUuid: uuid, host: uuid + ".test", username: "op." + uuid, port: 2022,
    readOnly: false, credentialsRef: "sftp/" + uuid + "/password", updatedAt: "",
  });
  const slow = Promise.withResolvers<SftpConfig>();
  loadSftp = async (uuid) => uuid === "srv-2" ? slow.promise : cfg(uuid);
  const done = mock(() => {});
  await act(async () => root.render(<OnboardingWizard onDone={done} />));
  const button = (label: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(label));
  for (const step of ["Antigravity", "Next: Pterodactyl API", "Next: SFTP Credentials"]) {
    await act(async () => button(step)!.click());
  }
  const input = (name: string) => container.querySelector<HTMLInputElement>("#onboard-sftp-" + name)!;
  const select = (uuid: string) => act(async () => {
    const server = container.querySelector<HTMLSelectElement>("#onboard-sftp-server")!;
    server.value = uuid;
    server.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  const readOnly = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(input("host").value).toBe("srv-1.test");
  await act(async () => setInputValue(input("pass"), "discard-on-switch"));
  await select("srv-2");
  expect(input("server").value).toBe("srv-2");
  expect(input("host").value).toBe("");
  expect(input("pass").value).toBe("");
  expect(input("user").disabled).toBe(true);
  expect(readOnly.checked).toBe(true);
  expect(button("Finish")).toBeUndefined();
  expect(button("Save SFTP Credentials")?.disabled).toBe(true);

  await select("srv-3");
  await act(async () => slow.resolve(cfg("srv-2")));
  expect(input("host").value).toBe("srv-3.test");
  expect(input("user").value).toBe("op.srv-3");
  expect(readOnly.checked).toBe(false);
  await act(async () => readOnly.click());
  await act(async () => button("Finish")!.click());
  expect(savedSftpPayload).toEqual({
    uuid: "srv-3", host: "srv-3.test", username: "op.srv-3", port: 2022,
    password: undefined, readOnly: true,
  });
  expect(done).toHaveBeenCalledTimes(1);
});

test("Files accepts a read-only change but requires a password for a different SFTP login", async () => {
  const server = { id: 1, name: "Example", uuid: "srv-1", credentialsRef: "ptero/example/client", panelUrl: "https://panel.test", nodeId: 1 };
  const cfg = { serverUuid: "srv-1", host: "node.test", port: 2022, username: "operator", readOnly: false,
    credentialsRef: "sftp/test/password", updatedAt: "" };
  await act(async () => root.render(<FilesSftpView server={server} initialConfig={cfg} initialHosts={[]} />));
  const field = (label: string) => container.querySelector<HTMLInputElement>(`[aria-label="SFTP ${label}"]`)!;
  const save = container.querySelector<HTMLButtonElement>("button.btn-primary")!;
  expect(save.disabled).toBe(true);
  await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  expect(save.disabled).toBe(false);
  await act(async () => save.click());
  expect(savedSftpPayload).toMatchObject({ uuid: "srv-1", readOnly: true, password: undefined });
  await act(async () => setInputValue(field("Host"), "other.test"));
  expect(field("Password").required).toBe(true);
  expect(save.disabled).toBe(true);
  await act(async () => setInputValue(field("Password"), "new-login"));
  await act(async () => setInputValue(field("Port"), "0"));
  expect(field("Port").getAttribute("aria-invalid")).toBe("true");
  expect(save.disabled).toBe(true);
  await act(async () => setInputValue(field("Port"), "22"));
  await act(async () => save.click());
  expect(savedSftpPayload).toMatchObject({ host: "other.test", port: 22, password: "new-login" });
  expect(field("Password").value).toBe("");
  expect(field("Password").required).toBe(false);
});

test("Files ignores late loads, retains failed edits and resets credentials after removal", async () => {
  const server = { id: 1, name: "Example", uuid: "srv-1", credentialsRef: "ptero/example/client", panelUrl: "https://panel.test", nodeId: 1 };
  const cfg = { serverUuid: "srv-2", host: "node.test", port: 22, username: "operator", readOnly: false,
    credentialsRef: "sftp/test/password", updatedAt: "" };
  const slow = Promise.withResolvers<SftpConfig>();
  loadSftp = async (uuid) => uuid === "srv-1" ? slow.promise : cfg;
  const hosts = [{ host: cfg.host, port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:test", pinnedAt: "" }];
  await act(async () => root.render(<FilesSftpView server={server} initialHosts={hosts} />));
  const field = (label: string) => container.querySelector<HTMLInputElement>(`[aria-label="SFTP ${label}"]`)!;
  expect(field("Host").disabled).toBe(true);
  await act(async () => root.render(<FilesSftpView server={{ ...server, uuid: "srv-2" }} initialHosts={hosts} />));
  await act(async () => slow.resolve({ ...cfg, serverUuid: "srv-1", host: "old.test" }));
  expect(field("Host").value).toBe("node.test");
  const save = container.querySelector<HTMLButtonElement>("button.btn-primary")!;
  const remove = container.querySelector<HTMLButtonElement>("button.btn-danger")!;
  await act(async () => setInputValue(field("Password"), "replacement"));
  const saving = Promise.withResolvers<void>();
  pendingSave = saving.promise;
  await act(async () => save.click());
  expect(field("Host").disabled).toBe(true);
  expect(remove.disabled).toBe(true);
  expect(save.disabled).toBe(true);
  await act(async () => saving.reject(new Error("Vault unavailable")));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Vault unavailable");
  expect(field("Password").value).toBe("replacement");
  expect(save.disabled).toBe(false);
  const reset = container.querySelector<HTMLButtonElement>('[aria-label^="Reset pinned"]')!;
  const confirm = () => container.querySelector<HTMLButtonElement>('[role="dialog"] .danger')!;
  await act(async () => reset.click());
  expect(resetHost).not.toHaveBeenCalled();
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain("node.test:22");
  expect(document.activeElement?.textContent).toBe("Cancel");
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(resetHost).not.toHaveBeenCalled();
  await act(async () => reset.click());
  await act(async () => confirm().click());
  expect(resetHost).toHaveBeenCalledWith("node.test", 22);
  expect(container.textContent).not.toContain("SHA256:test");
  expect(field("Password").value).toBe("replacement");
  await act(async () => remove.click());
  expect(removeSftp).not.toHaveBeenCalled();
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain("Example");
  expect(document.activeElement?.textContent).toBe("Cancel");
  await act(async () => confirm().click());
  expect(removeSftp).toHaveBeenCalledWith("srv-2");
  expect(field("Password").value).toBe("");
  expect(field("Host").value).toBe("");
  expect(field("Port").value).toBe("2022");
  expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
  expect(remove.disabled).toBe(true);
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
  expect(document.activeElement?.id).toBe("onboard-panel-url");
  await act(async () => buttons().find((b) => b.textContent?.includes("Back"))!.click());
  expect(document.activeElement?.textContent).toBe("External CLI Agent");
  await act(async () => buttons().find((b) => b.textContent?.includes("Next: Pterodactyl API"))!.click());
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
  expect(document.activeElement?.id).toBe("onboard-sftp-server");
  expect(buttons().find((b) => b.textContent === "Finish")).toBeUndefined();
  await act(async () => {
    setInputValue(container.querySelector("#onboard-sftp-host") as HTMLInputElement, "192.0.2.10");
    setInputValue(container.querySelector("#onboard-sftp-user") as HTMLInputElement, "op.srv1");
  });
  expect(buttons().find((b) => b.textContent === "Finish")).toBeUndefined();

  await act(async () => {
    setInputValue(container.querySelector("#onboard-sftp-pass") as HTMLInputElement, "s3cr3t");
  });
  const port = container.querySelector<HTMLInputElement>("#onboard-sftp-port")!;
  for (const invalid of ["", "0", "65536", "22.5"]) {
    await act(async () => setInputValue(port, invalid));
    expect(port.getAttribute("aria-invalid")).toBe("true");
    expect(buttons().find((b) => b.textContent === "Finish")).toBeUndefined();
  }
  await act(async () => setInputValue(port, "2022"));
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
