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
  const [loading, setLoading] = useState(false);
  const [daemonOnline, setDaemonOnline] = useState(false);

  const [logs, setLogs] = useState<string[]>([]);
  const [agentEvents, setAgentEvents] = useState<AgentEventPayload[]>([]);
  // Live streamed reply text for the running turn — ephemeral, kept out of
  // agentEvents (drawer + event log stay on durable events only).
  const [liveText, setLiveText] = useState<{ sessionId: string; text: string } | null>(null);

  // Workspace & Setup state
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo | null>(null);
  const [showSetupModal, setShowSetupModal] = useState(false);
  const [showDocsModal, setShowDocsModal] = useState(false);

  // Act 2: boot animation, first-time wizard, tab tiling
  const [booting, setBooting] = useState(true);
  const [showWizard, setShowWizard] = useState(false);
  const [tile, setTile] = useState<TileState | null>(null);
  const [tiledMessages, setTiledMessages] = useState<ChatMessage[]>([]);

  // Act 2c: agent CLI + model pickers (stage header)
  const [agentClis, setAgentClis] = useState<AgentCliInfo[]>([]);
  const [agentSel, setAgentSel] = useState<AgentCurrent>({ id: null, model: null });
  const [models, setModels] = useState<string[]>([]);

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
      if (!ws.setup_done) {
        setShowSetupModal(true);
      }
    } catch {
      setWorkspaceInfo(null);
    }
  }, []);

  // Fetch sessions for active server
  const refreshSessions = useCallback(async (serverUuid: string) => {
    try {
      const sess = await listSessions(serverUuid);
      setSessions(sess);
      if (sess.length > 0) {
        setActiveSession(sess[0]);
      } else {
        setActiveSession(null);
        setMessages([]);
      }
    } catch {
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
    if (activeSession && !loading) refreshMessages(activeSession.id);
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
      refreshSessions(activeServer.uuid);
      refreshWorkspace(activeServer.uuid);
    } else {
      setSessions([]);
      setActiveSession(null);
      setWorkspaceInfo(null);
    }
  }, [activeServer, refreshSessions, refreshWorkspace]);

  // Session switch
  useEffect(() => {
    if (activeSession) {
      refreshMessages(activeSession.id);
    } else {
      setMessages([]);
    }
  }, [activeSession, refreshMessages]);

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

  useEffect(() => {
    detectAgents().then(setAgentClis).catch(() => {});
    refreshAgentSel();
  }, [refreshAgentSel]);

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

  // Streamed text renders only for the active session's running turn.
  const activeLiveText =
    loading && liveText && activeSession && liveText.sessionId === activeSession.id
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

  const handleSaveSetup = async (setup: { description?: string; context?: string; conventions?: string }) => {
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
    if (!activeSession) return;
    setLoading(true);

    const tempUserMsg: ChatMessage = {
      id: Date.now(),
      sessionId: activeSession.id,
      role: "user",
      content,
      agentVisible: true,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, tempUserMsg]);

    try {
      await sendMessage(activeSession.id, content, confirmDestructive);
      await refreshMessages(activeSession.id);
      if (activeServer) {
        await refreshSessions(activeServer.uuid);
        await refreshWorkspace(activeServer.uuid);
      }
    } catch (err) {
      const errMsg: ChatMessage = {
        id: Date.now() + 1,
        sessionId: activeSession.id,
        role: "assistant",
        content: `Error: ${err instanceof Error ? err.message : String(err)}`,
        agentVisible: true,
        createdAt: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, errMsg]);
    } finally {
      setLoading(false);
      setLiveText(null);
    }
  };

  const handleCompact = async () => {
    if (!activeSession) return;
    setLoading(true);
    try {
      await compactSession(activeSession.id);
      await refreshMessages(activeSession.id);
      if (activeServer) await refreshSessions(activeServer.uuid);
    } catch (err) {
      alert(`Compaction failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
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
              <span style={{ color: "var(--text-dim)", fontSize: "12px" }}>
                / {activeSession.title}
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            {agentClis.some((a) => a.installed) && (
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
            )}
            {agentSel.id && models.length > 0 && (
              <select
                className="header-select"
                value={agentSel.model ?? ""}
                onChange={(e) => handleModelChange(e.target.value)}
                title="Model pinned for the agent CLI"
              >
                <option value="">model: default</option>
                {models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            )}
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
                <Transcript messages={messages} loading={loading} liveText={activeLiveText} />
              </>
            ) : (
              <>
                <Transcript messages={messages} loading={loading} liveText={activeLiveText} />
                <TilePane
                  session={tiledSession}
                  messages={tiledMessages}
                  onFocus={handleFocusTile}
                />
              </>
            )}
          </div>
        ) : (
          <Transcript messages={messages} loading={loading} liveText={activeLiveText} />
        )}

        <Composer
          onSend={handleSendMessage}
          onCompact={handleCompact}
          disabled={!activeSession || loading}
          contextTokens={activeSession?.contextTokens ?? 0}
        />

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
