// Knowledge-fetch orchestration router: persists the preferred low-cost worker
// harness/model, ranks available low-cost models across ready harnesses, and
// builds strictly read-only (planMode: true) discovery shard runners.

import type {
  HarnessInfo,
  KnowledgeOrchestratorConfig,
  LowCostModelCandidate,
  ServerProfile,
} from "@coalesce/shared";
import type { Db } from "../db";
import { getSetting, setSetting } from "../db/queries";
import { turnBoundary } from "../agent/boundary";
import { issueTurnToken, revokeTurnToken } from "../agent/mcp-approval";
import { createCoalescePermissionBridge } from "../harness/acp-client";
import { getHarness } from "../harness/registry";
import type { DiscoveryShardRunner } from "../swarm/discovery";

export const KNOWLEDGE_ORCHESTRATOR_SETTING_KEY = "orchestrator.knowledge";

const DEFAULT_CONFIG: KnowledgeOrchestratorConfig = {
  harnessId: null,
  model: null,
  autoRoute: false,
};

export function getKnowledgeOrchestratorConfig(db: Db): KnowledgeOrchestratorConfig {
  const raw = getSetting(db, KNOWLEDGE_ORCHESTRATOR_SETTING_KEY);
  if (!raw) return { ...DEFAULT_CONFIG };
  try {
    const parsed = JSON.parse(raw) as Partial<KnowledgeOrchestratorConfig>;
    return {
      harnessId: typeof parsed.harnessId === "string" && parsed.harnessId.trim() ? parsed.harnessId.trim() : null,
      model: typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : null,
      autoRoute: parsed.autoRoute === true,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function setKnowledgeOrchestratorConfig(
  db: Db,
  input: KnowledgeOrchestratorConfig
): KnowledgeOrchestratorConfig {
  const saved: KnowledgeOrchestratorConfig = {
    harnessId: input.harnessId?.trim() || null,
    model: input.model?.trim() || null,
    autoRoute: input.autoRoute === true,
  };
  setSetting(db, KNOWLEDGE_ORCHESTRATOR_SETTING_KEY, JSON.stringify(saved));
  return saved;
}

const LOW_COST_PATTERNS: Array<{ re: RegExp; score: number; reason: string }> = [
  { re: /flash[-_.]?lite/i, score: 100, reason: "Ultra-low-cost flash-lite tier" },
  { re: /\bnano\b/i, score: 95, reason: "Low-cost nano model" },
  { re: /gpt-5[-_.]?mini|gpt-4o[-_.]?mini|o4[-_.]?mini/i, score: 92, reason: "Low-cost OpenAI mini tier" },
  { re: /claude[-_.]?haiku|\bhaiku\b/i, score: 90, reason: "Low-cost Claude Haiku tier" },
  { re: /gemini[-_.]?2\.[05][-_.]?flash|\bflash\b/i, score: 88, reason: "Fast low-cost flash tier" },
  { re: /\bmini\b/i, score: 80, reason: "Compact mini model" },
  { re: /deepseek[-_.]?chat/i, score: 78, reason: "Cost-efficient DeepSeek chat model" },
  { re: /\bsmall\b|\bfast\b/i, score: 72, reason: "Small/fast model tier" },
  { re: /\bqwen\b|\bllama\b/i, score: 65, reason: "Open-weight efficient model family" },
];

export function classifyLowCostModel(model: string): {
  score: number;
  tier: "low-cost" | "standard";
  reason: string;
} {
  for (const rule of LOW_COST_PATTERNS) {
    if (rule.re.test(model)) {
      return { score: rule.score, tier: "low-cost", reason: rule.reason };
    }
  }
  return { score: 10, tier: "standard", reason: "Standard model tier" };
}

export function suggestLowCostModels(
  harnesses: HarnessInfo[],
  modelsByHarness: Record<string, string[]>
): LowCostModelCandidate[] {
  const readyMap = new Map<string, string>();
  for (const h of harnesses) {
    if (h.installed && h.verified && h.readiness === "ready") {
      readyMap.set(h.id, h.name);
    }
  }
  // Include native provider if caller explicitly supplied models for it.
  if (modelsByHarness.native?.length && !readyMap.has("native")) {
    readyMap.set("native", "Coalesce Native");
  }

  const scored: Array<LowCostModelCandidate & { score: number }> = [];
  for (const [harnessId, harnessName] of readyMap.entries()) {
    const models = modelsByHarness[harnessId] ?? [];
    for (const model of models) {
      const cls = classifyLowCostModel(model);
      scored.push({
        harnessId,
        harnessName,
        model,
        tier: cls.tier,
        reason: cls.reason,
        score: cls.score,
      });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const h = a.harnessId.localeCompare(b.harnessId);
    if (h !== 0) return h;
    return a.model.localeCompare(b.model);
  });

  return scored.map(({ score: _score, ...rest }) => rest);
}

export interface HarnessDiscoveryRunnerOptions {
  db: Db;
  server: ServerProfile;
  harnessId: string;
  model?: string | null;
  ipcPort: number;
  workspacePath?: string;
  getHarnessFn?: typeof getHarness;
}

/**
 * Create a strictly read-only (planMode: true) discovery shard runner backed by
 * a configured external harness adapter. Fails closed if the harness cannot be
 * isolated/gated.
 */
export function createHarnessDiscoveryRunner(opts: HarnessDiscoveryRunnerOptions): DiscoveryShardRunner {
  const resolveHarness = opts.getHarnessFn ?? getHarness;
  return async (shard, signal) => {
    const adapter = resolveHarness(opts.harnessId);
    if (!adapter?.runTurn) {
      throw new Error(`harness '${opts.harnessId}' is unavailable for knowledge discovery`);
    }
    const serverUuid = opts.server.uuid;
    const serverId = opts.server.serverId || serverUuid;
    const runId = `swarm-${shard.id}-${Date.now()}`;
    const ipcUrl = `http://127.0.0.1:${opts.ipcPort}`;
    const turnToken = issueTurnToken({
      serverUuid,
      serverId,
      runId,
      planMode: true,
    });
    let boundaryCleanup: (() => void) | undefined;
    try {
      const boundary = turnBoundary(opts.harnessId, {
        panelUrl: opts.server.panelUrl,
        credentialsRef: opts.server.credentialsRef,
        serverUuid,
        runId,
        planMode: true,
        ipcUrl,
        turnToken,
      });
      boundaryCleanup = boundary.cleanup;
      if (boundary.refused) {
        throw new Error(boundary.refused);
      }
      const env = boundary.gated
        ? { ...boundary.env, COALESCE_IPC_URL: ipcUrl, COALESCE_TURN_TOKEN: turnToken }
        : boundary.env;
      const permissionHandler = createCoalescePermissionBridge({
        db: opts.db,
        serverUuid,
        serverId,
        runId,
        planMode: true,
        signal,
      });
      const prompt = [
        `[Read-Only Knowledge Discovery Shard: ${shard.id}]`,
        `Server: ${opts.server.name} (${serverUuid})`,
        shard.prompt,
        "Format your output as concise Markdown using [observed], [owner], or [inferred] claim tags. Do not make any changes to the server.",
        boundary.disclosure,
      ]
        .filter(Boolean)
        .join("\n\n");
      const res = await adapter.runTurn({
        prompt,
        model: opts.model ?? undefined,
        cwd: opts.workspacePath,
        env,
        extraArgs: boundary.argv,
        signal,
        permissionHandler,
      });
      const content = res.reply?.trim();
      return {
        title: shard.title,
        content: content || `# ${shard.title}\n\n- [inferred] No output returned by \`${opts.harnessId}\` for shard \`${shard.id}\`.`,
      };
    } finally {
      boundaryCleanup?.();
      revokeTurnToken(turnToken);
    }
  };
}
