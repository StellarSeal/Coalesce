// Smoke: compiled MCP exe responds to initialize + tools/list over stdio.
import { spawn } from "node:child_process";

const exe = "E:/LuckyVN/Coalesce/apps/desktop/src-tauri/binaries/coalesce-mcp-x86_64-pc-windows-msvc.exe";
const proc = spawn(exe, [], {
  env: {
    ...process.env,
    COALESCE_PANEL_URL: "http://127.0.0.1:1", // unroutable — tools fail fast, transport still works
    COALESCE_PTERO_KEY: "ptlc_fake",
    COALESCE_DB_PATH: `${process.env.APPDATA}/coalesce/coalesce.db`,
  },
  stdio: ["pipe", "pipe", "pipe"],
});

let buf = "";
const waitFor = (id: number): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), 5000);
    const check = () => {
      const lines = buf.split("\n").filter(Boolean);
      for (const l of lines) {
        try {
          const j = JSON.parse(l);
          if (j.id === id) { clearTimeout(timer); resolve(j); return; }
        } catch {}
      }
      setTimeout(check, 50);
    };
    check();
  });

proc.stdout!.on("data", (d) => (buf += d.toString()));
proc.stderr!.on("data", (d) => process.stderr.write(d));

proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } }) + "\n");
const init = await waitFor(1);
console.log("initialize:", JSON.stringify({ serverInfo: init.result?.serverInfo, protocolVersion: init.result?.protocolVersion }));

proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
const tools = await waitFor(2);
const toolNames = (tools.result?.tools as { name: string }[] | undefined)?.map((t) => t.name) ?? [];
console.log(`tools: ${toolNames.length} — ${toolNames.slice(0, 8).join(", ")}...`);

proc.kill();
console.log(toolNames.length >= 30 ? "PASS: MCP exe works over stdio" : "FAIL: expected >=30 tools");
process.exit(toolNames.length >= 30 ? 0 : 1);
