// Harness adapter registry with truthful readiness and capability reporting.
// Default CLI-backed adapters are built from AGENT_CLIS + cli-session.ts; Phase 2.2/2.3
// ACP adapters can register/override cleanly through the same contract.

import type { AgentCliInfo, HarnessCapabilities, HarnessInfo, HarnessReadiness, HarnessTransport } from "@coalesce/shared";
import { AGENT_CLIS, detectAgents, listAgentModels, runCliAgent, type AgentCliDef } from "../agent/detect";
import { backendSessionExists, deleteBackendSession, resolveRef } from "../agent/cli-session";
import { createAcpHarnessAdapter } from "./acp-adapters";
import { createClaudeHarnessAdapter } from "./claude-adapter";
import { createCodexHarnessAdapter } from "./codex-adapter";
import type { HarnessAdapter } from "./types";

export function computeReadiness(info: {
  installed: boolean;
  verified: boolean;
  misconfigured?: boolean;
}): HarnessReadiness {
  if (!info.installed) return "missing";
  if (info.misconfigured) return "misconfigured";
  if (!info.verified) return "installed_unverified";
  return "ready";
}

function cliCapabilities(def: AgentCliDef): HarnessCapabilities {
  const gatedSession = def.id === "goose" || def.id === "opencode";
  return {
    acp: false, // Enabled truthfully by Phase 2.3 ACP adapters.
    streaming: Boolean(def.streamJson),
    sessionResume: gatedSession,
    sessionDelete: gatedSession,
    modelListing: def.listModelsCmds.length > 0,
    permissionBridge: gatedSession,
    mcpIsolation: gatedSession,
  };
}

function cliTransport(def: AgentCliDef): HarnessTransport {
  return def.streamJson ? "cli-stream" : "cli-oneshot";
}

function infoFromDetected(
  def: AgentCliDef,
  detected: AgentCliInfo | undefined,
  capabilities: HarnessCapabilities,
  transport: HarnessTransport
): HarnessInfo {
  const installed = detected?.installed === true;
  const verified = def.verified;
  const readiness = computeReadiness({ installed, verified });
  return {
    id: def.id,
    name: def.name,
    transport,
    installed,
    verified,
    readiness,
    version: detected?.version ?? null,
    path: detected?.path ?? null,
    capabilities: { ...capabilities },
    ...(installed && !verified
      ? { diagnostics: "Installed, but launch flags and session lifecycle are not yet verified." }
      : {}),
  };
}

function createCliAdapter(def: AgentCliDef): HarnessAdapter {
  const transport = cliTransport(def);
  const capabilities = cliCapabilities(def);
  const gatedSession = def.id === "goose" || def.id === "opencode";

  return {
    id: def.id,
    name: def.name,
    transport,
    verified: def.verified,
    capabilities,
    async probe(): Promise<HarnessInfo> {
      const all = await detectAgents();
      return infoFromDetected(
        def,
        all.find((a) => a.id === def.id),
        capabilities,
        transport
      );
    },
    ...(capabilities.modelListing ? { listModels: () => listAgentModels(def.id) } : {}),
    async runTurn(req) {
      const reply = await runCliAgent(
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
    },
    ...(gatedSession
      ? {
          sessionExists: (ref: string, cwd?: string) => backendSessionExists(def.id, ref, cwd),
          resolveSessionRef: (sessionId: string, cwd?: string) => resolveRef(def.id, sessionId, cwd),
          deleteSession: (ref: string, cwd?: string) => deleteBackendSession(def.id, ref, cwd),
        }
      : {}),
  };
}

export class HarnessRegistry {
  private readonly adapters = new Map<string, HarnessAdapter>();

  register(adapter: HarnessAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): HarnessAdapter | null {
    return this.adapters.get(id) ?? null;
  }

  list(): HarnessAdapter[] {
    return [...this.adapters.values()];
  }

  async probeAll(): Promise<HarnessInfo[]> {
    const out: HarnessInfo[] = [];
    for (const adapter of this.adapters.values()) {
      out.push(await adapter.probe());
    }
    return out;
  }
}

const defaultRegistry = new HarnessRegistry();
for (const def of AGENT_CLIS) {
  if (def.id === "goose" || def.id === "opencode" || def.id === "antigravity") {
    defaultRegistry.register(createAcpHarnessAdapter({ def, acpArgs: ["acp"] }));
  } else if (def.id === "claude") {
    defaultRegistry.register(createClaudeHarnessAdapter());
  } else if (def.id === "codex") {
    defaultRegistry.register(createCodexHarnessAdapter());
  } else {
    defaultRegistry.register(createCliAdapter(def));
  }
}

export function registerHarness(adapter: HarnessAdapter): void {
  defaultRegistry.register(adapter);
}

export function getHarness(id: string): HarnessAdapter | null {
  return defaultRegistry.get(id);
}

export function listHarnesses(): HarnessAdapter[] {
  return defaultRegistry.list();
}

/** Probe all registered harnesses, reusing a single detectAgents() pass for CLI adapters. */
export async function probeHarnesses(): Promise<HarnessInfo[]> {
  const detected = await detectAgents();
  const byId = new Map(detected.map((d) => [d.id, d]));
  const defById = new Map(AGENT_CLIS.map((d) => [d.id, d]));
  const out: HarnessInfo[] = [];
  for (const adapter of defaultRegistry.list()) {
    const def = defById.get(adapter.id);
    if (def && adapter.transport !== "acp") {
      out.push(infoFromDetected(def, byId.get(adapter.id), adapter.capabilities, adapter.transport));
    } else {
      out.push(await adapter.probe());
    }
  }
  return out;
}
