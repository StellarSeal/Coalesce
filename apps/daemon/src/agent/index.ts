// Agent entrypoint: wires config, credentials, Pterodactyl client, provider, and the task loop.

import type { Db } from "../db";
import type { AgentTask, ProviderStatus, ProviderSource } from "@coalesce/shared";
import { getServer, getSetting } from "../db/queries";
import { getSecret } from "../security/secrets";
import { PterodactylClient } from "../api/pterodactyl";
import { ensureWorkspace } from "../workspace";
import { createProvider, checkProvider, type LlmConfig } from "./provider";
import { runTask } from "./loop";
import type { ToolCtx } from "./tools";
import { logger } from "../log";

interface StoredLlm extends LlmConfig {
  provider: string;
  source: ProviderSource;
}

/** LLM config resolution: env wins (dev escape hatch), else onboarding-stored settings. */
async function storedLlm(db: Db): Promise<StoredLlm> {
  if (process.env.COALESCE_LLM_API_KEY) {
    return {
      apiKey: process.env.COALESCE_LLM_API_KEY,
      model: process.env.COALESCE_LLM_MODEL ?? "gpt-4o",
      baseUrl: process.env.COALESCE_LLM_BASE_URL,
      provider: getSetting(db, "llm.provider") ?? "env",
      source: "env",
    };
  }
  let apiKey = "";
  try {
    apiKey = await getSecret("llm/api-key");
  } catch {
    // not stored yet — onboarding will add it
  }
  return {
    apiKey,
    model: getSetting(db, "llm.model") ?? "gpt-4o",
    baseUrl: getSetting(db, "llm.base-url") || undefined,
    provider: getSetting(db, "llm.provider") ?? "",
    source: apiKey ? "store" : "none",
  };
}

export async function providerStatus(db: Db): Promise<ProviderStatus> {
  const c = await storedLlm(db);
  return {
    configured: c.source !== "none",
    provider: c.provider,
    model: c.model,
    baseUrl: c.baseUrl ?? null,
    source: c.source,
  };
}

/** Onboarding connectivity probe. `override` tests unsaved form values; omitted = stored config. */
export async function checkProviderConnection(
  db: Db,
  override?: { apiKey?: string; model?: string; baseUrl?: string }
): Promise<{ ok: boolean; detail: string }> {
  if (override?.apiKey) {
    return checkProvider({
      apiKey: override.apiKey,
      model: override.model ?? "gpt-4o",
      baseUrl: override.baseUrl,
    });
  }
  const s = await storedLlm(db);
  if (!s.apiKey) return { ok: false, detail: "no provider configured — add an API key first" };
  return checkProvider(s);
}

/** Build provider + tool context for a server. Shared by the CLI --task trigger and chat sessions. */
export async function buildAgentContext(db: Db, serverUuid: string) {
  const profile = getServer(db, serverUuid);
  if (!profile) throw new Error(`no server profile for uuid ${serverUuid}`);
  const llm = await storedLlm(db);
  if (!llm.apiKey) {
    throw new Error("LLM provider not configured — finish onboarding or set COALESCE_LLM_API_KEY");
  }
  const panelToken = await getSecret(profile.credentialsRef);
  const client = new PterodactylClient(profile.panelUrl, panelToken);
  const provider = createProvider(llm);
  const ws = ensureWorkspace(db, serverUuid);
  const ctx: ToolCtx = { client, db, uuid: serverUuid, serverId: profile.serverId, ws };
  return { provider, ctx };
}

/** Headless task run (CLI --task). No live run, so destructive tools stay blocked. */
export async function runAgent(db: Db, task: AgentTask): Promise<{ summary: string; status: string }> {
  const { provider, ctx } = await buildAgentContext(db, task.serverUuid);

  logger.info("agent task start", { promptChars: task.prompt.length, server: task.serverUuid });
  const result = await runTask(
    { db, provider, ctx },
    task
  );
  logger.info("agent task done", { status: result.status });
  return result;
}
