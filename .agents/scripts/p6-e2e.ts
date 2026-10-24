// P6 e2e: first real CLI turn through the daemon's CLI path.
// Tests: P5 (goose MCP registration → compiled exe), P6 (env scrubbing),
// and the CLI agent's ability to use coalesce MCP tools against the live panel.
import { join } from "node:path";
import { initDb } from "../../apps/daemon/src/db";
import { getSetting, setSetting, createSession, listServers, addMessage, touchSession } from "../../apps/daemon/src/db/queries";
import { runCliAgent } from "../../apps/daemon/src/agent/detect";
import { buildCliContextPrefix } from "../../apps/daemon/src/agent/policy";
import { getWorkspace } from "../../apps/daemon/src/db/queries";
import { readSetup, openWorkspace } from "../../apps/daemon/src/workspace";

const db = initDb(join(process.env.APPDATA ?? ".", "coalesce", "coalesce.db"));

// 1. Check/set the CLI agent
const cli = getSetting(db, "agent.cli") ?? "goose";
console.log(`cli agent: ${cli}`);
setSetting(db, "agent.cli", cli);

// 2. Pick a server + create a session
const servers = listServers(db);
const server = servers.find((s) => s.name.includes("LUCKYSMP")) ?? servers[0];
console.log(`target: ${server.name} (${server.uuid})`);
const session = createSession(db, server.uuid, "P6 CLI e2e");
console.log(`session: ${session.id}`);

// 3. Build the prompt (same as the daemon's CLI turn path)
const wsRow = getWorkspace(db, server.uuid);
const setup = wsRow ? readSetup(openWorkspace(wsRow.path)) : {};
const prompt = `${buildCliContextPrefix(server.uuid, setup)}\n\n[Task]\nUse the coalesce MCP tools to check the status of the bound server. List the server name and whether it is running. Reply in one sentence.`;
console.log(`\nprompt (first 200 chars):\n${prompt.slice(0, 200)}...`);

// 4. Set a sensitive env var to verify P6 scrubbing
process.env.COALESCE_LLM_API_KEY = "sk-must-not-leak-p6";

// 5. Run the CLI turn
console.log("\n--- running CLI turn (goose) ---");
const start = Date.now();
try {
  addMessage(db, session.id, "user", prompt);
  const reply = await runCliAgent(cli, prompt, getSetting(db, "agent.model") || undefined, 120_000);
  addMessage(db, session.id, "assistant", reply);
  touchSession(db, session.id);
  console.log(`\nreply (${Date.now() - start}ms):\n${reply.slice(0, 800)}`);
  console.log(`\nreply mentions LUCKYSMP: ${reply.includes("LUCKYSMP") || reply.includes("LuckySMP")}`);
  console.log(`reply mentions running: ${/running|online|active/i.test(reply)}`);
  console.log(`reply contains leaked key: ${reply.includes("sk-must-not-leak-p6")}`);
} catch (e) {
  console.error(`CLI turn failed: ${e instanceof Error ? e.message : String(e)}`);
  console.error("This is expected if goose can't reach its own LLM provider or the MCP exe isn't registered.");
}

delete process.env.COALESCE_LLM_API_KEY;
db.close();
console.log("\nP6 CLI e2e: DONE");
