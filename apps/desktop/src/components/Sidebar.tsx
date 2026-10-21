import { useState } from "react";
import type { ServerProfile, ChatSession } from "@coalesce/shared";

interface SidebarProps {
  servers: ServerProfile[];
  activeServer: ServerProfile | null;
  onSelectServer: (server: ServerProfile) => void;
  onAddServer: (name: string, panelUrl: string, uuid: string, credentialsRef: string) => void;

  sessions: ChatSession[];
  activeSession: ChatSession | null;
  onSelectSession: (session: ChatSession) => void;
  onCreateSession: () => void;
}

export function Sidebar({
  servers,
  activeServer,
  onSelectServer,
  onAddServer,
  sessions,
  activeSession,
  onSelectSession,
  onCreateSession,
}: SidebarProps) {
  const [showAddServer, setShowAddServer] = useState(false);
  const [name, setName] = useState("");
  const [panelUrl, setPanelUrl] = useState("");
  const [uuid, setUuid] = useState("");
  const [credRef, setCredRef] = useState("");

  const handleSubmitServer = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name || !panelUrl || !uuid || !credRef) return;
    onAddServer(name, panelUrl, uuid, credRef);
    setName("");
    setPanelUrl("");
    setUuid("");
    setCredRef("");
    setShowAddServer(false);
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="sidebar-title">
          <span>●</span> Coalesce
        </div>
      </div>

      <div className="sidebar-section-title">
        <span>Servers</span>
        <button
          onClick={() => setShowAddServer(!showAddServer)}
          style={{ color: "var(--accent)", fontSize: "12px" }}
        >
          {showAddServer ? "Cancel" : "+ Add"}
        </button>
      </div>

      {showAddServer && (
        <form
          onSubmit={handleSubmitServer}
          style={{
            padding: "8px 12px",
            background: "var(--bg-card)",
            margin: "0 8px 8px",
            borderRadius: "4px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          <input
            placeholder="Server Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            style={{ padding: "4px 8px", background: "var(--bg-input)" }}
          />
          <input
            placeholder="Panel URL (https://...)"
            value={panelUrl}
            onChange={(e) => setPanelUrl(e.target.value)}
            style={{ padding: "4px 8px", background: "var(--bg-input)" }}
          />
          <input
            placeholder="Server UUID"
            value={uuid}
            onChange={(e) => setUuid(e.target.value)}
            style={{ padding: "4px 8px", background: "var(--bg-input)" }}
          />
          <input
            placeholder="Credential Ref (Keyring/Target)"
            value={credRef}
            onChange={(e) => setCredRef(e.target.value)}
            style={{ padding: "4px 8px", background: "var(--bg-input)" }}
          />
          <button
            type="submit"
            style={{
              padding: "4px 8px",
              background: "var(--text-main)",
              color: "#000",
              fontWeight: 600,
              borderRadius: "3px",
            }}
          >
            Save Server
          </button>
        </form>
      )}

      <div className="sidebar-list" style={{ maxHeight: "160px" }}>
        {servers.map((s) => (
          <div
            key={s.uuid}
            className={`sidebar-item ${activeServer?.uuid === s.uuid ? "active" : ""}`}
            onClick={() => onSelectServer(s)}
          >
            <span>{s.name}</span>
            <span style={{ fontSize: "10px", color: "var(--text-dim)" }}>
              {s.uuid.slice(0, 6)}
            </span>
          </div>
        ))}
        {servers.length === 0 && (
          <div style={{ padding: "8px", color: "var(--text-dim)", fontSize: "11px" }}>
            No servers configured
          </div>
        )}
      </div>

      <div className="sidebar-section-title" style={{ marginTop: "8px" }}>
        <span>Sessions</span>
        {activeServer && (
          <button
            onClick={onCreateSession}
            style={{ color: "var(--accent)", fontSize: "12px" }}
          >
            + New
          </button>
        )}
      </div>

      <div className="sidebar-list">
        {sessions.map((sess) => (
          <div
            key={sess.id}
            className={`sidebar-item ${activeSession?.id === sess.id ? "active" : ""}`}
            onClick={() => onSelectSession(sess)}
          >
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {sess.title}
            </span>
            <span style={{ fontSize: "10px", color: "var(--text-dim)" }}>
              {sess.contextTokens ? `${Math.round(sess.contextTokens / 1000)}k` : ""}
            </span>
          </div>
        ))}
        {activeServer && sessions.length === 0 && (
          <div style={{ padding: "8px", color: "var(--text-dim)", fontSize: "11px" }}>
            No sessions yet. Click + New.
          </div>
        )}
        {!activeServer && (
          <div style={{ padding: "8px", color: "var(--text-dim)", fontSize: "11px" }}>
            Select a server first
          </div>
        )}
      </div>
    </aside>
  );
}
