import { memo, useState } from "react";
import type { ServerProfile, ChatSession } from "@coalesce/shared";
import { ConfirmDialog, ContextMenu, PromptDialog } from "./ui";
import { CoalesceMark } from "./Icons";

function PinIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-label="Pinned"
      style={{ color: "var(--accent-text)", flexShrink: 0 }}
    >
      <path d="M5.5 2h5l-.5 4.5 2 2v1.5H4V8.5l2-2L5.5 2ZM8 10v4" />
    </svg>
  );
}

interface SidebarProps {
  /** When true (inside AppShell), omits duplicate logo, servers, and footer controls. */
  contextual?: boolean;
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

export const Sidebar = memo(function Sidebar({
  contextual = false,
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
  const [collapsed, setCollapsed] = useState(false);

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
    <aside className={`sidebar${contextual ? " contextual-sidebar" : ""}${collapsed ? " contextual-sidebar--collapsed" : ""}`}>
      {contextual ? (
        <div className="sidebar-header">
          {!collapsed && (
            <div className="sidebar-title" style={{ textTransform: "none", letterSpacing: 0, fontSize: "var(--fs-label)", fontWeight: 600 }}>
              <span>Conversations</span>
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            {!collapsed && activeServer && (
              <>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={onOpenSetup}
                  title="Edit server setup context"
                  style={{ minHeight: 26, padding: "0 6px", fontSize: "12px" }}
                >
                  Setup
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={onOpenDocs}
                  title="View workspace discovery docs"
                  style={{ minHeight: 26, padding: "0 6px", fontSize: "12px", color: "var(--accent-text)" }}
                >
                  Docs
                </button>
              </>
            )}
            <button
              type="button"
              className="btn-ghost"
              aria-expanded={!collapsed}
              aria-label={collapsed ? "Expand conversations sidebar" : "Collapse conversations sidebar"}
              onClick={() => setCollapsed((v) => !v)}
              style={{ minHeight: 26, minWidth: 26, padding: 0, fontSize: "12px" }}
            >
              {collapsed ? "»" : "«"}
            </button>
          </div>
        </div>
      ) : (
        <div className="sidebar-header">
          <div className="sidebar-title">
            <CoalesceMark size={18} />
            <span>Coalesce</span>
          </div>
          {activeServer && (
            <div style={{ display: "flex", gap: "8px" }}>
              <button
                type="button"
                onClick={onOpenSetup}
                title="Edit server setup context"
                style={{ fontSize: "11px", color: "var(--text-dim)" }}
              >
                Setup
              </button>
              <button
                type="button"
                onClick={onOpenDocs}
                title="View workspace discovery docs"
                style={{ fontSize: "11px", color: "var(--accent-text)" }}
              >
                Docs
              </button>
            </div>
          )}
        </div>
      )}

      {!contextual && (
        <>
          <div className="sidebar-section-title">
            <span>Servers</span>
            <button
              type="button"
              onClick={() => setShowAddServer(!showAddServer)}
              style={{ color: "var(--accent-text)", fontSize: "12px" }}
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
                placeholder="Application API Key (ptla_, optional — imports all panel servers as admin)"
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
                  background: "var(--accent)",
                  color: "var(--text-inverse)",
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
                className={`sidebar-item sidebar-row ${activeServer?.uuid === s.uuid ? "active" : ""}`}
              >
                <button
                  type="button"
                  className="sidebar-row-main"
                  onClick={() => onSelectServer(s)}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</span>
                  <span style={{ fontSize: "10px", color: "var(--text-dim)" }}>{s.uuid.slice(0, 6)}</span>
                </button>
                <button
                  type="button"
                  className="sidebar-row-action"
                  title="Server settings (description, conventions, custom instructions)"
                  aria-label={`Settings for ${s.name}`}
                  onClick={() => {
                    onSelectServer(s);
                    onOpenSetup();
                  }}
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
        </>
      )}

      {!collapsed && (
        <>
          <div className="sidebar-section-title" style={{ marginTop: contextual ? "4px" : "8px" }}>
            <span>Sessions ({sessions.length})</span>
            {activeServer && (
              <div style={{ display: "flex", gap: "8px" }}>
                {sessions.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setMultiSelectMode(!multiSelectMode);
                      setSelectedSessionIds(new Set());
                    }}
                    style={{
                      fontSize: "11px",
                      color: multiSelectMode ? "var(--warning)" : "var(--text-muted)",
                    }}
                  >
                    {multiSelectMode ? "Cancel" : "Manage"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={onCreateSession}
                  style={{ color: "var(--accent-text)", fontSize: "12px", fontWeight: 500 }}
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
              <button type="button" onClick={handleSelectAll} style={{ color: "var(--text-muted)" }}>
                {selectedSessionIds.size === sessions.length ? "Deselect All" : "Select All"}
              </button>
              {selectedSessionIds.size > 0 && (
                <button
                  type="button"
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
                className={`sidebar-item sidebar-row ${activeSession?.id === sess.id ? "active" : ""}`}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ x: e.clientX, y: e.clientY, session: sess });
                }}
              >
                {multiSelectMode && (
                  <input
                    type="checkbox"
                    aria-label={`Select ${sess.title}`}
                    checked={selectedSessionIds.has(sess.id)}
                    onChange={() => toggleSelectSession(sess.id)}
                    style={{ cursor: "pointer", flexShrink: 0 }}
                  />
                )}
                <button
                  type="button"
                  className="sidebar-row-main"
                  aria-current={activeSession?.id === sess.id ? "true" : undefined}
                  onClick={() => {
                    if (multiSelectMode) {
                      toggleSelectSession(sess.id);
                    } else {
                      onSelectSession(sess);
                    }
                  }}
                >
                  {sess.pinned && <PinIcon />}
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {sess.title}
                  </span>
                </button>
                {sess.contextTokens ? (
                  <span className="metric" style={{ fontSize: "11px", color: "var(--text-dim)", flexShrink: 0 }}>
                    {`${Math.round(sess.contextTokens / 1000)}k`}
                  </span>
                ) : null}
              </div>
            ))}
            {activeServer && sessions.length === 0 && (
              <div style={{ padding: "8px", color: "var(--text-muted)", fontSize: "12px" }}>
                No sessions yet. Click + New.
              </div>
            )}
            {!activeServer && (
              <div style={{ padding: "8px", color: "var(--text-muted)", fontSize: "12px" }}>
                Select a server first
              </div>
            )}
          </div>
        </>
      )}

      {!contextual && (
        <div className="sidebar-footer">
          <button type="button" className="sidebar-footer-btn" onClick={onOpenSettings} title="Client settings">
            ⚙ Settings
          </button>
        </div>
      )}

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
});
