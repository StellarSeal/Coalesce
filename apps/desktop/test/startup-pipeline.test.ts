import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { _setIpcPortForTest, ipcPort } from "../src/lib/ipc-config";

const prevWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  _setIpcPortForTest(null);
  if (prevWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

describe("non-blocking startup pipeline", () => {
  test("ipcPort coalesces concurrent Tauri invokes into a single round trip", async () => {
    let invokes = 0;
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string) => {
          invokes += 1;
          expect(cmd).toBe("get_ipc_port");
          await new Promise((r) => setTimeout(r, 15));
          return 9123;
        },
      },
    };
    _setIpcPortForTest(null);

    const results = await Promise.all([ipcPort(), ipcPort(), ipcPort(), ipcPort()]);
    expect(results).toEqual([9123, 9123, 9123, 9123]);
    expect(invokes).toBe(1);
  });

  test("index.html provides an instant Obsidian splash and tauri.conf.json sets matching backgroundColor", () => {
    const html = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
    expect(html).toContain("#0b0b10");
    expect(html).toContain("preboot-bar-fill");

    const tauriConf = JSON.parse(
      readFileSync(join(import.meta.dir, "../src-tauri/tauri.conf.json"), "utf8")
    ) as { app: { windows: Array<{ backgroundColor?: string }> } };
    expect(tauriConf.app.windows[0]?.backgroundColor).toBe("#0B0B10");
  });

  test("App.tsx stages workspace mount with startTransition, gates sockets on daemonReady, and offloads CLI detection", () => {
    const appSrc = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
    expect(appSrc).toContain("workspaceMounted");
    expect(appSrc).toContain("startTransition(() => {");
    expect(appSrc).toContain("if (!daemonReady) return;");
    expect(appSrc).toContain("requestIdleCallback");
  });

  test("Rust binary does not expose deprecated keyring commands", () => {
    const libRs = readFileSync(join(import.meta.dir, "../src-tauri/src/lib.rs"), "utf8");
    const cargoToml = readFileSync(join(import.meta.dir, "../src-tauri/Cargo.toml"), "utf8");
    expect(libRs).not.toContain("set_secret");
    expect(libRs).not.toContain("get_secret");
    expect(cargoToml).not.toContain("keyring");
  });
});
