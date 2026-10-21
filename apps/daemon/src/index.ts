import { initDb } from "./db";
import { runAgent } from "./agent";

const db = initDb("coalesce.db");
console.log("[coalesce] daemon ready — db initialized");

// ponytail: no IPC/HTTP server yet; wire Tauri IPC here when desktop lands.
if (process.argv.includes("--task")) {
  const prompt = process.argv[process.argv.indexOf("--task") + 1] ?? "";
  const serverUuid = process.env.COALESCE_SERVER_UUID ?? "";
  await runAgent(db, { id: crypto.randomUUID(), serverUuid, prompt, createdAt: new Date().toISOString() });
}
