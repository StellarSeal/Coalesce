// Shared ACP-turn helper and ACP-capable harness adapters (Goose, OpenCode, Antigravity,
// plus optional codex-acp / claude-agent-acp bridges) with automatic CLI fallback.
// Set COALESCE_DISABLE_ACP=1 to force the non-ACP CLI path.

import { existsSync } from "node:fs";
import type { HarnessCapabilities, HarnessInfo } from "@coalesce/shared";
import { detectAgents, listAgentModels, resolveCmd, runCliAgent, type AgentCliDef } from "../agent/detect";
import { backendSessionExists, deleteBackendSession, gooseAcpDelete, resolveRef } from "../agent/cli-session";
import { findMcpExe, MCP_ENV_KEYS, OPENCODE_DENY } from "../agent/boundary";
import { logger } from "../log";
import { AcpClient, type AcpMcpServerConfig, type AcpPermissionHandler } from "./acp-client";
import type { HarnessAdapter, HarnessTurnRequest, HarnessTurnResult } from "./types";

export interface AcpAdapterConfig {
  def: AgentCliDef;
  acpArgs?: string[];
  /** Override executable resolution (used by tests). */
  resolveExecutable?: () => string | null;
  /** Override legacy CLI fallback (used by tests). */
  legacyRun?: typeof runCliAgent;
  /** Optional permission handler factory for ACP turns. */
  permissionHandler?: AcpPermissionHandler;
  /** Override MCP sidecar lookup (used by tests). */
  findMcp?: () => string | null;
}

export const isAcpDisabled = (): boolean => process.env.COALESCE_DISABLE_ACP === "1";

function resolveEnvOverride(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return existsSync(trimmed) ? trimmed : resolveCmd(trimmed);
}

/** Resolve external `codex-acp` bridge binary (or COALESCE_CODEX_ACP_CMD override). */
export function resolveCodexAcpCmd(): string | null {
  return resolveEnvOverride(process.env.COALESCE_CODEX_ACP_CMD) ?? resolveCmd("codex-acp");
}

/** Resolve external `claude-agent-acp` / `claude-code-acp` bridge binary (or COALESCE_CLAUDE_ACP_CMD override). */
export function resolveClaudeAcpCmd(): string | null {
  return (
    resolveEnvOverride(process.env.COALESCE_CLAUDE_ACP_CMD) ??
    resolveCmd("claude-agent-acp") ??
    resolveCmd("claude-code-acp")
  );
}

export function buildMcpServers(
  env: Record<string, string> | undefined,
  findMcp: () => string | null
): AcpMcpServerConfig[] {
  const mcpExe = findMcp();
  if (!mcpExe || !env?.COALESCE_PANEL_URL || !env?.COALESCE_CRED_REF) return [];
  const forwarded = Object.entries(env)
    .filter(([k]) => MCP_ENV_KEYS.has(k))
    .map(([name, value]) => ({ name, value }));
  return [{ name: "coalesce", command: mcpExe, args: [], env: forwarded }];
}

export type RunAcpTurnOutcome =
  | { ok: true; result: HarnessTurnResult }
  | { ok: false; handshakeComplete: boolean; error: unknown };

/** Execute one ACP stdio turn with session resume fallback and guaranteed child cleanup. */
export async function runAcpTurn(opts: {
  command: string;
  args: string[];
  req: HarnessTurnRequest;
  env: Record<string, string>;
  findMcp: () => string | null;
  permissionHandler?: AcpPermissionHandler;
}): Promise<RunAcpTurnOutcome> {
  const { command, args, req, env, findMcp, permissionHandler } = opts;
  const mcpServers = buildMcpServers(env, findMcp);
  const cwd = req.cwd ?? process.cwd();

  const client = new AcpClient({
    command,
    args,
    cwd,
    env,
    permissionHandler: req.permissionHandler ?? permissionHandler,
    defaultTimeoutMs: req.timeoutMs,
  });

  let sessionId: string | null = req.sessionRef ?? null;
  let handshakeComplete = false;
  try {
    await client.initialize();
    if (sessionId) {
      try {
        await client.loadSession({ sessionId, cwd, mcpServers });
      } catch {
        sessionId = (await client.newSession({ cwd, mcpServers })).sessionId;
      }
    } else {
      sessionId = (await client.newSession({ cwd, mcpServers })).sessionId;
    }
    if (req.model) {
      await client.setModel(sessionId, req.model).catch(() => {});
    }
    handshakeComplete = true;
    const { reply } = await client.prompt(sessionId, req.prompt, {
      onEvent: req.onEvent,
      signal: req.signal,
      timeoutMs: req.timeoutMs,
    });
    return { ok: true, result: { reply, sessionRef: sessionId } };
  } catch (error) {
    return { ok: false, handshakeComplete, error };
  } finally {
    await client.close();
  }
}

export function createAcpHarnessAdapter(cfg: AcpAdapterConfig): HarnessAdapter {
  const { def } = cfg;
  const resolveExe = cfg.resolveExecutable ?? (() => resolveCmd(def.cmd));
  const legacyRun = cfg.legacyRun ?? runCliAgent;
  const findMcp = cfg.findMcp ?? findMcpExe;
  const baseAcpArgs = cfg.acpArgs ?? ["acp"];

  const acpCapabilities: HarnessCapabilities = {
    acp: true,
    streaming: true,
    sessionResume: true,
    sessionDelete: true,
    modelListing: def.listModelsCmds.length > 0,
    permissionBridge: true,
    mcpIsolation: true,
  };

  return {
    id: def.id,
    name: def.name,
    get transport() {
      return isAcpDisabled() ? (def.streamJson ? "cli-stream" : "cli-oneshot") : "acp";
    },
    verified: def.verified,
    get capabilities() {
      return isAcpDisabled() ? { ...acpCapabilities, acp: false } : { ...acpCapabilities };
    },
    async probe(): Promise<HarnessInfo> {
      const detected = (await detectAgents()).find((a) => a.id === def.id);
      const installed = detected?.installed === true;
      const disabled = isAcpDisabled();
      return {
        id: def.id,
        name: def.name,
        transport: disabled ? (def.streamJson ? "cli-stream" : "cli-oneshot") : "acp",
        installed,
        verified: def.verified,
        readiness: !installed ? "missing" : def.verified ? "ready" : "installed_unverified",
        version: detected?.version ?? null,
        path: detected?.path ?? null,
        capabilities: { ...acpCapabilities, acp: !disabled },
      };
    },
    ...(def.listModelsCmds.length > 0 ? { listModels: () => listAgentModels(def.id) } : {}),
    async runTurn(req: HarnessTurnRequest): Promise<HarnessTurnResult> {
      const runFallback = async (reason?: string): Promise<HarnessTurnResult> => {
        if (reason) {
          logger.warn("acp unavailable; falling back to legacy cli runner", { harness: def.id, reason });
        }
        const reply = await legacyRun(
          def.id,
          req.prompt,
          req.model,
          req.timeoutMs,
          req.onEvent,
          req.extraArgs,
          req.cwd,
          req.env,
          req.signal
        );
        return { reply, sessionRef: req.sessionRef ?? null };
      };

      if (isAcpDisabled()) {
        return runFallback();
      }

      const exe = resolveExe();
      if (!exe) {
        return runFallback(`${def.cmd} executable not found`);
      }

      const env: Record<string, string> = { ...(req.env ?? {}) };
      if (def.id === "opencode" && !env.OPENCODE_PERMISSION) {
        env.OPENCODE_PERMISSION = JSON.stringify(OPENCODE_DENY);
      }

      const outcome = await runAcpTurn({
        command: exe,
        args: baseAcpArgs,
        req,
        env,
        findMcp,
        permissionHandler: cfg.permissionHandler,
      });
      if (outcome.ok) return outcome.result;
      if (!outcome.handshakeComplete && !req.signal?.aborted) {
        return runFallback(outcome.error instanceof Error ? outcome.error.message : String(outcome.error));
      }
      throw outcome.error;
    },
    sessionExists: (ref: string, cwd?: string) => backendSessionExists(def.id, ref, cwd),
    resolveSessionRef: (sessionId: string, cwd?: string) => resolveRef(def.id, sessionId, cwd),
    async deleteSession(ref: string, cwd?: string): Promise<void> {
      if (def.id === "goose" && !isAcpDisabled()) {
        try {
          await gooseAcpDelete(ref, cwd);
          return;
        } catch (e) {
          logger.warn("goose acp delete failed; falling back to cli-session", { error: String(e) });
        }
      }
      await deleteBackendSession(def.id, ref, cwd);
    },
  };
}
