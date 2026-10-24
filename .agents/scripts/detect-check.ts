// One-off: verify installed sidecar detects goose/crush/opencode under app-like PATH
// (registry PATH only - Goose bin dir stripped, as in an Explorer-launched app).
import { spawn } from "node:child_process";

const DAEMON = "C:\\Users\\Stella\\AppData\\Local\\Coalesce\\coalesce-daemon.exe";
const PORT = 8791;
const TOKEN = "verify-token";

// App-like PATH: drop any dir containing Goose's bin, keep everything else.
const pathVar = (process.env.PATH ?? "").split(";").filter((d) => !/Goose/i.test(d)).join(";");
console.log("Goose dir stripped from PATH:", !/Goose/i.test(pathVar));

const proc = spawn(DAEMON, [], {
  env: {
    ...process.env,
    PATH: pathVar,
    COALESCE_IPC_PORT: String(PORT),
    COALESCE_IPC_TOKEN: TOKEN,
    COALESCE_DB_PATH: "C:\\Users\\Stella\\AppData\\Roaming\\coalesce\\coalesce.db",
  },
  stdio: ["ignore", "pipe", "pipe"],
  shell: false,
});
let daemonLog = "";
proc.stdout.on("data", (d: Buffer) => (daemonLog += d.toString()));
proc.stderr.on("data", (d: Buffer) => (daemonLog += d.toString()));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let body: unknown = null;
let lastErr = "";
for (let i = 0; i < 30; i++) {
  await sleep(500);
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/agents/detect`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    body = await res.json();
    break;
  } catch (e) {
    lastErr = String(e);
  }
}

if (!body) {
  console.log("FAILED to reach daemon:", lastErr);
  console.log("daemon log:", daemonLog.slice(0, 500));
} else {
  const agents = (body as { data?: { id: string; installed: boolean; version: string | null; path: string | null }[] }).data ?? [];
  for (const a of agents) {
    console.log(`${a.id.padEnd(8)} installed=${a.installed} version=${a.version ?? "null"} path=${a.path ?? "-"}`);
  }
}
proc.kill();
await sleep(300);
process.exit(0);
