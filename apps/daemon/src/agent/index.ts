import type { Db } from "../db";
import type { AgentTask } from "@coalesce/shared";

/**
 * Agent orchestrator stub. Full tool-calling loop (LLM reasoning →
 * Pterodactyl actions → verification) not implemented yet.
 */
export async function runAgent(db: Db, task: AgentTask): Promise<void> {
  const memories = db
    .query("SELECT kind, content FROM server_memories WHERE server_uuid = ?")
    .all(task.serverUuid);
  console.log(`[agent] task "${task.prompt}" with ${memories.length} memories`);
  // ponytail: no LLM loop yet; add tool registry + provider SDK when wiring real tasks.
  db.query(
    "INSERT INTO execution_logs (server_uuid, task, summary, status, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(task.serverUuid, task.prompt, "stub run", "failed", new Date().toISOString());
}
