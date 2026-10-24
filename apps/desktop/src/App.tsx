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
  type AgentEventPayload,
  type WorkspaceInfo,
} from "./lib/ipc";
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
  // Active interactive approval request for the running turn.
  const [pendingApproval, setPendingApproval] = useState<AgentEventPayload | null>(null);

  // Workspace & Setup state
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo | null>(null);
  const [showSetupModal, setShowSetupModal] = useState(false);
  const [showDocsModal, setShowDocsModal] = useState(false);

  // Act 2: boot animation, first-time wizard, tab tiling
  const [booting, setBooting] = useState(true);
  const [showWizard, setShowWizard] = useState(false);
  const [tile, setTile] = useState<TileState | null>(null);
  const [tiledMessages, setTiledMessages] = useState<ChatMessage[]>([]);

  // Act 2c: agent CLI + model pickers (bar under the chatbar)
  const [agentClis, setAgentClis] = useState<AgentCliInfo[]>([]);
  const [agentSel, setAgentSel] = useState<AgentCurrent>({ id: null, model: null });
  const [models, setModels] = useState<string[]>([]);
  // Free-text model entry — CLIs without a `model list` subcommand (e.g. goose)
  const [modelInput, setModelInput] = useState("");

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
          const s = await createSession(serverUuid, "Chat");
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
      setSessions([]);
      setActiveSession(null);
      setMessages([]);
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
        if (ev.type === "agent:text_delta" && ev.taskId && typeof ev.text === "string") {
          setLiveText({ sessionId: ev.taskId, text: ev.text });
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

  // Boot animation done → first-time check
  const handleBootDone = useCallback(() => {
    setBooting(false);
    // No Pterodactyl panel setup = mandatory wizard (checked from daemon state,
    // not localStorage — survives reloads until a panel is connected).
    listAccessPoints()
      .then((aps) => {
        if (aps.length === 0) setShowWizard(true);
      })
      .catch(() => setShowWizard(true)); // daemon down -> wizard is the safe default
  }, []);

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
  }, []);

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

  const handleModelChange = async (model: string) => {
    if (!agentSel.id) return;
    try {
      await selectAgent(agentSel.id, model);
      await refreshAgentSel();
    } catch {
      // daemon offline
    }
  };

  useEffect(() => {
    setModelInput(agentSel.model ?? "");
  }, [agentSel.model]);

  // Commit on blur/Enter — no daemon round-trip per keystroke.
  const commitModelInput = async () => {
    const m = modelInput.trim();
    if (!agentSel.id || m === (agentSel.model ?? "")) return;
    await handleModelChange(m);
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
      alert(`Panel connect failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCreateSession = async () => {
    if (!activeServer) return;
    try {
      const sess = await createSession(activeServer.uuid, "Investigation");
      setSessions((prev) => [sess, ...prev]);
      setActiveSession(sess);
      setMessages([]);
    } catch (err) {
      alert(`Failed to create session: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteSessions = async (ids: string[]) => {
    if (!activeServer || ids.length === 0) return;
    try {
      await deleteSessions(ids);
      await refreshSessions(activeServer.uuid);
    } catch (err) {
      alert(`Failed to delete sessions: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSaveSetup = async (setup: { description?: string; context?: string; conventions?: string; instructions?: string }) => {
    if (!activeServer) return;
    try {
      await saveWorkspaceSetup(activeServer.uuid, setup);
      setShowSetupModal(false);
      await refreshWorkspace(activeServer.uuid);
    } catch (err) {
      alert(`Failed to save setup: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSendMessage = async (content: string, confirmDestructive: boolean) => {
    // A message with a selected server initiates its own session — never blocked.
    let session = activeSession;
    if (!session) {
      if (!activeServer) return;
      try {
        session = await createSession(activeServer.uuid, "Chat");
        setSessions((prev) => [session!, ...prev]);
        skipNextLoadRef.current = session.id; // keep the optimistic message below
        setActiveSession(session);
      } catch (err) {
        alert(`Failed to create session: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    const sessionId = session.id;
    setBusySession(sessionId, true);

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
      await sendMessage(sessionId, content, confirmDestructive);
      await refreshMessages(sessionId);
      if (activeServer) {
        await refreshSessions(activeServer.uuid);
        await refreshWorkspace(activeServer.uuid);
      }
    } catch (err) {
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
      setPendingApproval(null);
    }
  };

  const handleGrantApproval = async (approvalId: string) => {
    try {
      await grantApproval(approvalId);
    } catch (err) {
      alert(`Approval failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDenyApproval = async (approvalId: string) => {
    try {
      await denyApproval(approvalId);
    } catch (err) {
      alert(`Denial failed: ${err instanceof Error ? err.message : String(err)}`);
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
      alert(`Compaction failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusySession(activeSession.id, false);
    }
  };

  return (
    <div className="app-container">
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
        onOpenDocs={() => setShowDocsModal(true)}
        onOpenSetup={() => setShowSetupModal(true)}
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
                / {activeSession.title} · target {activeSession.serverUuid}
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
                  activity={activity}
                  liveText={activeLiveText}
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
                  activity={activity}
                  liveText={activeLiveText}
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
            activity={activity}
            liveText={activeLiveText}
            pendingApproval={pendingApproval}
            onGrantApproval={handleGrantApproval}
            onDenyApproval={handleDenyApproval}
          />
        )}

        <Composer
          onSend={handleSendMessage}
          onCompact={handleCompact}
          disabled={!activeServer || activeBusy}
          contextTokens={activeSession?.contextTokens ?? 0}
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
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
            </select>
          ) : (
            <span style={{ color: "var(--text-dim)" }}>no agent CLI detected</span>
          )}
          {agentSel.id && (
            <>
              <span className="agent-bar-label">Model</span>
              <input
                className="header-select agent-model-input"
                list="agent-model-options"
                value={modelInput}
                placeholder="default"
                onChange={(e) => setModelInput(e.target.value)}
                onBlur={commitModelInput}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    (e.target as HTMLInputElement).blur();
                  }
                }}
                title="Model pinned for the agent CLI — pick from the list or type any model name"
              />
              <datalist id="agent-model-options">
                {models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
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

      {showWizard && <OnboardingWizard onDone={handleWizardDone} />}

      {booting && <BootSplash onDone={handleBootDone} />}
    </div>
  );
}
