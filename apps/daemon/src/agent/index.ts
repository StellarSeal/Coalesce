// Agent entrypoint: wires config, credentials, Pterodactyl client, provider, and the task loop.

import type { Db } from "../db";
import type { AgentTask } from "@coalesce/shared";
import { getServer } from "../db/queries";
import { getStoredCredential } from "../security/credentials";
import { PterodactylClient } from "../api/pterodactyl";
import { ensureWorkspace } from "../workspace";
import { createProvider, type LlmConfig } from "./provider";
import { runTask } from "./loop";
import { logger } from "../log";

// ponytail: LLM key from env only; add Credential Manager ref (COALESCE_LLM_KEYREF) when desktop settings UI lands.
function llmConfig(): LlmConfig {
  const apiKey = process.env.COALESCE_LLM_API_KEY;
  const model = process.env.COALESCE_LLM_MODEL ?? "gpt-4o";
  if (!apiKey) throw new Error("COALESCE_LLM_API_KEY not set");
  return { apiKey, model, baseUrl: process.env.COALESCE_LLM_BASE_URL };
}

export async function runAgent(db: Db, task: AgentTask): Promise<{ summary: string; status: string }> {
  const profile = getServer(db, task.serverUuid);
  if (!profile) throw new Error(`no server profile for uuid ${task.serverUuid}`);

  const panelToken = getStoredCredential(profile.credentialsRef);
  const client = new PterodactylClient(profile.panelUrl, panelToken);
  const provider = createProvider(llmConfig());
  const ws = ensureWorkspace(db, task.serverUuid);

  logger.info("agent task start", { task: task.prompt, server: task.serverUuid });
  const result = await runTask(
    { db, provider, ctx: { client, db, uuid: task.serverUuid, ws, confirmDestructive: task.confirmDestructive === true } },
    task
  );
  logger.info("agent task done", { status: result.status });
  return result;
}
