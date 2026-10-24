// P1 end-to-end: store LLM provider config (DPAPI + db settings), then run a full
// session turn through runSessionTurn with real tools against the live panel.
// Creds via .testcreds env or inline defaults — never committed.
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { initDb } from "../../apps/daemon/src/db";
import { storeSecret } from "../../apps/daemon/src/security/secrets";
import { setSetting, createSession, listServers } from "../../apps/daemon/src/db/queries";
import { runSessionTurn } from "../../apps/daemon/src/session";
import { providerStatus, buildAgentContext } from "../../apps/daemon/src/agent";

// Load .testcreds if present (env vars win)
const credsFile = join(process.cwd(), ".testcreds");
try {
  for (const line of readFileSync(credsFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch { /* no .testcreds — env only */ }

const apiKey = process.env.COALESCE_LLM_API_KEY ?? "";
const model = process.env.COALESCE_LLM_MODEL ?? "";
const baseUrl = process.env.COALESCE_LLM_BASE_URL ?? "";
if (!apiKey || !model) throw new Error("COALESCE_LLM_API_KEY + COALESCE_LLM_MODEL required");

const db = initDb(join(process.env.APPDATA ?? ".", "coalesce", "coalesce.db"));

// 1. Store provider config (same as /provider/config route)
await storeSecret("llm/api-key", apiKey);
setSetting(db, "llm.provider", "openai-compatible");
setSetting(db, "llm.model", model);
setSetting(db, "llm.base-url", baseUrl);
const status = await providerStatus(db);
console.log("provider status:", JSON.stringify(status));

// 2. Pick a server + create a session
const servers = listServers(db);
console.log(`servers: ${servers.length}`);
const server = servers.find((s) => s.name.includes("LUCKYSMP")) ?? servers[0];
console.log(`target: ${server.name} (${server.uuid})`);
const session = createSession(db, server.uuid, "P1 e2e test");
console.log(`session: ${session.id}`);

// Build the full agent context (provider + ptero client + workspace)
const { provider, ctx } = await buildAgentContext(db, server.uuid, false);

// 3. Run a real turn — the agent will use tools against the live panel
console.log("\n--- turn 1: read server status ---");
const r1 = await runSessionTurn(
  { db, provider, ctx, sessionId: session.id },
  "What server are you bound to? Read the latest log entries and tell me: is the server running, and what was the most recent player activity?"
);
console.log(`reply: ${r1.reply.slice(0, 500)}`);
console.log(`compacted: ${r1.compacted}`);

// 4. Second turn — tests history packing (assistant w/ tool calls + tool results)
console.log("\n--- turn 2: follow-up with history ---");
const r2 = await runSessionTurn(
  { db, provider, ctx, sessionId: session.id },
  "Based on what you just read, give me a one-line health assessment."
);
console.log(`reply: ${r2.reply.slice(0, 500)}`);

db.close();
console.log("\nP1 e2e: DONE");
