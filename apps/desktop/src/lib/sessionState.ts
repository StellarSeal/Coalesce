import type { AgentEventPayload } from "./ipc";

export interface SessionLiveState {
  liveText: Record<string, string>;
  thoughts: Record<string, string[]>;
  pendingUser: Record<string, string>;
  approvals: Record<string, AgentEventPayload[]>;
  /** Maps native runId -> owning sessionId (approval events carry taskId = runId). */
  runToSession: Record<string, string>;
}

export const EMPTY_SESSION_LIVE_STATE: SessionLiveState = {
  liveText: {},
  thoughts: {},
  pendingUser: {},
  approvals: {},
  runToSession: {},
};

const GLOBAL_APPROVAL_KEY = "__global__";

function omitKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

function omitSessionRuns(map: Record<string, string>, sessionId: string): Record<string, string> {
  let changed = false;
  const next: Record<string, string> = {};
  for (const [runId, sid] of Object.entries(map)) {
    if (sid === sessionId) changed = true;
    else next[runId] = sid;
  }
  return changed ? next : map;
}

export function clearSessionTurnState(state: SessionLiveState, sessionId: string): SessionLiveState {
  return {
    liveText: omitKey(state.liveText, sessionId),
    thoughts: omitKey(state.thoughts, sessionId),
    pendingUser: omitKey(state.pendingUser, sessionId),
    approvals: omitKey(state.approvals, sessionId),
    runToSession: omitSessionRuns(state.runToSession, sessionId),
  };
}

export function setPendingUser(state: SessionLiveState, sessionId: string, text: string | null): SessionLiveState {
  if (text === null) return { ...state, pendingUser: omitKey(state.pendingUser, sessionId) };
  return { ...state, pendingUser: { ...state.pendingUser, [sessionId]: text } };
}

export function applyAgentEvent(state: SessionLiveState, ev: AgentEventPayload): SessionLiveState {
  const sid = ev.taskId;
  if (ev.type === "agent:task_start" && sid) {
    const runToSession =
      ev.runId && ev.runId !== sid
        ? { ...state.runToSession, [ev.runId]: sid }
        : state.runToSession;
    return {
      ...state,
      liveText: omitKey(state.liveText, sid),
      thoughts: omitKey(state.thoughts, sid),
      runToSession,
    };
  }
  if (ev.type === "agent:thought" && sid && typeof ev.text === "string") {
    const prev = state.thoughts[sid] ?? [];
    return {
      ...state,
      thoughts: { ...state.thoughts, [sid]: [...prev, ev.text] },
      liveText: omitKey(state.liveText, sid),
    };
  }
  if (ev.type === "agent:text_delta" && sid && typeof ev.text === "string") {
    return {
      ...state,
      liveText: { ...state.liveText, [sid]: ev.text },
    };
  }
  if (ev.type === "agent:done" && sid) {
    return clearSessionTurnState(state, sid);
  }
  if (ev.type === "agent:approval_request") {
    const key =
      ev.sessionId ||
      (ev.runId && state.runToSession[ev.runId]) ||
      (sid && state.runToSession[sid]) ||
      sid ||
      GLOBAL_APPROVAL_KEY;
    const queue = state.approvals[key] ?? [];
    if (ev.approvalId && queue.some((a) => a.approvalId === ev.approvalId)) return state;
    return {
      ...state,
      approvals: { ...state.approvals, [key]: [...queue, ev] },
    };
  }
  if (ev.type === "agent:approval_resolved" && ev.approvalId) {
    let changed = false;
    const nextApprovals: Record<string, AgentEventPayload[]> = {};
    for (const [key, list] of Object.entries(state.approvals)) {
      const filtered = list.filter((a) => a.approvalId !== ev.approvalId);
      if (filtered.length !== list.length) changed = true;
      if (filtered.length > 0) nextApprovals[key] = filtered;
    }
    return changed ? { ...state, approvals: nextApprovals } : state;
  }
  return state;
}

export function selectSessionLive(
  state: SessionLiveState,
  sessionId: string | null | undefined,
  activeBusy: boolean
): {
  liveText: string | undefined;
  thoughts: string[];
  pendingUserText: string | null;
  pendingApproval: AgentEventPayload | null;
} {
  if (!sessionId) {
    return { liveText: undefined, thoughts: [], pendingUserText: null, pendingApproval: null };
  }
  return {
    liveText: activeBusy ? state.liveText[sessionId] : undefined,
    thoughts: activeBusy ? state.thoughts[sessionId] ?? [] : [],
    pendingUserText: activeBusy ? state.pendingUser[sessionId] ?? null : null,
    // Strictly scoped to the active session so approvals never leak across tabs.
    pendingApproval: state.approvals[sessionId]?.[0] ?? null,
  };
}
