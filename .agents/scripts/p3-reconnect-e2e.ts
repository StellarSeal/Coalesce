// P3 e2e: mid-stream WS reconnect with a REAL provider stream.
// Starts the daemon, begins a streamed turn, drops the WS mid-stream,
// reconnects, verifies deltas resume from the correct watermark.
import { spawn } from "node:child_process";
import { join } from "node:path";

const DB = join(process.env.APPDATA ?? ".", "coalesce", "coalesce.db");
const PORT = 8788; // avoid conflicting with anything on 8787

// 1. Start the daemon (token mode for auth frame + replay, alt port)
const daemon = spawn("bun", ["run", "apps/daemon/src/index.ts"], {
  env: {
    ...process.env,
    COALESCE_IPC_TOKEN: "p3-test-token",
    COALESCE_IPC_PORT: String(PORT),
    COALESCE_DB_PATH: DB,
  },
  stdio: ["pipe", "pipe", "pipe"],
});
daemon.stderr.on("data", (d) => process.stderr.write(`[daemon] ${d}`));
daemon.stdout.on("data", (d) => process.stdout.write(`[daemon] ${d}`));

// Load creds from .testcreds (before daemon spawn — but daemon uses db-stored config anyway)
import { readFileSync } from "node:fs";
try {
  for (const line of readFileSync(".testcreds", "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}

// Wait for daemon to be ready
const waitReady = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, { headers: { Authorization: "Bearer p3-test-token" } });
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("daemon not ready after 15s");
};
await waitReady();
console.log("daemon ready");

// Check provider status
const provRes = await fetch(`http://127.0.0.1:${PORT}/provider/status`, { headers: { Authorization: "Bearer p3-test-token" } });
const prov = await provRes.json();
console.log("provider:", JSON.stringify(prov.data));

// Clear CLI agent setting — P3 tests the NATIVE agent path (which emits deltas).
// The CLI path (goose/opencode) does NOT emit agent events.
import { Database } from "bun:sqlite";
const db0 = new Database(DB);
db0.query("DELETE FROM app_settings WHERE key = 'agent.cli'").run();
db0.close();
console.log("agent.cli cleared (native agent path)");

const authHeaders = { "Content-Type": "application/json", Authorization: "Bearer p3-test-token" };

// 2. Create a session on LUCKYSMP
const serversRes = await fetch(`http://127.0.0.1:${PORT}/servers`, { headers: authHeaders });
const servers = (await serversRes.json()).data;
const luckysmp = servers.find((s) => s.name.includes("LUCKYSMP"));
console.log(`target: ${luckysmp.name} (${luckysmp.uuid})`);
const sessRes = await fetch(`http://127.0.0.1:${PORT}/sessions`, {
  method: "POST",
  headers: authHeaders,
  body: JSON.stringify({ serverUuid: luckysmp.uuid, title: "P3 reconnect e2e" }),
});
const session = await sessRes.json();
console.log(`session: ${session.data.id}`);

// 3. Connect WS to /agent, start a streamed turn, drop mid-stream, reconnect
const wsUrl = `ws://127.0.0.1:${PORT}/agent`;
let ws1: WebSocket | null = null;
let ws2: WebSocket | null = null;
const events1: { seq: number; type: string; text?: string }[] = [];
const events2: { seq: number; type: string; text?: string }[] = [];

const connectWs = (lastSeq?: number): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "auth", token: "p3-test-token", ...(lastSeq !== undefined ? { lastSeq } : {}) }));
      resolve(ws);
    };
    ws.onerror = reject;
  });

// Start the turn (long prompt → long stream → time to drop + reconnect)
// Connect WS1 FIRST (subscription must be active before the turn starts)
ws1 = await connectWs();
ws1.onmessage = (e) => {
  try {
    const j = JSON.parse(e.data);
    if (j.seq) {
      events1.push({ seq: j.seq, type: j.type, text: j.text });
      if (events1.length <= 5) console.log(`ws1 event: seq=${j.seq} type=${j.type}`);
    }
  } catch {}
};
console.log("ws1 connected, starting turn...");

// Start the turn (long prompt → long stream → time to drop + reconnect)
const turnPromise = fetch(`http://127.0.0.1:${PORT}/sessions/${session.data.id}/messages`, {
  method: "POST",
  headers: authHeaders,
  body: JSON.stringify({ content: "Count from 1 to 50, one number per line. Take your time and be thorough." }),
  signal: AbortSignal.timeout(120_000),
}).then((r) => r.json()).catch((e) => ({ error: String(e) }));
// Log the turn result as soon as it resolves (concurrent with delta wait)
turnPromise.then((r) => console.log("turn result:", JSON.stringify(r).slice(0, 300)));

// Wait for first deltas (timeout 30s)
await new Promise<void>((resolve, reject) => {
  const start = Date.now();
  const check = () => {
    if (events1.some((e) => e.type === "agent:text_delta")) resolve();
    else if (Date.now() - start > 30_000) reject(new Error("no deltas after 30s — provider may have failed"));
    else setTimeout(check, 100);
  };
  check();
});
console.log(`deltas flowing: ${events1.filter((e) => e.type === "agent:text_delta").length} received`);

// Drop WS1 mid-stream
ws1.close();
console.log("ws1 dropped mid-stream");
await new Promise((r) => setTimeout(r, 300));

// Reconnect WS2 with watermark = last seq from WS1
const lastSeq = events1.length > 0 ? events1[events1.length - 1].seq : 0;
ws2 = await connectWs(lastSeq);
ws2.onmessage = (e) => {
  try {
    const j = JSON.parse(e.data);
    if (j.seq) events2.push({ seq: j.seq, type: j.type, text: j.text });
  } catch {}
};
console.log(`ws2 reconnected, watermark=${lastSeq}`);

// Wait for turn to complete
const result = await turnPromise;
console.log(`\nturn complete: ${result.data?.reply?.slice(0, 100) ?? "error"}...`);

// Analyze
const deltas1 = events1.filter((e) => e.type === "agent:text_delta");
const deltas2 = events2.filter((e) => e.type === "agent:text_delta");
const replayed = events2.filter((e) => e.seq <= lastSeq);
const live = events2.filter((e) => e.seq > lastSeq);
console.log(`\nws1 deltas: ${deltas1.length}, ws2 deltas: ${deltas2.length}`);
console.log(`ws2 replayed (seq<=${lastSeq}): ${replayed.length}, live (seq>${lastSeq}): ${live.length}`);
console.log(`ws2 saw agent:done: ${events2.some((e) => e.type === "agent:done")}`);

// No seq gaps in ws2
const seqs2 = events2.map((e) => e.seq).sort((a, b) => a - b);
const gaps: number[] = [];
for (let i = 1; i < seqs2.length; i++) {
  if (seqs2[i] > seqs2[i - 1] + 1) gaps.push(seqs2[i - 1]);
}
console.log(`seq gaps in ws2: ${gaps.length === 0 ? "none" : gaps.join(",")}`);

// Cleanup
ws2.close();
daemon.kill();
console.log("\nP3 e2e: " + (deltas2.length > 0 && gaps.length === 0 ? "PASS" : "FAIL"));
process.exit(deltas2.length > 0 && gaps.length === 0 ? 0 : 1);
