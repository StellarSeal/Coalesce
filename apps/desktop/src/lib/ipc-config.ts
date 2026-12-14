export const DEFAULT_DAEMON_PORT = 8787;

let cachedIpcPort: number | null = null;
let ipcPortPromise: Promise<number> | null = null;

/** Check if running inside Tauri webview. */
export const isTauri = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function _setIpcPortForTest(port: number | null): void {
  cachedIpcPort = port;
  ipcPortPromise = null;
}

export async function ipcPort(): Promise<number> {
  if (cachedIpcPort !== null) return cachedIpcPort;
  if (!isTauri()) {
    cachedIpcPort = DEFAULT_DAEMON_PORT;
    return cachedIpcPort;
  }
  ipcPortPromise ??= (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const port = await invoke<number>("get_ipc_port");
      cachedIpcPort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_DAEMON_PORT;
    } catch {
      cachedIpcPort = DEFAULT_DAEMON_PORT;
    } finally {
      ipcPortPromise = null;
    }
    return cachedIpcPort;
  })();
  return ipcPortPromise;
}

export async function httpBaseUrl(): Promise<string> {
  return `http://127.0.0.1:${await ipcPort()}`;
}

export async function wsBaseUrl(): Promise<string> {
  return `ws://127.0.0.1:${await ipcPort()}`;
}
