import { useState, useEffect, useCallback, useRef } from "react";
import type { ServerProfile, ChatSession, ChatMessage, AgentCliInfo, AgentCurrent } from "@coalesce/shared";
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
  type AgentEventPayload,
  type WorkspaceInfo,
} from "./lib/ipc";
import { liveToolCalls } from "./lib/timeline";
import { runStartup, type StartupStage } from "./lib/startup";
import { SettingsModal, applyPrefs, loadPrefs } from "./components/SettingsModal";
import { Toast } from "./components/ui";
import { Sidebar } from "./components/Sidebar";
import { Transcript } from "./components/Transcript";
import { Composer } from "./components/Composer";
import { ConsoleDrawer } from "./components/ConsoleDrawer";
import { SetupModal } from "./components/SetupModal";
import { DocsViewerModal } from "./components/DocsViewerModal";
import { BootSplash } from "./components/BootSplash";
import { SessionTabs, type TileState } from "./components/SessionTabs";
import { OnboardingWizard } from "./components/OnboardingWizard";

/** Read-only side pane used when two sessions are tiled side-by-side. */
function TilePane({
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
}

/** Splash never flashes: shown at least this long even if startup is instant. */
const MIN_SPLASH_MS = 350;

export default function App() {
  const [servers, setServers] = useState<ServerProfile[]>([]);
  const [activeServer, setActiveServer] = useState<ServerProfile | null>(null);

  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSession, setActiveSession] = useState<ChatSession | null>(null);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Per-session turn state: a running turn blocks only its own session —
  // other sessions stay operable and switching loads their transcript.
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [daemonOnline, setDaemonOnline] = useState(false);

  const [logs, setLogs] = useState<string[]>([]);
  const [agentEvents, setAgentEvents] = useState<AgentEventPayload[]>([]);
  // Live streamed reply text for the running turn — ephemeral, kept out of
  // agentEvents (drawer + activity line stay on durable events only).
  const [liveText, setLiveText] = useState<{ sessionId: string; text: string } | null>(null);
  // Pre-tool narration paragraphs for the running turn; replaced by the durable
  // reply when the turn ends (never persisted — the reply is the record).
  const [thoughts, setThoughts] = useState<{ sessionId: string; items: string[] } | null>(null);
  // Text the operator sent for the running turn. Rendered independently of the
  // durable transcript so a mid-turn refetch cannot make it disappear.
  const [pendingUserText, setPendingUserText] = useState<{ sessionId: string; text: string } | null>(null);
  // Sessions the operator asked to stop: distinguishes an intentional stop
  // from a genuine turn failure when the request unwinds.
  const stoppedSessions = useRef(new Set<string>());
  // Active interactive approval request for the running turn.
  const [pendingApproval, setPendingApproval] = useState<AgentEventPayload | null>(null);

  // Workspace & Setup state
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo | null>(null);
  const [showSetupModal, setShowSetupModal] = useState(false);
  const [showDocsModal, setShowDocsModal] = useState(false);

  // Act 2: boot animation, first-time wizard, tab tiling
  const [booting, setBooting] = useState(true);
  const [bootStage, setBootStage] = useState<StartupStage>("daemon");
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootExiting, setBootExiting] = useState(false);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [showWizard, setShowWizard] = useState(false);
  const [showAgentCheck, setShowAgentCheck] = useState(false);
  const [tile, setTile] = useState<TileState | null>(null);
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
  const fail = (what: string, err: unknown) =>
    setToast(`${what}: ${err instanceof Error ? err.message : String(err)}`);

  useEffect(() => {
    applyPrefs(loadPrefs());
    getContextSettings().then((c) => setContextLimit(c.limit)).catch(() => {});
  }, []);

  // Busy-set write helper + derived flag for the active session.
  const setBusySession = (id: string, on: boolean) =>
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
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

  // Fetch servers
  const refreshServers = useCallback(async () => {
    try {
      const s = await listServers();
      setServers(s);
      if (s.length > 0 && !activeServer) {
        setActiveServer(s[0]);
      }
    } catch {
      // daemon might be booting
    }
  }, [activeServer]);

  const refreshServersRef = useRef(refreshServers);
  refreshServersRef.current = refreshServers;

  // Fetch workspace info
  const refreshWorkspace = useCallback(async (serverUuid: string) => {
    try {
      const ws = await getWorkspace(serverUuid);
      setWorkspaceInfo(ws);
      // No forced setup screen: a server without customized setup just runs
      // on defaults (policy + target line). Per-server ⚙ in the sidebar opens it.
    } catch {
      setWorkspaceInfo(null);
    }
  }, []);

  // Fetch sessions for active server. autoCreate: a freshly selected server
  // always lands in a ready session — no blocking "click + New" step.
  const sessionsReqRef = useRef(0);
  const refreshSessions = useCallback(async (serverUuid: string, autoCreate = false) => {
    const reqId = ++sessionsReqRef.current;
    try {
      let sess = await listSessions(serverUuid);
      if (sessionsReqRef.current !== reqId) return; // stale — server switched mid-flight
      if (sess.length === 0 && autoCreate) {
        try {
          const s = await createSession(serverUuid, "New chat");
          if (sessionsReqRef.current !== reqId) return;
          sess = [s];
        } catch {
          // daemon offline — composer falls back to send-time creation
        }
      }
      setSessions(sess);
      // Keep focus on the current session when it still exists (post-send
      // refresh must not yank the operator to another session).
      setActiveSession((cur) =>
        cur && sess.some((s) => s.id === cur.id) ? cur : sess[0] ?? null
      );
      if (sess.length === 0) setMessages([]);
    } catch {
      if (sessionsReqRef.current !== reqId) return;
      // Transient list failure (daemon restarting, network blip): keep the
      // sessions on screen. Wiping them collapsed the chat and its agent
      // status; only an explicit delete removes a session.
      fail("Could not refresh conversations", new Error("daemon unreachable"));
    }
  }, []);

  // Fetch messages for active session
  const refreshMessages = useCallback(async (sessionId: string) => {
    try {
      const msgs = await listMessages(sessionId);
      setMessages(msgs);
    } catch {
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

  // Init
  useEffect(() => {
    checkHealth();
    refreshServers();

    const healthInterval = setInterval(checkHealth, 5000);

    const unLog = connectLogs((line) => {
      setLogs((prev) => [...prev.slice(-300), line]);
    });

    const unAgent = connectAgentEvents(
      (ev) => {
        if (ev.type === "agent:task_start" && ev.taskId) {
          // New turn: drop any stale live state for that session.
          setThoughts((prev) => (prev?.sessionId === ev.taskId ? null : prev));
          setLiveText((prev) => (prev?.sessionId === ev.taskId ? null : prev));
        }
        if (ev.type === "agent:thought" && ev.taskId && typeof ev.text === "string") {
          // The daemon flushes each finished pre-tool paragraph; its copy is the
          // canonical complete segment, so it replaces the streamed partial.
          const sid = ev.taskId;
          const para = ev.text;
          setThoughts((prev) => {
            const items = prev?.sessionId === sid ? prev.items : [];
            return { sessionId: sid, items: [...items, para] };
          });
          setLiveText((prev) => (prev?.sessionId === sid ? null : prev));
          return;
        }
        if (ev.type === "agent:done" && ev.taskId) {
          // Event-side completion: the HTTP send can hang on orphaned CLI
          // pipes; the status line must flip off the moment the turn is over.
          setBusySession(ev.taskId, false);
          setThoughts((prev) => (prev?.sessionId === ev.taskId ? null : prev));
          setLiveText((prev) => (prev?.sessionId === ev.taskId ? null : prev));
          setPendingUserText((prev) => (prev?.sessionId === ev.taskId ? null : prev));
          return;
        }
        if (ev.type === "agent:text_delta" && ev.taskId && typeof ev.text === "string") {
          setLiveText({ sessionId: ev.taskId, text: ev.text });
          return;
        }
        if (ev.type === "agent:usage" && ev.taskId && typeof ev.contextTokens === "number") {
          // Live context size from the daemon — patch the session in place.
          const patch = (s: ChatSession) =>
            s.id === ev.taskId ? { ...s, contextTokens: ev.contextTokens! } : s;
          // Not activeSession: a new object identity would re-trigger the
          // session-switch load mid-turn. Composer reads tokens from `sessions`.
          setSessions((prev) => prev.map(patch));
          if (typeof ev.limit === "number") setContextLimit(ev.limit);
          return;
        }
        if (ev.type === "agent:approval_request") {
          setPendingApproval(ev);
        } else if (ev.type === "agent:approval_resolved") {
          setPendingApproval((cur) => (cur?.approvalId === ev.approvalId ? null : cur));
        }
        setAgentEvents((prev) => [...prev.slice(-300), ev]);
      },
      () => resyncRef.current()
    );

    return () => {
      clearInterval(healthInterval);
      unLog();
      unAgent();
    };
  }, [checkHealth, refreshServers]);

  // Server switch
  useEffect(() => {
    if (activeServer) {
      refreshSessions(activeServer.uuid, true);
      refreshWorkspace(activeServer.uuid);
    } else {
      setSessions([]);
      setActiveSession(null);
      setWorkspaceInfo(null);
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
        const wait = Math.max(0, MIN_SPLASH_MS - (Date.now() - began));
        if (wait) await new Promise((r) => setTimeout(r, wait));
        if (ctl.aborted) return;
        await refreshServersRef.current();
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

  // Agent CLI + model pickers
  const refreshAgentSel = useCallback(async () => {
    try {
      const cur = await currentAgent();
      setAgentSel(cur);
      if (cur.id) agentModels(cur.id).then(setModels).catch(() => setModels([]));
      else setModels([]);
    } catch {
      // daemon offline
    }
  }, []);

  const handleWizardDone = useCallback(() => {
    setShowWizard(false);
    refreshServers();
    refreshAgentSel();
  }, [refreshServers, refreshAgentSel]);

  // Detect CLIs; auto-select the first installed one so the model picker is
  // always live (agent.cli stayed unset until a manual pick — dropdown never showed).
  useEffect(() => {
    if (booting) return;
    (async () => {
      let clis: AgentCliInfo[] = [];
      try {
        clis = await detectAgents();
      } catch {
        // daemon offline
      }
      setAgentClis(clis);
      let cur: AgentCurrent | null = null;
      try {
        cur = await currentAgent();
      } catch {
        // daemon offline
      }
      if (!cur?.id) {
        const first = clis.find((c) => c.installed);
        if (first) {
          try {
            await selectAgent(first.id);
            cur = { id: first.id, model: null };
          } catch {
            // daemon offline
          }
        }
      }
      if (cur?.id) {
        setAgentSel(cur);
        agentModels(cur.id).then(setModels).catch(() => setModels([]));
      }
    })();
  }, [booting]);

  const handleAgentChange = async (id: string) => {
    try {
      await selectAgent(id);
      setModels([]);
      agentModels(id).then(setModels).catch(() => setModels([]));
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

  // Live activity line for the running turn (session-turn events carry taskId = sessionId).
  const sessionEvents = activeSession
    ? agentEvents.filter((e) => e.taskId === activeSession.id)
    : [];
  const activity = sessionEvents.length > 0 ? sessionEvents[sessionEvents.length - 1] : null;
  // Streamed text renders only for the active session's running turn.
  const activeLiveText =
    activeBusy && liveText && liveText.sessionId === activeSession?.id
      ? liveText.text
      : undefined;

  // The operator's message for the running turn, independent of the
  // durable transcript so a mid-turn refetch cannot make it disappear.
  const activePendingUserText =
    activeBusy && pendingUserText && pendingUserText.sessionId === activeSession?.id
      ? pendingUserText.text
      : null;

  // Live tool history for the running turn: events since its last task_start.
  const turnStart = sessionEvents.map((e) => e.type).lastIndexOf("agent:task_start");
  const activeLiveCalls = activeBusy ? liveToolCalls(sessionEvents.slice(Math.max(0, turnStart))) : [];
  // Pre-tool narration for the active session's running turn.
  const activeThoughts = activeBusy && thoughts && thoughts.sessionId === activeSession?.id ? thoughts.items : [];
  const activeTurnStartTs =
    activeBusy && turnStart >= 0 ? sessionEvents[turnStart]?.ts ?? null : null;
  // Context tokens: `sessions` carries live agent:usage patches.
  const activeContextTokens =
    sessions.find((s) => s.id === activeSession?.id)?.contextTokens ?? activeSession?.contextTokens ?? 0;

  // Tiling: the mirrored session shown beside the active one
  const tiledSession = tile ? sessions.find((s) => s.id === tile.sessionId) ?? null : null;

  // Tiled pane mirror: load on tile change; refresh alongside the active transcript.
  useEffect(() => {
    if (!tile) {
      setTiledMessages([]);
      return;
    }
    listMessages(tile.sessionId).then(setTiledMessages).catch(() => setTiledMessages([]));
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

  // Connect a Pterodactyl panel: JWT-wrap keys, verify, auto-import every server.
  const handleAddPanel = async (panelUrl: string, clientKey: string, appKey: string) => {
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
    } catch (err) {
      fail("Panel connect failed", err);
    }
  };

  const handleCreateSession = async () => {
    if (!activeServer) return;
    try {
      const sess = await createSession(activeServer.uuid, "New chat");
      setSessions((prev) => [sess, ...prev]);
      setActiveSession(sess);
      setMessages([]);
    } catch (err) {
      fail("Failed to create session", err);
    }
  };

  const handleDeleteSessions = async (ids: string[]) => {
    if (!activeServer || ids.length === 0) return;
    try {
      await deleteSessions(ids);
      await refreshSessions(activeServer.uuid);
    } catch (err) {
      fail("Failed to delete sessions", err);
    }
  };

  const handleUpdateSession = async (id: string, patch: { title?: string; pinned?: boolean }) => {
    try {
      const updated = await updateSession(id, patch);
      setActiveSession((cur) => (cur?.id === id ? updated : cur));
      if (activeServer) await refreshSessions(activeServer.uuid); // re-sort pinned first
    } catch (err) {
      fail("Failed to update conversation", err);
    }
  };

  const handleSaveSetup = async (setup: { description?: string; context?: string; conventions?: string; instructions?: string }) => {
    if (!activeServer) return;
    try {
      await saveWorkspaceSetup(activeServer.uuid, setup);
      setShowSetupModal(false);
      await refreshWorkspace(activeServer.uuid);
    } catch (err) {
      fail("Failed to save setup", err);
    }
  };

  const handleSendMessage = async (content: string, confirmDestructive: boolean, planMode = false) => {
    if (agentSel.id && !agentSel.model?.trim()) {
      fail("Select a model before sending", new Error("Choose an explicit model or use Check agents to inspect configured models."));
      return;
    }
    // A message with a selected server initiates its own session — never blocked.
    let session = activeSession;
    if (!session) {
      if (!activeServer) return;
      try {
        session = await createSession(activeServer.uuid, "New chat");
        setSessions((prev) => [session!, ...prev]);
        skipNextLoadRef.current = session.id; // keep the optimistic message below
        setActiveSession(session);
      } catch (err) {
        fail("Failed to create session", err);
        return;
      }
    }
    const sessionId = session.id;
    setBusySession(sessionId, true);
    // Keep the operator's text on screen even if a refetch replaces the
    // optimistic row with a shorter durable list mid-turn.
    setPendingUserText({ sessionId, text: content });

    const tempUserMsg: ChatMessage = {
      id: Date.now(),
      sessionId,
      role: "user",
      content,
      agentVisible: true,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, tempUserMsg]);

    try {
      await sendMessage(sessionId, content, confirmDestructive, planMode);
      await refreshMessages(sessionId);
      if (activeServer) {
        await refreshSessions(activeServer.uuid);
        await refreshWorkspace(activeServer.uuid);
      }
    } catch (err) {
      // A stop the operator asked for is not a failure: the daemon already
      // left a "(stopped by operator)" boundary in the transcript.
      if (stoppedSessions.current.delete(sessionId)) return;
      const errMsg: ChatMessage = {
        id: Date.now() + 1,
        sessionId,
        role: "assistant",
        content: `Error: ${err instanceof Error ? err.message : String(err)}`,
        agentVisible: true,
        createdAt: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, errMsg]);
    } finally {
      setBusySession(sessionId, false);
      setLiveText(null);
      setThoughts(null);
      setPendingApproval(null);
      setPendingUserText(null);
    }
  };

  const handleStop = async () => {
    const sessionId = activeSession?.id;
    if (!sessionId || !activeBusy) return;
    stoppedSessions.current.add(sessionId);
    try {
      await abortSession(sessionId);
    } catch (err) {
      stoppedSessions.current.delete(sessionId);
      fail("Stop failed", err);
    }
  };

  const handleGrantApproval = async (approvalId: string) => {
    try {
      await grantApproval(approvalId);
    } catch (err) {
      fail("Approval failed", err);
    }
  };

  const handleDenyApproval = async (approvalId: string) => {
    try {
      await denyApproval(approvalId);
    } catch (err) {
      fail("Denial failed", err);
    }
  };

  const handleCompact = async () => {
    if (!activeSession) return;
    setBusySession(activeSession.id, true);
    try {
      await compactSession(activeSession.id);
      await refreshMessages(activeSession.id);
      if (activeServer) await refreshSessions(activeServer.uuid);
    } catch (err) {
      fail("Compaction failed", err);
    } finally {
      setBusySession(activeSession.id, false);
    }
  };

  return (
    <div
      className={`app-container${booting && !bootExiting ? " app-booting" : ""}`}
      inert={booting && !bootExiting}
      aria-hidden={booting && !bootExiting}
    >
      <Sidebar
        servers={servers}
        activeServer={activeServer}
        onSelectServer={setActiveServer}
        onAddPanel={handleAddPanel}
        sessions={sessions}
        activeSession={activeSession}
        onSelectSession={setActiveSession}
        onCreateSession={handleCreateSession}
        onDeleteSessions={handleDeleteSessions}
        onRenameSession={(id, title) => handleUpdateSession(id, { title })}
        onPinSession={(id, pinned) => handleUpdateSession(id, { pinned })}
        onOpenDocs={() => setShowDocsModal(true)}
        onOpenSetup={() => setShowSetupModal(true)}
        onOpenSettings={() => setShowSettings(true)}
      />

      <main className="main-stage">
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
                / {sessions.find((x) => x.id === activeSession.id)?.title ?? activeSession.title} · target {activeSession.serverUuid}
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            {workspaceInfo?.setup_done && (
              <span className="badge" style={{ color: "var(--text-muted)" }}>
                Setup Configured
              </span>
            )}
            <span
              className="badge"
              style={{
                borderColor: daemonOnline ? "var(--success)" : "var(--danger)",
                color: daemonOnline ? "var(--success)" : "var(--danger)",
              }}
            >
              {daemonOnline ? "Daemon Online" : "Daemon Offline"}
            </span>
          </div>
        </header>

        <SessionTabs
          sessions={sessions}
          activeSession={activeSession}
          tile={tile}
          onSelect={setActiveSession}
          onTile={(sessionId, side) => setTile({ sessionId, side })}
          onUntile={() => setTile(null)}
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
          />
        )}

        <Composer
          onSend={handleSendMessage}
          running={activeBusy}
          onStop={handleStop}
          onCompact={handleCompact}
          disabled={!activeServer || activeBusy}
          contextTokens={activeContextTokens}
          maxContextTokens={contextLimit}
        />

        <div className="agent-bar">
          <span className="agent-bar-label">Agent</span>
          {agentClis.some((a) => a.installed) ? (
            <select
              className="header-select"
              value={agentSel.id ?? ""}
              onChange={(e) => handleAgentChange(e.target.value)}
              title="Agent CLI used for session turns"
            >
              {agentClis
                .filter((a) => a.installed)
                .map((a) => (
                  <option key={a.id} value={a.id} disabled={!a.verified}>
                    {a.verified ? a.name : `${a.name} (unsupported)`}
                  </option>
                ))}
            </select>
          ) : (
            <span style={{ color: "var(--text-dim)" }}>no agent CLI detected</span>
          )}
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

        <ConsoleDrawer
          logs={logs}
          events={agentEvents}
          onClear={() => {
            setLogs([]);
            setAgentEvents([]);
          }}
        />
      </main>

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

      {toast && <Toast message={toast} onClose={clearToast} />}

      {showWizard && <OnboardingWizard onDone={handleWizardDone} />}
      {showAgentCheck && <OnboardingWizard agentsOnly onDone={() => void handleAgentCheckDone()} />}

      {booting && (
        <BootSplash
          stage={bootStage}
          error={bootError}
          exiting={bootExiting}
          onRetry={() => setBootAttempt((n) => n + 1)}
          onExited={() => setBooting(false)}
        />
      )}
    </div>
  );
}
