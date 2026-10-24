// CLI stream e2e: goose turn through the daemon emits live agent events
// (task_start → tool/tool_result → text_delta → done) and a CLEAN reply
// (no ASCII banner, no tool transcript lines).
import { spawn } from "node:child_process";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Database } from "bun:sqlite";

const DB = join(process.env.APPDATA ?? ".", "coalesce", "coalesce.db");
const PORT = 8792;
const TOKEN = "cli-stream-token";

const daemon = spawn("bun", ["run", "apps/daemon/src/index.ts"], {
  env: { ...process.env, COALESCE_IPC_TOKEN: TOKEN, COALESCE_IPC_PORT: String(PORT), COALESCE_DB_PATH: DB },
  stdio: ["pipe", "pipe", "pipe"],
});
daemon.stderr.on("data", (d) => process.stderr.write(`[daemon] ${d}`));
const killDaemon = () => {
  daemon.kill();
  process.exit(0);
};
process.on("SIGINT", killDaemon);

// Force the CLI path: agent.cli = goose
const db0 = new Database(DB);
db0.query("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('agent.cli', 'goose')").run();
db0.close();

const waitReady = async () => {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("daemon not ready");
};
await waitReady();
console.log("daemon ready (agent.cli=goose)");

const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
const servers = (await (await fetch(`http://127.0.0.1:${PORT}/servers`, { headers: authHeaders })).json()).data;
const luckysmp = servers.find((s: { name: string }) => s.name.includes("LUCKYSMP"));
if (!luckysmp) { console.log("FAIL: LUCKYSMP not found"); killDaemon(); }
const session = (await (await fetch(`http://127.0.0.1:${PORT}/sessions`, {
  method: "POST", headers: authHeaders, body: JSON.stringify({ serverUuid: luckysmp.uuid, title: "CLI stream e2e" }),
})).json()).data;
console.log(`session ${session.id} on ${luckysmp.uuid}`);

// WS FIRST (subscription before the turn)
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/agent`);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
ws.send(JSON.stringify({ type: "auth", token: TOKEN }));
const events: { seq: number; type: string; tool?: string; text?: string }[] = [];
ws.onmessage = (e) => {
  try {
    const j = JSON.parse(e.data);
    if (j.seq) events.push({ seq: j.seq, type: j.type, tool: j.tool, text: j.text });
  } catch {}
};
console.log("ws connected");

const turnPromise = fetch(`http://127.0.0.1:${PORT}/sessions/${session.id}/messages`, {
  method: "POST", headers: authHeaders,
  body: JSON.stringify({ content: "Is the server currently online? Answer in one sentence." }),
  signal: AbortSignal.timeout(180_000),
}).then((r) => r.json());

// Wait for agent:done or turn resolution
const deadline = Date.now() + 180_000;
while (Date.now() < deadline && !events.some((e) => e.type === "agent:done")) {
  await new Promise((r) => setTimeout(r, 300));
}
const result = await turnPromise.catch((e) => ({ error: String(e) }));
const reply = (result as { data?: { reply?: string } })?.data?.reply ?? "";

console.log(`\nevents (${events.length}):`);
for (const e of events) console.log(`  seq=${e.seq} ${e.type}${e.tool ? ` tool=${e.tool}` : ""}${e.type === "agent:text_delta" ? ` text=${JSON.stringify((e.text ?? "").slice(0, 60))}` : ""}`);

const types = events.map((e) => e.type);
const pass = [
  ["task_start emitted", types.includes("agent:task_start")],
  ["tool event emitted", types.includes("agent:tool")],
  ["tool_result event emitted", types.includes("agent:tool_result")],
  ["text_delta emitted", types.includes("agent:text_delta")],
  ["done emitted", types.includes("agent:done")],
  ["reply clean (no banner)", !reply.includes("( O)") && !reply.includes("▸")],
  ["reply nonempty", reply.trim().length > 0],
  ["order: task_start first", types.indexOf("agent:task_start") === 0],
  ["order: done last", types.lastIndexOf("agent:done") === types.length - 1],
];
let ok = true;
for (const [label, p] of pass) { console.log(`${p ? "PASS" : "FAIL"}: ${label}`); if (!p) ok = false; }
console.log(`\nreply: ${JSON.stringify(reply.slice(0, 300))}`);
console.log(ok ? "\nE2E PASS" : "\nE2E FAIL");
killDaemon();
