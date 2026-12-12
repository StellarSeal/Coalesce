// ACP-capable harness adapters for Goose and OpenCode with automatic legacy CLI fallback.
// Set COALESCE_DISABLE_ACP=1 to force the legacy CLI path.

import type { HarnessCapabilities, HarnessInfo } from "@coalesce/shared";
import { detectAgents, listAgentModels, resolveCmd, runCliAgent, type AgentCliDef } from "../agent/detect";
import { backendSessionExists, deleteBackendSession, gooseAcpDelete, resolveRef } from "../agent/cli-session";
import { findMcpExe, OPENCODE_DENY } from "../agent/boundary";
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

const isAcpDisabled = (): boolean => process.env.COALESCE_DISABLE_ACP === "1";

function buildMcpServers(
  env: Record<string, string> | undefined,
  findMcp: () => string | null
): AcpMcpServerConfig[] {
  const mcpExe = findMcp();
  if (!mcpExe || !env?.COALESCE_PANEL_URL || !env?.COALESCE_CRED_REF) return [];
  const forwarded = Object.entries(env)
    .filter(([k]) => k.startsWith("COALESCE_"))
    .map(([name, value]) => ({ name, value }));
  return [{ name: "coalesce", command: mcpExe, args: [], env: forwarded }];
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
      const mcpServers = buildMcpServers(env, findMcp);
      const cwd = req.cwd ?? process.cwd();

      const client = new AcpClient({
        command: exe,
        args: baseAcpArgs,
        cwd,
        env,
        permissionHandler: cfg.permissionHandler,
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
        return { reply, sessionRef: sessionId };
      } catch (e) {
        if (!handshakeComplete && !req.signal?.aborted) {
          return runFallback(e instanceof Error ? e.message : String(e));
        }
        throw e;
      } finally {
        await client.close();
      }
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
