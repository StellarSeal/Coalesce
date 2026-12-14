import { lazy, memo, startTransition, Suspense, useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  detectKnowledgeFetchIntent,
  type ServerProfile,
  type ChatSession,
  type ChatMessage,
  type AgentCliInfo,
  type AgentCurrent,
  type KnowledgeOrchestratorConfig,
  type KnowledgeOrchestratorStatus,
  type PermissionMode,
} from "@coalesce/shared";
import {
  listServers,
  upsertServer,
  listSessions,
  createSession,
  deleteSessions,
  listMessages,
  sendMessage,
  compactSession,
  abortSession,
  daemonHealth,
  connectLogs,
  connectAgentEvents,
  getWorkspace,
  saveWorkspaceSetup,
  detectAgents,
  currentAgent,
  agentModels,
  selectAgent,
  storeCredential,
  grantApproval,
  denyApproval,
  pteroConnect,
  addAccessPoint,
  listAccessPoints,
  panelSlug,
  updateSession,
  getContextSettings,
  getKnowledgeOrchestratorConfig,
  saveKnowledgeOrchestratorConfig,
  runDiscoverySwarm,
  type AgentEventPayload,
  type WorkspaceInfo,
} from "./lib/ipc";
import {
  daemonLogStore,
  agentEventStore,
  createDeltaBatcher,
  useSessionTurnEvents,
} from "./lib/streamStore";
import {
  EMPTY_SESSION_LIVE_STATE,
  applyAgentEvent,
  setPendingUser,
  clearSessionTurnState,
  selectSessionLive,
  type SessionLiveState,
} from "./lib/sessionState";
import { runStartup, type StartupStage } from "./lib/startup";
import { resolveActiveSession, needsGlobalModel, formatBoundAgentLabel } from "./lib/agentSelection";
import { createRequestGuard } from "./lib/requestGuard";
import { applyPrefs, loadPrefs } from "./lib/prefs";
import { Toast } from "./components/ui";
import { Sidebar } from "./components/Sidebar";
import { Transcript } from "./components/Transcript";
import { Composer } from "./components/Composer";
import { ConsoleDrawer } from "./components/ConsoleDrawer";
import { BootSplash } from "./components/BootSplash";
import { SessionTabs, type TileState } from "./components/SessionTabs";
import { AppShell } from "./components/AppShell";
import { ApprovalInboxBanner } from "./components/ApprovalInboxBanner";
import type { AppViewId } from "./lib/navigation";

const OnboardingWizard = lazy(() =>
  import("./components/OnboardingWizard").then((m) => ({ default: m.OnboardingWizard }))
);

const SettingsModal = lazy(() =>
  import("./components/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const SetupModal = lazy(() =>
  import("./components/SetupModal").then((m) => ({ default: m.SetupModal }))
);
const DocsViewerModal = lazy(() =>
  import("./components/DocsViewerModal").then((m) => ({ default: m.DocsViewerModal }))
);
const KnowledgeFetchModal = lazy(() =>
  import("./components/KnowledgeFetchModal").then((m) => ({ default: m.KnowledgeFetchModal }))
);
const OverviewView = lazy(() =>
  import("./views/OverviewView").then((m) => ({ default: m.OverviewView }))
);
const ConsoleView = lazy(() =>
  import("./views/ConsoleView").then((m) => ({ default: m.ConsoleView }))
);
const ActivityView = lazy(() =>
  import("./views/ActivityView").then((m) => ({ default: m.ActivityView }))
);
const KnowledgeView = lazy(() =>
  import("./views/KnowledgeView").then((m) => ({ default: m.KnowledgeView }))
);
const FilesSftpView = lazy(() =>
  import("./views/FilesSftpView").then((m) => ({ default: m.FilesSftpView }))
);
const TasksView = lazy(() =>
  import("./views/TasksView").then((m) => ({ default: m.TasksView }))
);
const ConnectionsView = lazy(() =>
  import("./views/ConnectionsView").then((m) => ({ default: m.ConnectionsView }))
);

/** Read-only side pane used when two sessions are tiled side-by-side. */
const TilePane = memo(function TilePane({
  session,
  messages,
  onFocus,
}: {
  session: ChatSession;
  messages: ChatMessage[];
  onFocus: () => void;
}) {
  return (
    <div className="tile-pane">
      <div className="tile-pane-header" onClick={onFocus}>
        <span className="tile-pane-title">{session.title}</span>
        <span className="tile-pane-hint">click to focus</span>
      </div>
      <Transcript messages={messages} loading={false} />
    </div>
  );
});

/** Splash never flashes: shown at least this long even if startup is instant. */
const MIN_SPLASH_MS = 350;

export default function App() {
  const [servers, setServers] = useState<ServerProfile[]>([]);
  const [activeServer, setActiveServer] = useState<ServerProfile | null>(null);

  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSession, setActiveSession] = useState<ChatSession | null>(null);
  const activeServerUuidRef = useRef<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeServerUuidRef.current = activeServer?.uuid ?? null;
  activeSessionIdRef.current = activeSession?.id ?? null;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Per-session turn state: a running turn blocks only its own session —
  // other sessions stay operable and switching loads their transcript.
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [daemonOnline, setDaemonOnline] = useState(false);

  // Per-session ephemeral live state (streamed text, thoughts, pending prompt, approvals).
  const [liveState, setLiveState] = useState<SessionLiveState>(EMPTY_SESSION_LIVE_STATE);
  // Sessions the operator asked to stop: distinguishes an intentional stop
  // from a genuine turn failure when the request unwinds.
  const stoppedSessions = useRef(new Set<string>());

  // Workspace & Setup state
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo | null>(null);
  const [showSetupModal, setShowSetupModal] = useState(false);
  const [showDocsModal, setShowDocsModal] = useState(false);

  // Act 2: boot animation, first-time wizard, tab tiling
  const [booting, setBooting] = useState(true);
  const [daemonReady, setDaemonReady] = useState(false);
  const [workspaceMounted, setWorkspaceMounted] = useState(false);
  const [bootStage, setBootStage] = useState<StartupStage>("daemon");
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootExiting, setBootExiting] = useState(false);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [showWizard, setShowWizard] = useState(false);
  const [showAgentCheck, setShowAgentCheck] = useState(false);
  const [tile, setTile] = useState<TileState | null>(null);
  const [activeView, setActiveView] = useState<AppViewId>("agent");
  const [tiledMessages, setTiledMessages] = useState<ChatMessage[]>([]);

  // Act 2c: agent CLI + model pickers (bar under the chatbar)
  const [agentClis, setAgentClis] = useState<AgentCliInfo[]>([]);
  const [agentSel, setAgentSel] = useState<AgentCurrent>({ id: null, model: null });
  const [models, setModels] = useState<string[]>([]);
  // Client settings + non-blocking error toast (replaces window.alert).
  const [showSettings, setShowSettings] = useState(false);
  const [contextLimit, setContextLimit] = useState(128000);
  const [toast, setToast] = useState<string | null>(null);
  const clearToast = useCallback(() => setToast(null), []);
  const [pendingKnowledgeFetch, setPendingKnowledgeFetch] = useState<{
    content: string;
    planMode: boolean;
    permissionMode: PermissionMode;
    reason: string;
    shards: string[];
    status: KnowledgeOrchestratorStatus;
  } | null>(null);
  const [knowledgeFetchBusy, setKnowledgeFetchBusy] = useState(false);
  const fail = useCallback(
    (what: string, err: unknown) =>
      setToast(`${what}: ${err instanceof Error ? err.message : String(err)}`),
    []
  );

  useEffect(() => {
    applyPrefs(loadPrefs());
  }, []);

  // Busy-set write helper + derived flag for the active session.
  const setBusySession = useCallback((id: string, on: boolean) => {
    setBusy((prev) => {
      if (on ? prev.has(id) : !prev.has(id)) return prev;
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const activeBusy = activeSession !== null && busy.has(activeSession.id);

  // Check daemon health
  const checkHealth = useCallback(async () => {
    try {
      const res = await daemonHealth();
      setDaemonOnline(res.ok);
    } catch {
      setDaemonOnline(false);
    }
  }, []);

  // Fetch servers (stable identity so WS init never tears down on server switch).
  const refreshServers = useCallback(async () => {
    try {
      const s = await listServers();
      setServers(s);
      setActiveServer((cur) => cur ?? s[0] ?? null);
    } catch {
      // daemon might be booting
    }
  }, []);

  const refreshServersRef = useRef(refreshServers);
  refreshServersRef.current = refreshServers;

  // Stale-response guards for async loads across rapid server/session/agent switches.
  const workspaceGuardRef = useRef(createRequestGuard());
  const messagesGuardRef = useRef(createRequestGuard());
  const tiledGuardRef = useRef(createRequestGuard());
  const modelsGuardRef = useRef(createRequestGuard());

  // Fetch workspace info
  const refreshWorkspace = useCallback(async (serverUuid: string) => {
    if (activeServerUuidRef.current !== serverUuid) return;
    const reqId = workspaceGuardRef.current.next();
    try {
      const ws = await getWorkspace(serverUuid);
      if (!workspaceGuardRef.current.isCurrent(reqId) || activeServerUuidRef.current !== serverUuid) return;
      setWorkspaceInfo(ws);
      // No forced setup screen: a server without customized setup just runs
      // on defaults (policy + target line). Per-server ⚙ in the sidebar opens it.
    } catch {
      if (!workspaceGuardRef.current.isCurrent(reqId) || activeServerUuidRef.current !== serverUuid) return;
      setWorkspaceInfo(null);
    }
  }, []);

  // Fetch sessions for active server. autoCreate: a freshly selected server
  // always lands in a ready session — no blocking "click + New" step.
  const sessionsReqRef = useRef(0);
  const refreshSessions = useCallback(async (serverUuid: string, autoCreate = false) => {
    if (activeServerUuidRef.current !== serverUuid) return;
    const reqId = ++sessionsReqRef.current;
    const isCurrent = () =>
      sessionsReqRef.current === reqId && activeServerUuidRef.current === serverUuid;
    try {
      let sess = await listSessions(serverUuid);
      if (!isCurrent()) return; // stale — server switched mid-flight
      if (sess.length === 0 && autoCreate) {
        try {
          const s = await createSession(serverUuid, "New chat");
          if (!isCurrent()) return;
          sess = [s];
        } catch {
          // daemon offline — composer falls back to send-time creation
        }
      }
      if (!isCurrent()) return;
      setSessions(sess);
      // Keep focus on the current session when it still exists (post-send
      // refresh must not yank the operator to another session).
      setActiveSession((cur) =>
        cur && sess.some((s) => s.id === cur.id) ? cur : sess[0] ?? null
      );
      if (sess.length === 0) setMessages([]);
    } catch {
      if (!isCurrent()) return;
      // Transient list failure (daemon restarting, network blip): keep the
      // sessions on screen. Wiping them collapsed the chat and its agent
      // status; only an explicit delete removes a session.
      fail("Could not refresh conversations", new Error("daemon unreachable"));
    }
  }, []);

  // Fetch messages for active session
  const refreshMessages = useCallback(async (sessionId: string) => {
    if (activeSessionIdRef.current !== sessionId) return;
    const reqId = messagesGuardRef.current.next();
    try {
      const msgs = await listMessages(sessionId);
      if (!messagesGuardRef.current.isCurrent(reqId) || activeSessionIdRef.current !== sessionId) return;
      setMessages(msgs);
    } catch {
      if (!messagesGuardRef.current.isCurrent(reqId) || activeSessionIdRef.current !== sessionId) return;
      setMessages([]);
    }
  }, []);

  // WS resync (daemon restart / reconnect): refetch canonical transcript state.
  // Skipped mid-turn — the send path refetches on completion anyway.
  const resyncRef = useRef<() => void>(() => {});
  resyncRef.current = () => {
    // Skipped while the active session runs a turn — the send path refetches
    // on completion; a mid-turn refetch would drop the optimistic message.
    if (activeSession && !busy.has(activeSession.id)) refreshMessages(activeSession.id);
  };

  // Init — gated on daemonReady so sockets and health polling never hammer loopback pre-boot.
  useEffect(() => {
    if (!daemonReady) return;
    checkHealth();
    refreshServers();

    const healthInterval = setInterval(checkHealth, 5000);

    const unLog = connectLogs((line) => {
      daemonLogStore.push(line);
    });

    const deltaBatcher = createDeltaBatcher((batch) => {
      setLiveState((prev) => {
        let next = prev;
        for (const item of batch) next = applyAgentEvent(next, item);
        return next;
      });
    });

    const flushAndApply = (ev: AgentEventPayload) => {
      const queued = deltaBatcher.drain();
      setLiveState((prev) => {
        let next = prev;
        for (const item of queued) next = applyAgentEvent(next, item);
        return applyAgentEvent(next, ev);
      });
    };

    const unAgent = connectAgentEvents(
      (ev) => {
        if (ev.type === "agent:task_start" && ev.taskId) {
          flushAndApply(ev);
          agentEventStore.push(ev);
          return;
        }
        if (ev.type === "agent:thought" && ev.taskId && typeof ev.text === "string") {
          deltaBatcher.enqueue(ev);
          return;
        }
        if (ev.type === "agent:done" && ev.taskId) {
          // Event-side completion: the HTTP send can hang on orphaned CLI
          // pipes; the status line must flip off the moment the turn is over.
          setBusySession(ev.taskId, false);
          flushAndApply(ev);
          return;
        }
        if (ev.type === "agent:text_delta" && ev.taskId && typeof ev.text === "string") {
          deltaBatcher.enqueue(ev);
          return;
        }
        if (ev.type === "agent:usage" && ev.taskId && typeof ev.contextTokens === "number") {
          // Live context size from the daemon — patch the session in place only if changed.
          setSessions((prev) => {
            let changed = false;
            const next = prev.map((s) => {
              if (s.id === ev.taskId && s.contextTokens !== ev.contextTokens) {
                changed = true;
                return { ...s, contextTokens: ev.contextTokens! };
              }
              return s;
            });
            return changed ? next : prev;
          });
          if (typeof ev.limit === "number") setContextLimit(ev.limit);
          return;
        }
        if (ev.type === "agent:approval_request" || ev.type === "agent:approval_resolved") {
          flushAndApply(ev);
        }
        agentEventStore.push(ev);
      },
      () => resyncRef.current()
    );

    return () => {
      clearInterval(healthInterval);
      deltaBatcher.cancel();
      unLog();
      unAgent();
    };
  }, [daemonReady, checkHealth, refreshServers, setBusySession]);

  // Server switch — clear dependent view synchronously so stale server state never stays interactive.
  useEffect(() => {
    sessionsReqRef.current += 1;
    messagesGuardRef.current.invalidate();
    workspaceGuardRef.current.invalidate();
    setSessions([]);
    setActiveSession(null);
    setMessages([]);
    setWorkspaceInfo(null);
    setTile(null);
    if (activeServer) {
      refreshSessions(activeServer.uuid, true);
      refreshWorkspace(activeServer.uuid);
    }
  }, [activeServer, refreshSessions, refreshWorkspace]);

  // Session switch — load the target transcript (busy or idle: durable rows
  // so far beat a stale foreign transcript). One exception: the send path
  // activating a fresh session keeps its optimistic user message.
  const skipNextLoadRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeSession) {
      setMessages([]);
      return;
    }
    if (skipNextLoadRef.current === activeSession.id) {
      skipNextLoadRef.current = null;
      return;
    }
    refreshMessages(activeSession.id);
    // activeBusy in deps: turn end (busy flip) refetches the canonical
    // transcript, replacing the optimistic message.
  }, [activeSession, activeBusy, refreshMessages]);

  // Real startup: wait for authenticated daemon health, then a successful
  // workspace query. Onboarding opens only when that query succeeded empty;
  // a failed request shows Retry instead of being mistaken for first run.
  useEffect(() => {
    const ctl = { aborted: false };
    const began = Date.now();
    setBootError(null);
    setBootStage("daemon");
    runStartup({ health: daemonHealth, accessPoints: listAccessPoints }, setBootStage, { signal: ctl })
      .then(async ({ needsOnboarding }) => {
        if (ctl.aborted) return;
        setDaemonOnline(true);
        setDaemonReady(true);
        const wait = Math.max(0, MIN_SPLASH_MS - (Date.now() - began));
        await Promise.all([
          refreshServersRef.current(),
          getContextSettings().then((c) => setContextLimit(c.limit)).catch(() => {}),
          wait ? new Promise((r) => setTimeout(r, wait)) : Promise.resolve(),
        ]);
        if (ctl.aborted) return;
        startTransition(() => {
          setWorkspaceMounted(true);
        });
        await new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r()))
        );
        if (ctl.aborted) return;
        if (needsOnboarding) setShowWizard(true);
        setBootExiting(true);
      })
      .catch((e) => {
        if (!ctl.aborted) setBootError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      ctl.aborted = true;
    };
  }, [bootAttempt]);

  // Single guarded model loader shared by startup, refresh, and manual switches.
  const loadModelsForAgent = useCallback((id: string | null) => {
    modelsGuardRef.current.invalidate();
    setModels([]);
    if (!id) return;
    const reqId = modelsGuardRef.current.next();
    agentModels(id)
      .then((list) => {
        if (modelsGuardRef.current.isCurrent(reqId)) setModels(list);
      })
      .catch(() => {
        if (modelsGuardRef.current.isCurrent(reqId)) setModels([]);
      });
  }, []);

  // Agent CLI + model pickers
  const refreshAgentSel = useCallback(async () => {
    try {
      const cur = await currentAgent();
      setAgentSel(cur);
      loadModelsForAgent(cur.id);
    } catch {
      // daemon offline
    }
  }, [loadModelsForAgent]);

  const handleWizardDone = useCallback(() => {
    setShowWizard(false);
    refreshServers();
    refreshAgentSel();
  }, [refreshServers, refreshAgentSel]);

  // Detect CLIs; offload post-boot probing to idle time so startup/exit transition stays smooth.
  useEffect(() => {
    if (booting) return;
    let cancelled = false;
    const run = async () => {
      let clis: AgentCliInfo[] = [];
      try {
        clis = await detectAgents();
      } catch {
        // daemon offline
      }
      if (cancelled) return;
      setAgentClis(clis);
      let cur: AgentCurrent | null = null;
      try {
        cur = await currentAgent();
      } catch {
        // daemon offline
      }
      if (cancelled) return;
      if (cur?.id) {
        setAgentSel(cur);
        loadModelsForAgent(cur.id);
      } else {
        setAgentSel({ id: null, model: null });
        loadModelsForAgent(null);
      }
    };
    const rIC = (window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    }).requestIdleCallback;
    const cIC = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
    if (typeof rIC === "function") {
      const id = rIC(() => void run(), { timeout: 500 });
      return () => {
        cancelled = true;
        cIC?.(id);
      };
    }
    const timer = setTimeout(() => void run(), 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [booting, loadModelsForAgent]);

  const handleAgentChange = async (id: string) => {
    try {
      modelsGuardRef.current.invalidate();
      setModels([]);
      await selectAgent(id || null);
      await refreshAgentSel();
    } catch {
      // daemon offline
    }
  };

  const handleAgentCheckDone = async () => {
    setShowAgentCheck(false);
    try {
      setAgentClis(await detectAgents());
      await refreshAgentSel();
    } catch (err) {
      fail("Failed to refresh agents", err);
    }
  };

  const handleModelChange = async (model: string) => {
    if (!agentSel.id) return;
    try {
      await selectAgent(agentSel.id, model);
      await refreshAgentSel();
    } catch {
      // daemon offline
    }
  };

  // Live activity line + tool history for the running turn (isolated from background sessions).
  const {
    activity,
    liveCalls: activeLiveCalls,
    turnStartTs: activeTurnStartTs,
  } = useSessionTurnEvents(activeSession?.id ?? null, activeBusy);
  const {
    liveText: activeLiveText,
    thoughts: activeThoughts,
    pendingUserText: activePendingUserText,
    pendingApproval,
  } = useMemo(
    () => selectSessionLive(liveState, activeSession?.id, activeBusy),
    [liveState, activeSession?.id, activeBusy]
  );
  // Always read the freshest session record from `sessions` (usage + agent binding).
  const currentSession = useMemo(
    () => resolveActiveSession(sessions, activeSession),
    [sessions, activeSession]
  );
  const activeContextTokens = currentSession?.contextTokens ?? 0;

  // Tiling: the mirrored session shown beside the active one
  const tiledSession = useMemo(
    () => (tile ? sessions.find((s) => s.id === tile.sessionId) ?? null : null),
    [tile, sessions]
  );
  const installedAgentClis = useMemo(() => agentClis.filter((a) => a.installed), [agentClis]);
  const boundAgentLabel = useMemo(
    () => formatBoundAgentLabel(currentSession, agentClis),
    [currentSession, agentClis]
  );

  // Tiled pane mirror: load on tile change; refresh alongside the active transcript.
  useEffect(() => {
    if (!tile) {
      tiledGuardRef.current.invalidate();
      setTiledMessages([]);
      return;
    }
    const reqId = tiledGuardRef.current.next();
    listMessages(tile.sessionId)
      .then((msgs) => {
        if (tiledGuardRef.current.isCurrent(reqId)) setTiledMessages(msgs);
      })
      .catch(() => {
        if (tiledGuardRef.current.isCurrent(reqId)) setTiledMessages([]);
      });
  }, [tile, messages.length]);

  // Tiled session vanished (deleted) → drop the tile.
  useEffect(() => {
    if (tile && !tiledSession) setTile(null);
  }, [tile, tiledSession]);

  // Clicking a tiled pane swaps focus with the active session.
  const handleFocusTile = useCallback(() => {
    if (!tile || !activeSession || !tiledSession) return;
    setActiveSession(tiledSession);
    setTile({ sessionId: activeSession.id, side: tile.side });
  }, [tile, activeSession, tiledSession]);

  // Stable refs for callbacks passed to memoized children.
  const activeServerRef = useRef<ServerProfile | null>(activeServer);
  const activeSessionRef = useRef<ChatSession | null>(activeSession);
  const currentSessionRef = useRef<ChatSession | null>(currentSession);
  const agentSelRef = useRef<AgentCurrent>(agentSel);
  const activeBusyRef = useRef<boolean>(activeBusy);
  activeServerRef.current = activeServer;
  activeSessionRef.current = activeSession;
  currentSessionRef.current = currentSession;
  agentSelRef.current = agentSel;
  activeBusyRef.current = activeBusy;

  // Connect a Pterodactyl panel: JWT-wrap keys, verify, auto-import every server.
  const handleAddPanel = useCallback(async (panelUrl: string, clientKey: string, appKey: string) => {
    try {
      const url = panelUrl.trim().replace(/\/+$/, "");
      if (!/^https?:\/\//.test(url)) throw new Error("Panel URL must be http(s)");
      if (!clientKey.trim()) throw new Error("Client API key (ptlc_) required");
      const s = panelSlug(url);
      const clientKeyRef = `ptero/${s}/client`;
      const appKeyRef = appKey.trim() ? `ptero/${s}/app` : null;
      await storeCredential(clientKeyRef, clientKey.trim());
      if (appKeyRef) await storeCredential(appKeyRef, appKey.trim());
      const r = await pteroConnect({ panelUrl: url, clientKeyRef, appKeyRef });
      for (const srv of r.servers) {
        await upsertServer({
          name: srv.name,
          panelUrl: url,
          uuid: srv.uuid,
          credentialsRef: clientKeyRef,
          nodeId: srv.nodeId,
        });
      }
      await addAccessPoint({ name: s, panelUrl: url, clientKeyRef, appKeyRef });
      await refreshServers();
      if (appKeyRef && r.appKeyError) {
        fail("Application API key warning (imported client servers only)", new Error(r.appKeyError));
      }
    } catch (err) {
      fail("Panel connect failed", err);
    }
  }, [refreshServers, fail]);

  const handleCreateSession = useCallback(async () => {
    const server = activeServerRef.current;
    if (!server) return;
    const serverUuid = server.uuid;
    try {
      const sess = await createSession(serverUuid, "New chat");
      if (activeServerUuidRef.current !== serverUuid) return;
      setSessions((prev) => [sess, ...prev]);
      setActiveSession(sess);
      setMessages([]);
    } catch (err) {
      fail("Failed to create session", err);
    }
  }, [fail]);

  const handleDeleteSessions = useCallback(async (ids: string[]) => {
    const server = activeServerRef.current;
    if (!server || ids.length === 0) return;
    try {
      await deleteSessions(ids);
      await refreshSessions(server.uuid);
    } catch (err) {
      fail("Failed to delete sessions", err);
    }
  }, [refreshSessions, fail]);

  const handleUpdateSession = useCallback(async (id: string, patch: { title?: string; pinned?: boolean }) => {
    try {
      const updated = await updateSession(id, patch);
      setActiveSession((cur) => (cur?.id === id ? updated : cur));
      const server = activeServerRef.current;
      if (server) await refreshSessions(server.uuid); // re-sort pinned first
    } catch (err) {
      fail("Failed to update conversation", err);
    }
  }, [refreshSessions, fail]);

  const handleRenameSession = useCallback(
    (id: string, title: string) => void handleUpdateSession(id, { title }),
    [handleUpdateSession]
  );

  const handlePinSession = useCallback(
    (id: string, pinned: boolean) => void handleUpdateSession(id, { pinned }),
    [handleUpdateSession]
  );

  const handleOpenDocs = useCallback(() => setShowDocsModal(true), []);
  const handleOpenSetup = useCallback(() => setShowSetupModal(true), []);
  const handleOpenSettings = useCallback(() => setShowSettings(true), []);
  const handleOpenWizard = useCallback(() => setShowWizard(true), []);
  const handleTile = useCallback((sessionId: string, side: TileState["side"]) => setTile({ sessionId, side }), []);
  const handleUntile = useCallback(() => setTile(null), []);

  const handleSaveSetup = async (setup: { description?: string; context?: string; conventions?: string; instructions?: string }) => {
    if (!activeServer) return;
    const serverUuid = activeServer.uuid;
    try {
      await saveWorkspaceSetup(serverUuid, setup);
      if (activeServerUuidRef.current !== serverUuid) return;
      setShowSetupModal(false);
      await refreshWorkspace(serverUuid);
    } catch (err) {
      fail("Failed to save setup", err);
    }
  };

  const handleSendMessage = useCallback(async (
    content: string,
    planMode = false,
    permissionMode: PermissionMode = "ask",
    bypassOrchestrator = false
  ): Promise<boolean> => {
    const targetServer = activeServerRef.current;
    if (!bypassOrchestrator && targetServer) {
      const detection = detectKnowledgeFetchIntent(content);
      if (detection.detected) {
        try {
          const status = await getKnowledgeOrchestratorConfig();
          if (status.config.harnessId && status.config.model && status.config.autoRoute) {
            setToast(`Running knowledge discovery via ${status.config.harnessId} (${status.config.model})...`);
            const res = await runDiscoverySwarm(targetServer.uuid, {
              shards: detection.suggestedShards,
              harnessId: status.config.harnessId,
              model: status.config.model,
            });
            setToast(`Discovery swarm created ${res.createdDocIds.length} candidate doc(s).`);
            setActiveView("knowledge");
            return true;
          }
          setPendingKnowledgeFetch({
            content,
            planMode,
            permissionMode,
            reason: detection.reason,
            shards: detection.suggestedShards,
            status,
          });
          return false;
        } catch (err) {
          fail("Knowledge orchestrator check failed", err);
          return false;
        }
      }
    }
    if (needsGlobalModel(currentSessionRef.current, agentSelRef.current)) {
      fail("Select a model before sending", new Error("Choose an explicit model or use Check agents to inspect configured models."));
      return false;
    }
    // A message with a selected server initiates its own session — never blocked.
    let session = activeSessionRef.current;
    if (!session) {
      const server = activeServerRef.current;
      if (!server) return false;
      const serverUuid = server.uuid;
      try {
        session = await createSession(serverUuid, "New chat");
        if (activeServerUuidRef.current === serverUuid) {
          setSessions((prev) => [session!, ...prev]);
          skipNextLoadRef.current = session.id; // keep the optimistic message below
          setActiveSession(session);
        }
      } catch (err) {
        fail("Failed to create session", err);
        return false;
      }
    }
    const sessionId = session.id;
    const originServerUuid = session.serverUuid;
    setBusySession(sessionId, true);
    // Keep the operator's text on screen even if a refetch replaces the
    // optimistic row with a shorter durable list mid-turn.
    setLiveState((prev) => setPendingUser(prev, sessionId, content));

    const tempUserMsg: ChatMessage = {
      id: Date.now(),
      sessionId,
      role: "user",
      content,
      agentVisible: true,
      createdAt: new Date().toISOString(),
    };
    if (activeSessionIdRef.current === sessionId) {
      setMessages((prev) => [...prev, tempUserMsg]);
    }

    // Dispatch the turn asynchronously and return true immediately so Composer clears the chat box on send.
    void (async () => {
      try {
        await sendMessage(sessionId, content, false, planMode, permissionMode);
        if (activeSessionIdRef.current === sessionId) {
          await refreshMessages(sessionId);
        }
      } catch (err) {
        // A stop the operator asked for is not a failure: the daemon already
        // left a "(stopped by operator)" boundary in the transcript.
        if (!stoppedSessions.current.delete(sessionId)) {
          if (activeSessionIdRef.current === sessionId) {
            const errMsg: ChatMessage = {
              id: Date.now() + 1,
              sessionId,
              role: "assistant",
              content: `Error: ${err instanceof Error ? err.message : String(err)}`,
              agentVisible: true,
              createdAt: new Date().toISOString(),
            };
            setMessages((prev) => [...prev, errMsg]);
          } else {
            fail("Background turn failed", err);
          }
        }
      } finally {
        stoppedSessions.current.delete(sessionId);
        setBusySession(sessionId, false);
        setLiveState((prev) => clearSessionTurnState(prev, sessionId));
        void refreshSessions(originServerUuid);
        void refreshWorkspace(originServerUuid);
      }
    })();

    return true;
  }, [fail, setBusySession, refreshMessages, refreshSessions, refreshWorkspace]);

  const handleQuickPrompt = useCallback(
    (text: string) => {
      void handleSendMessage(text, false, "ask");
    },
    [handleSendMessage]
  );

  const handleStop = useCallback(async () => {
    const sessionId = activeSessionRef.current?.id;
    if (!sessionId || !activeBusyRef.current) return;
    stoppedSessions.current.add(sessionId);
    try {
      await abortSession(sessionId);
    } catch (err) {
      stoppedSessions.current.delete(sessionId);
      fail("Stop failed", err);
    }
  }, [fail]);

  const handleGrantApproval = useCallback(async (approvalId: string) => {
    try {
      await grantApproval(approvalId);
    } catch (err) {
      fail("Approval failed", err);
    }
  }, [fail]);

  const handleDenyApproval = useCallback(async (approvalId: string) => {
    try {
      await denyApproval(approvalId);
    } catch (err) {
      fail("Denial failed", err);
    }
  }, [fail]);

  const handleCompact = useCallback(async () => {
    const session = activeSessionRef.current;
    if (!session) return;
    const sessionId = session.id;
    const serverUuid = session.serverUuid;
    setBusySession(sessionId, true);
    try {
      await compactSession(sessionId);
      await refreshMessages(sessionId);
      await refreshSessions(serverUuid);
    } catch (err) {
      fail("Compaction failed", err);
    } finally {
      setBusySession(sessionId, false);
    }
  }, [setBusySession, refreshMessages, refreshSessions, fail]);

  const allPendingApprovals = useMemo(
    () => Object.values(liveState.approvals).flat(),
    [liveState.approvals]
  );
  const hasModalOpen = Boolean(
    showSetupModal || showDocsModal || showSettings || showWizard || showAgentCheck || booting
  );

  return (
    <>
      {workspaceMounted && (
        <>
          <AppShell
        activeView={activeView}
        onSelectView={setActiveView}
        servers={servers}
        activeServer={activeServer}
        onSelectServer={setActiveServer}
        daemonOnline={daemonOnline}
        runningCount={busy.size}
        pendingApprovalCount={allPendingApprovals.length}
        onOpenSettings={handleOpenSettings}
        shortcutsDisabled={hasModalOpen}
        inert={booting && !bootExiting}
      >
        <div
          style={{
            display: activeView === "agent" ? "flex" : "none",
            flex: 1,
            height: "100%",
            minHeight: 0,
            minWidth: 0,
            overflow: "hidden",
          }}
        >
          <Sidebar
            contextual
            servers={servers}
            activeServer={activeServer}
            onSelectServer={setActiveServer}
            onAddPanel={handleAddPanel}
            sessions={sessions}
            activeSession={activeSession}
            onSelectSession={setActiveSession}
            onCreateSession={handleCreateSession}
            onDeleteSessions={handleDeleteSessions}
            onRenameSession={handleRenameSession}
            onPinSession={handlePinSession}
            onOpenDocs={handleOpenDocs}
            onOpenSetup={handleOpenSetup}
            onOpenSettings={handleOpenSettings}
          />

          <div className="main-stage" style={{ flex: 1, minWidth: 0 }}>
            <ApprovalInboxBanner
              approvals={allPendingApprovals}
              servers={servers}
              sessions={sessions}
              onApprove={handleGrantApproval}
              onDeny={handleDenyApproval}
            />

              <header className="stage-header">
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <span className="stage-title">
                    {activeServer ? activeServer.name : "No server selected"}
                  </span>
                  {activeSession && (
                    <span
                      style={{ color: "var(--text-dim)", fontSize: "12px" }}
                      title="Operational target bound to this session — Pterodactyl server UUID"
                    >
                      / {currentSession?.title ?? activeSession.title} · target {activeSession.serverUuid}
                    </span>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
                  {workspaceInfo?.setup_done && (
                    <span className="status-pill status-pill--violet">Setup Configured</span>
                  )}
                </div>
              </header>

              <SessionTabs
                sessions={sessions}
                activeSession={activeSession}
                tile={tile}
                onSelect={setActiveSession}
                onTile={handleTile}
                onUntile={handleUntile}
              />

        {tile && tiledSession ? (
          <div className="tile-row">
            {tile.side === "left" ? (
              <>
                <TilePane
                  session={tiledSession}
                  messages={tiledMessages}
                  onFocus={handleFocusTile}
                />
                <Transcript
                  messages={messages}
                  loading={activeBusy}
                  pendingUserText={activePendingUserText}
                  activity={activity}
                  liveText={activeLiveText}
                  liveCalls={activeLiveCalls}
                  thoughts={activeThoughts}
                  turnStartTs={activeTurnStartTs}
                  pendingApproval={pendingApproval}
                  onGrantApproval={handleGrantApproval}
                  onDenyApproval={handleDenyApproval}
                />
              </>
            ) : (
              <>
                <Transcript
                  messages={messages}
                  loading={activeBusy}
                  pendingUserText={activePendingUserText}
                  activity={activity}
                  liveText={activeLiveText}
                  liveCalls={activeLiveCalls}
                  thoughts={activeThoughts}
                  turnStartTs={activeTurnStartTs}
                  pendingApproval={pendingApproval}
                  onGrantApproval={handleGrantApproval}
                  onDenyApproval={handleDenyApproval}
                />
                <TilePane
                  session={tiledSession}
                  messages={tiledMessages}
                  onFocus={handleFocusTile}
                />
              </>
            )}
          </div>
        ) : (
          <Transcript
            messages={messages}
            loading={activeBusy}
            pendingUserText={activePendingUserText}
            activity={activity}
            liveText={activeLiveText}
                  liveCalls={activeLiveCalls}
                  thoughts={activeThoughts}
                  turnStartTs={activeTurnStartTs}
            pendingApproval={pendingApproval}
            onGrantApproval={handleGrantApproval}
            onDenyApproval={handleDenyApproval}
            onQuickPrompt={handleQuickPrompt}
          />
        )}

        <Composer
          sessionKey={activeSession?.id ?? null}
          provisionalKey={activeServer?.uuid ?? null}
          onSend={handleSendMessage}
          running={activeBusy}
          onStop={handleStop}
          onCompact={handleCompact}
          disabled={!activeServer || activeBusy}
          contextTokens={activeContextTokens}
          maxContextTokens={contextLimit}
        />

        <div className="agent-bar">
          <span className="agent-bar-label">Default</span>
          <select
            className="header-select"
            value={agentSel.id ?? ""}
            onChange={(e) => handleAgentChange(e.target.value)}
            title="Default harness for new conversations"
          >
            <option value="">Coalesce (Native)</option>
            {installedAgentClis.map((a) => (
              <option key={a.id} value={a.id} disabled={!a.verified}>
                {a.verified ? a.name : `${a.name} (unsupported)`}
              </option>
            ))}
          </select>
          {boundAgentLabel ? (
            <span
              className="agent-bar-label"
              title="This conversation is bound to this harness"
              style={{ color: "var(--accent)" }}
            >
              Bound: {boundAgentLabel}
            </span>
          ) : null}
          <button
            type="button"
            className="setup-btn-ghost"
            onClick={() => setShowAgentCheck(true)}
            title="Check installed agents and configured models"
          >
            Check agents
          </button>
          {agentSel.id && (
            <>
              <span className="agent-bar-label">Model</span>
              <select
                className="header-select agent-model-input"
                value={agentSel.model ?? ""}
                onChange={(e) => {
                  void handleModelChange(e.target.value);
                }}
                title="Explicit model required for CLI chat"
              >
                <option value="" disabled>Select a model</option>
                {agentSel.model && !models.includes(agentSel.model) && (
                  <option value={agentSel.model}>{agentSel.model} (not listed)</option>
                )}
                {models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>

        <ConsoleDrawer />
          </div>
        </div>

        <Suspense fallback={null}>
          {activeView === "overview" ? (
            <OverviewView
              server={activeServer}
              daemonOnline={daemonOnline}
              setupDone={Boolean(workspaceInfo?.setup_done)}
              onNavigate={setActiveView}
            />
          ) : activeView === "console" ? (
            <ConsoleView daemonOnline={daemonOnline} />
          ) : activeView === "activity" ? (
            <ActivityView server={activeServer} />
          ) : activeView === "knowledge" ? (
            <KnowledgeView server={activeServer} />
          ) : activeView === "files" ? (
            <FilesSftpView
              key={activeServer?.uuid ?? "none"}
              server={activeServer}
              onOpenDocs={handleOpenDocs}
              onOpenSetup={handleOpenSetup}
            />
          ) : activeView === "tasks" ? (
            <TasksView server={activeServer} />
          ) : activeView === "connections" ? (
            <ConnectionsView onAddPanel={handleOpenWizard} onServersChanged={refreshServers} />
          ) : null}
        </Suspense>
      </AppShell>

      <Suspense fallback={null}>
        {showSetupModal && activeServer && (
          <SetupModal
            server={activeServer}
            initialSetup={workspaceInfo?.setup}
            onSave={handleSaveSetup}
            onCancel={() => setShowSetupModal(false)}
          />
        )}

        {showDocsModal && activeServer && (
          <DocsViewerModal
            server={activeServer}
            docs={workspaceInfo?.docs || []}
            onClose={() => setShowDocsModal(false)}
            onDocUpdated={() => refreshWorkspace(activeServer.uuid)}
          />
        )}

        {showSettings && (
          <SettingsModal onClose={() => setShowSettings(false)} onContextSaved={(c) => setContextLimit(c.limit)} />
        )}

        {pendingKnowledgeFetch && activeServer && (
          <KnowledgeFetchModal
            serverName={activeServer.name}
            reason={pendingKnowledgeFetch.reason}
            promptText={pendingKnowledgeFetch.content}
            detectedShards={pendingKnowledgeFetch.shards}
            status={pendingKnowledgeFetch.status}
            busy={knowledgeFetchBusy}
            onCancel={() => setPendingKnowledgeFetch(null)}
            onSendInChat={() => {
              const p = pendingKnowledgeFetch;
              setPendingKnowledgeFetch(null);
              void handleSendMessage(p.content, p.planMode, p.permissionMode, true);
            }}
            onSaveAndRun={async (cfg: KnowledgeOrchestratorConfig, shards: string[]) => {
              setKnowledgeFetchBusy(true);
              try {
                const saved = await saveKnowledgeOrchestratorConfig(cfg);
                const res = await runDiscoverySwarm(activeServer.uuid, {
                  shards,
                  harnessId: saved.harnessId,
                  model: saved.model,
                });
                setPendingKnowledgeFetch(null);
                setToast(`Discovery swarm created ${res.createdDocIds.length} candidate doc(s).`);
                setActiveView("knowledge");
              } catch (err) {
                fail("Knowledge fetch failed", err);
              } finally {
                setKnowledgeFetchBusy(false);
              }
            }}
          />
        )}
      </Suspense>
        </>
      )}

      {toast && <Toast message={toast} onClose={clearToast} />}

      <Suspense fallback={null}>
        {showWizard && <OnboardingWizard onDone={handleWizardDone} />}
        {showAgentCheck && <OnboardingWizard agentsOnly onDone={() => void handleAgentCheckDone()} />}
      </Suspense>

      {booting && (
        <BootSplash
          stage={bootStage}
          error={bootError}
          exiting={bootExiting}
          onRetry={() => setBootAttempt((n) => n + 1)}
          onExited={() => setBooting(false)}
        />
      )}
    </>
  );
}
