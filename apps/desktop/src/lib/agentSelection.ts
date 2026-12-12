import type { AgentCliInfo, AgentCurrent, ChatSession } from "@coalesce/shared";

/** Auto-select only verified, installed CLIs so unsupported harnesses are never picked by default. */
export function pickFirstVerifiedCli(clis: AgentCliInfo[]): AgentCliInfo | undefined {
  return clis.find((c) => c.installed && c.verified);
}

/** Resolve the freshest session record from the list so bindings stay current after refresh. */
export function resolveActiveSession(
  sessions: ChatSession[],
  activeSession: ChatSession | null
): ChatSession | null {
  if (!activeSession) return null;
  return sessions.find((s) => s.id === activeSession.id) ?? activeSession;
}

/** Global model validation applies only to unbound conversations; bound ones keep their own harness/model. */
export function needsGlobalModel(
  session: Pick<ChatSession, "agentCli"> | null | undefined,
  agentSel: AgentCurrent
): boolean {
  if (session?.agentCli?.trim()) return false;
  return Boolean(agentSel.id && !agentSel.model?.trim());
}

/** Human-readable label for a conversation's effective backend binding, or null if unbound/native. */
export function formatBoundAgentLabel(
  session: Pick<ChatSession, "agentCli" | "agentModel"> | null | undefined,
  clis: AgentCliInfo[]
): string | null {
  const cliId = session?.agentCli?.trim();
  if (!cliId) return null;
  const display = clis.find((c) => c.id === cliId)?.name ?? cliId;
  const model = session?.agentModel?.trim();
  return model ? `${display} · ${model}` : display;
}
