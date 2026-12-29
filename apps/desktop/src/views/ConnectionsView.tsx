// Unified Connections Hub: Pterodactyl Access Points, External Harnesses (ACP/CLI), and MCP Registrations.

import { useEffect, useState } from "react";
import type { HarnessInfo, PteroAccessPoint } from "@coalesce/shared";
import { Modal } from "../components/ui";
import { PanelForm, UnlinkPanelDialog } from "../components/PanelForm";
import {
  deleteAccessPoint,
  listAccessPoints,
  listHarnesses,
  listMcpProviders,
  panelSlug,
  refreshAccessPoint,
  registerMcpProvider,
  rescanHarnesses,
  storeCredential,
  updateAccessPoint,
  type McpProviderStatus,
} from "../lib/ipc";

function readinessTone(readiness: HarnessInfo["readiness"]): string {
  if (readiness === "ready") return "status-pill--success";
  if (readiness === "installed_unverified" || readiness === "misconfigured") return "status-pill--warning";
  return "";
}

export function ConnectionsView({
  onServersChanged,
  initialAccessPoints,
  initialHarnesses,
  initialMcpProviders,
}: {
  onServersChanged?: () => void | Promise<void>;
  initialAccessPoints?: PteroAccessPoint[];
  initialHarnesses?: HarnessInfo[];
  initialMcpProviders?: McpProviderStatus[];
}) {
  const [accessPoints, setAccessPoints] = useState<PteroAccessPoint[]>(initialAccessPoints ?? []);
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>(initialHarnesses ?? []);
  const [mcpProviders, setMcpProviders] = useState<McpProviderStatus[]>(initialMcpProviders ?? []);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [addingPanel, setAddingPanel] = useState(false);
  const [unlinking, setUnlinking] = useState<PteroAccessPoint | null>(null);

  // Inline key rotation / update state per access point
  const [editingId, setEditingId] = useState<number | null>(null);
  const [newClientKey, setNewClientKey] = useState("");
  const [newAppKey, setNewAppKey] = useState("");
  const [clearAppKey, setClearAppKey] = useState(false);

  const loadAll = () => {
    void listAccessPoints().then(setAccessPoints).catch(() => {});
    void listHarnesses().then(setHarnesses).catch(() => {});
    void listMcpProviders().then(setMcpProviders).catch(() => {});
  };

  useEffect(() => {
    if (
      initialAccessPoints !== undefined ||
      initialHarnesses !== undefined ||
      initialMcpProviders !== undefined
    ) {
      return;
    }
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resetEditor = () => {
    setEditingId(null);
    setNewClientKey("");
    setNewAppKey("");
    setClearAppKey(false);
  };

  const toggleEditor = (ap: PteroAccessPoint) => {
    if (editingId === ap.id) {
      resetEditor();
      return;
    }
    setEditingId(ap.id);
    setNewClientKey("");
    setNewAppKey("");
    setClearAppKey(false);
    setMessage(null);
  };

  const formatRefreshMessage = (
    name: string,
    res: { imported: number; appKeyUsed: boolean; appKeyError?: string }
  ) => {
    if (res.appKeyError) {
      return `Refreshed ${name}: ${res.imported} server(s) imported (app key failed: ${res.appKeyError}).`;
    }
    return `Refreshed ${name}: ${res.imported} server(s) imported${res.appKeyUsed ? " (admin)" : ""}.`;
  };

  const handleRefreshPanel = async (ap: PteroAccessPoint) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await refreshAccessPoint(ap.id);
      setAccessPoints(await listAccessPoints());
      await onServersChanged?.();
      setMessage(formatRefreshMessage(ap.name, res));
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveKeys = async (ap: PteroAccessPoint) => {
    const trimmedClient = newClientKey.trim();
    const trimmedApp = newAppKey.trim();
    if (!trimmedClient && !trimmedApp && !clearAppKey) {
      setMessage("Enter a new key or select Remove saved Application API key.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      if (trimmedClient) {
        await storeCredential(ap.clientKeyRef, trimmedClient);
      }
      if (clearAppKey) {
        await updateAccessPoint(ap.id, { appKeyRef: null });
      } else if (trimmedApp) {
        const nextAppRef = ap.appKeyRef || `ptero/${panelSlug(ap.panelUrl)}/app`;
        await storeCredential(nextAppRef, trimmedApp);
        if (nextAppRef !== ap.appKeyRef) {
          await updateAccessPoint(ap.id, { appKeyRef: nextAppRef });
        }
      }
      const res = await refreshAccessPoint(ap.id);
      setAccessPoints(await listAccessPoints());
      await onServersChanged?.();
      resetEditor();
      setMessage(formatRefreshMessage(ap.name, res));
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const handleRemovePanel = async (id: number) => {
    setBusy(true);
    setMessage(null);
    try {
      await deleteAccessPoint(id);
      if (editingId === id) resetEditor();
      setAccessPoints(await listAccessPoints());
      await onServersChanged?.();
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const handleRescanHarnesses = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const updated = await rescanHarnesses();
      setHarnesses(updated);
      setMessage(`Scanned ${updated.length} harnesses.`);
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = async (provider: string) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await registerMcpProvider(provider);
      setMcpProviders(await listMcpProviders());
      setMessage(`Registered Coalesce MCP for ${res.map((r) => r.provider).join(", ")} (no plaintext keys stored).`);
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="shell-view-scroll">
      <div className="shell-view-header">
        <div>
          <h1 className="shell-view-title">Connections</h1>
          <p className="shell-view-subtitle">
            Pterodactyl panels, external agent harnesses (ACP / CLI), and Coalesce MCP registrations
          </p>
        </div>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => setAddingPanel(true)}>
          Add Panel
        </button>
      </div>

      {addingPanel && (
        <Modal title="Add Panel" onClose={() => { if (!busy) setAddingPanel(false); }}>
          <PanelForm
            busy={busy}
            setBusy={setBusy}
            onCancel={() => setAddingPanel(false)}
            onConnected={async (panel, summary) => {
              setAccessPoints((current) => current.some((ap) => ap.id === panel.id) ? current : [...current, panel]);
              setMessage(summary);
              setAddingPanel(false);
              await onServersChanged?.();
            }}
          />
        </Modal>
      )}

      {unlinking && (
        <UnlinkPanelDialog
          panel={unlinking}
          onCancel={() => setUnlinking(null)}
          onConfirm={() => {
            setUnlinking(null);
            void handleRemovePanel(unlinking.id);
          }}
        />
      )}

      {message && (
        <div className="surface-card" role="status" aria-live="polite" style={{ marginBottom: "var(--s-4)", color: "var(--accent-text)" }}>
          {message}
        </div>
      )}

      <div className="surface-card" style={{ marginBottom: "var(--s-4)" }}>
        <div style={{ fontWeight: 600, marginBottom: "var(--s-3)" }}>
          Pterodactyl Access Points ({accessPoints.length})
        </div>
        {accessPoints.length === 0 ? (
          <div style={{ color: "var(--text-muted)" }}>No panels connected yet. Click Add Panel to configure one.</div>
        ) : (
          accessPoints.map((ap) => (
            <div key={ap.id} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "var(--s-3)",
                  padding: "8px 0",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 500 }}>{ap.name}</span>
                    <span className={`status-pill ${ap.appKeyRef ? "status-pill--violet" : ""}`}>
                      {ap.appKeyRef ? "Admin key linked" : "Client key only"}
                    </span>
                  </div>
                  <div style={{ fontSize: "12px", color: "var(--text-dim)" }}>
                    <code className="identifier">{ap.panelUrl}</code>
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "var(--s-2)", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={() => void handleRefreshPanel(ap)}
                  >
                    Refresh
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={() => toggleEditor(ap)}
                  >
                    Update Keys
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={busy}
                    style={{ color: "var(--danger)" }}
                    onClick={() => setUnlinking(ap)}
                  >
                    Remove
                  </button>
                </div>
              </div>

              {editingId === ap.id && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveKeys(ap);
                  }}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "var(--s-3)",
                    margin: "0 0 12px",
                    padding: "var(--s-3)",
                    background: "var(--bg-input)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: "var(--radius-sm)",
                  }}
                >
                  <div className="setup-field-group">
                    <label className="setup-field-label" htmlFor={`ap-client-key-${ap.id}`}>
                      New Client API Key (ptlc_)
                    </label>
                    <input
                      id={`ap-client-key-${ap.id}`}
                      type="password"
                      className="setup-field-input"
                      placeholder="Leave blank to keep current client key"
                      value={newClientKey}
                      onChange={(e) => setNewClientKey(e.target.value)}
                      onCopy={(e) => e.preventDefault()}
                      onCut={(e) => e.preventDefault()}
                      onContextMenu={(e) => e.preventDefault()}
                    />
                  </div>
                  <div className="setup-field-group">
                    <label className="setup-field-label" htmlFor={`ap-app-key-${ap.id}`}>
                      New Application API Key (ptla_)
                    </label>
                    <input
                      id={`ap-app-key-${ap.id}`}
                      type="password"
                      className="setup-field-input"
                      placeholder="Optional — imports all panel servers as admin"
                      value={newAppKey}
                      disabled={clearAppKey}
                      onChange={(e) => setNewAppKey(e.target.value)}
                      onCopy={(e) => e.preventDefault()}
                      onCut={(e) => e.preventDefault()}
                      onContextMenu={(e) => e.preventDefault()}
                    />
                  </div>
                  {ap.appKeyRef && (
                    <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "12px", color: "var(--text-muted)", cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={clearAppKey}
                        onChange={(e) => {
                          setClearAppKey(e.target.checked);
                          if (e.target.checked) setNewAppKey("");
                        }}
                      />
                      Remove saved Application API key
                    </label>
                  )}
                  <div style={{ display: "flex", gap: "var(--s-2)", alignItems: "center" }}>
                    <button type="submit" className="btn-primary" disabled={busy}>
                      Save &amp; Refresh
                    </button>
                    <button type="button" className="btn-ghost" disabled={busy} onClick={resetEditor}>
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </div>
          ))
        )}
      </div>

      <div className="surface-card" style={{ marginBottom: "var(--s-4)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "var(--s-3)" }}>
          <div style={{ fontWeight: 600 }}>External Harnesses ({harnesses.length})</div>
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => void handleRescanHarnesses()}>
            Rescan
          </button>
        </div>
        {harnesses.length === 0 ? (
          <div style={{ color: "var(--text-muted)" }}>No harness scan results yet.</div>
        ) : (
          harnesses.map((h) => (
            <div
              key={h.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "var(--s-3)",
                padding: "8px 0",
                borderBottom: "1px solid var(--border-subtle)",
                flexWrap: "wrap",
              }}
            >
              <div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <span style={{ fontWeight: 500 }}>{h.name}</span>
                  <span className="status-pill status-pill--violet">{h.transport}</span>
                  <span className={`status-pill ${readinessTone(h.readiness)}`}>{h.readiness}</span>
                </div>
                <div style={{ fontSize: "12px", color: "var(--text-dim)" }}>
                  {h.version ? `v${h.version}` : "not installed"}
                  {h.capabilities.acp ? " · ACP" : ""}
                  {h.capabilities.mcpIsolation ? " · MCP isolated" : ""}
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="surface-card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "var(--s-3)" }}>
          <div>
            <div style={{ fontWeight: 600 }}>Coalesce MCP Registrations</div>
            <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
              Zero plaintext API keys are written to external configs; tools resolve through Coalesce&apos;s local store.
            </div>
          </div>
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => void handleRegister("all")}>
            Register All
          </button>
        </div>
        {mcpProviders.length === 0 ? (
          <div style={{ color: "var(--text-muted)" }}>No MCP provider statuses loaded.</div>
        ) : (
          mcpProviders.map((p) => (
            <div
              key={p.provider}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "var(--s-3)",
                padding: "8px 0",
                borderBottom: "1px solid var(--border-subtle)",
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <span style={{ fontWeight: 500, textTransform: "capitalize" }}>{p.provider}</span>
                  <span className={`status-pill ${p.registered ? "status-pill--success" : ""}`}>
                    {p.registered ? "Registered" : "Not registered"}
                  </span>
                </div>
                <div style={{ fontSize: "12px", color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis" }}>
                  <code className="identifier">{p.configPath}</code>
                </div>
              </div>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => void handleRegister(p.provider)}
              >
                {p.registered ? "Re-register" : "Register"}
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
