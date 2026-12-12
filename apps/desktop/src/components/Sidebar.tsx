import { useState } from "react";
import type { ServerProfile, ChatSession } from "@coalesce/shared";
import { ConfirmDialog, ContextMenu, PromptDialog } from "./ui";

interface SidebarProps {
  servers: ServerProfile[];
  activeServer: ServerProfile | null;
  onSelectServer: (server: ServerProfile) => void;
  onAddPanel: (panelUrl: string, clientKey: string, appKey: string) => void;

  sessions: ChatSession[];
  activeSession: ChatSession | null;
  onSelectSession: (session: ChatSession) => void;
  onCreateSession: () => void;
  onDeleteSessions: (ids: string[]) => void;
  onRenameSession: (id: string, title: string) => void;
  onPinSession: (id: string, pinned: boolean) => void;

  onOpenDocs: () => void;
  onOpenSetup: () => void;
  onOpenSettings: () => void;
}

export function Sidebar({
  servers,
  activeServer,
  onSelectServer,
  onAddPanel,
  sessions,
  activeSession,
  onSelectSession,
  onCreateSession,
  onDeleteSessions,
  onRenameSession,
  onPinSession,
  onOpenDocs,
  onOpenSetup,
  onOpenSettings,
}: SidebarProps) {
  const [menu, setMenu] = useState<{ x: number; y: number; session: ChatSession } | null>(null);
  const [renaming, setRenaming] = useState<ChatSession | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null);

  const [showAddServer, setShowAddServer] = useState(false);
  const [panelUrl, setPanelUrl] = useState("");
  const [clientKey, setClientKey] = useState("");
  const [appKey, setAppKey] = useState("");

  // Multi-select sessions state
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set());

  const handleSubmitPanel = (e: React.FormEvent) => {
    e.preventDefault();
    if (!panelUrl || !clientKey) return;
    onAddPanel(panelUrl, clientKey, appKey);
    setPanelUrl("");
    setClientKey("");
    setAppKey("");
    setShowAddServer(false);
  };

  const toggleSelectSession = (id: string) => {
    setSelectedSessionIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectAll = () => {
    if (selectedSessionIds.size === sessions.length) {
      setSelectedSessionIds(new Set());
    } else {
      setSelectedSessionIds(new Set(sessions.map((s) => s.id)));
    }
  };

  const handleDeleteSelected = () => {
    if (selectedSessionIds.size === 0) return;
    setPendingDelete(Array.from(selectedSessionIds));
  };

  const confirmDelete = () => {
    if (!pendingDelete) return;
    onDeleteSessions(pendingDelete);
    setSelectedSessionIds(new Set());
    setMultiSelectMode(false);
    setPendingDelete(null);
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="sidebar-title">
          <img
            src="/favicon.png"
            alt="Coalesce"
            style={{ width: "18px", height: "18px", borderRadius: "3px", objectFit: "contain" }}
          />
          <span>Coalesce</span>
        </div>
        {activeServer && (
          <div style={{ display: "flex", gap: "8px" }}>
            <button
              onClick={onOpenSetup}
              title="Edit server setup context"
              style={{ fontSize: "11px", color: "var(--text-dim)" }}
            >
              Setup
            </button>
            <button
              onClick={onOpenDocs}
              title="View workspace discovery docs"
              style={{ fontSize: "11px", color: "var(--accent)" }}
            >
              Docs
            </button>
          </div>
        )}
      </div>

      <div className="sidebar-section-title">
        <span>Servers</span>
        <button
          onClick={() => setShowAddServer(!showAddServer)}
          style={{ color: "var(--accent)", fontSize: "12px" }}
        >
          {showAddServer ? "Cancel" : "+ Add Panel"}
        </button>
      </div>

      {showAddServer && (
        <form
          onSubmit={handleSubmitPanel}
          className="anim-in"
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
            placeholder="Panel URL (https://...)"
            value={panelUrl}
            onChange={(e) => setPanelUrl(e.target.value)}
            style={{ padding: "4px 8px", background: "var(--bg-input)" }}
          />
          <input
            placeholder="Client API Key (ptlc_...)"
            type="password"
            value={clientKey}
            onChange={(e) => setClientKey(e.target.value)}
            onCopy={(e) => e.preventDefault()}
            onCut={(e) => e.preventDefault()}
            onContextMenu={(e) => e.preventDefault()}
            style={{ padding: "4px 8px", background: "var(--bg-input)" }}
          />
          <input
            placeholder="Application API Key (ptla_, optional metadata unlocker)"
            type="password"
            value={appKey}
            onChange={(e) => setAppKey(e.target.value)}
            onCopy={(e) => e.preventDefault()}
            onCut={(e) => e.preventDefault()}
            onContextMenu={(e) => e.preventDefault()}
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
            Connect Panel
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
            <div style={{ display: "flex", alignItems: "baseline", gap: "8px", overflow: "hidden" }}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</span>
              <span style={{ fontSize: "10px", color: "var(--text-dim)" }}>{s.uuid.slice(0, 6)}</span>
            </div>
            <button
              title="Server settings (description, conventions, custom instructions)"
              onClick={(e) => {
                e.stopPropagation();
                onSelectServer(s);
                onOpenSetup();
              }}
              style={{
                fontSize: "12px",
                color: "var(--text-dim)",
                padding: "1px 6px",
                borderRadius: "3px",
                border: "1px solid transparent",
                cursor: "pointer",
              }}
              onMouseEnter={(e) => (e.currentTarget.style.borderColor = "var(--border-subtle)")}
              onMouseLeave={(e) => (e.currentTarget.style.borderColor = "transparent")}
            >
              ⚙
            </button>
          </div>
        ))}
        {servers.length === 0 && (
          <div style={{ padding: "8px", color: "var(--text-dim)", fontSize: "11px" }}>
            No servers configured
          </div>
        )}
      </div>

      <div className="sidebar-section-title" style={{ marginTop: "8px" }}>
        <span>Sessions ({sessions.length})</span>
        {activeServer && (
          <div style={{ display: "flex", gap: "8px" }}>
            {sessions.length > 0 && (
              <button
                onClick={() => {
                  setMultiSelectMode(!multiSelectMode);
                  setSelectedSessionIds(new Set());
                }}
                style={{
                  fontSize: "10px",
                  color: multiSelectMode ? "var(--warning)" : "var(--text-dim)",
                }}
              >
                {multiSelectMode ? "Cancel" : "Manage"}
              </button>
            )}
            <button
              onClick={onCreateSession}
              style={{ color: "var(--accent)", fontSize: "12px" }}
            >
              + New
            </button>
          </div>
        )}
      </div>

      {multiSelectMode && (
        <div
          style={{
            padding: "4px 10px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            background: "var(--bg-card)",
            fontSize: "11px",
            margin: "0 8px 4px",
            borderRadius: "4px",
          }}
        >
          <button onClick={handleSelectAll} style={{ color: "var(--text-muted)" }}>
            {selectedSessionIds.size === sessions.length ? "Deselect All" : "Select All"}
          </button>
          {selectedSessionIds.size > 0 && (
            <button
              onClick={handleDeleteSelected}
              style={{ color: "var(--danger)", fontWeight: 600 }}
            >
              Delete ({selectedSessionIds.size})
            </button>
          )}
        </div>
      )}

      <div className="sidebar-list">
        {sessions.map((sess) => (
          <div
            key={sess.id}
            className={`sidebar-item ${activeSession?.id === sess.id ? "active" : ""}`}
            onClick={() => {
              if (multiSelectMode) {
                toggleSelectSession(sess.id);
              } else {
                onSelectSession(sess);
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, session: sess });
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "8px", overflow: "hidden" }}>
              {multiSelectMode && (
                <input
                  type="checkbox"
                  checked={selectedSessionIds.has(sess.id)}
                  onChange={() => {}}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleSelectSession(sess.id);
                  }}
                  style={{ cursor: "pointer" }}
                />
              )}
              {sess.pinned && (
                <span role="img" title="Pinned" aria-label="Pinned" style={{ color: "var(--accent)" }}>
                  📌
                </span>
              )}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {sess.title}
              </span>
            </div>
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

      <div className="sidebar-footer">
        <button className="sidebar-footer-btn" onClick={onOpenSettings} title="Client settings">
          ⚙ Settings
        </button>
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Open", onSelect: () => onSelectSession(menu.session) },
            { label: "Rename…", onSelect: () => setRenaming(menu.session) },
            {
              label: menu.session.pinned ? "Unpin" : "Pin",
              onSelect: () => onPinSession(menu.session.id, !menu.session.pinned),
            },
            { label: "Delete…", danger: true, onSelect: () => setPendingDelete([menu.session.id]) },
          ]}
        />
      )}

      {renaming && (
        <PromptDialog
          title="Rename conversation"
          initial={renaming.title}
          onCancel={() => setRenaming(null)}
          onSubmit={(title) => {
            onRenameSession(renaming.id, title);
            setRenaming(null);
          }}
        />
      )}

      {pendingDelete && (
        <ConfirmDialog
          title={pendingDelete.length === 1 ? "Delete conversation?" : `Delete ${pendingDelete.length} conversations?`}
          message={
            pendingDelete.length === 1
              ? `"${sessions.find((s) => s.id === pendingDelete[0])?.title ?? "This conversation"}" and its history will be permanently removed.`
              : "Selected conversations and their history will be permanently removed."
          }
          onCancel={() => setPendingDelete(null)}
          onConfirm={confirmDelete}
        />
      )}
    </aside>
  );
}
