// Unified Connections Hub: Pterodactyl Access Points, External Harnesses (ACP/CLI), and MCP Registrations.

import { useEffect, useState } from "react";
import type { HarnessInfo, PteroAccessPoint } from "@coalesce/shared";
import {
  deleteAccessPoint,
  listAccessPoints,
  listHarnesses,
  listMcpProviders,
  registerMcpProvider,
  rescanHarnesses,
  type McpProviderStatus,
} from "../lib/ipc";

function readinessTone(readiness: HarnessInfo["readiness"]): string {
  if (readiness === "ready") return "status-pill--success";
  if (readiness === "installed_unverified" || readiness === "misconfigured") return "status-pill--warning";
  return "";
}

export function ConnectionsView({
  onAddPanel,
  initialAccessPoints,
  initialHarnesses,
  initialMcpProviders,
}: {
  onAddPanel: () => void;
  initialAccessPoints?: PteroAccessPoint[];
  initialHarnesses?: HarnessInfo[];
  initialMcpProviders?: McpProviderStatus[];
}) {
  const [accessPoints, setAccessPoints] = useState<PteroAccessPoint[]>(initialAccessPoints ?? []);
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>(initialHarnesses ?? []);
  const [mcpProviders, setMcpProviders] = useState<McpProviderStatus[]>(initialMcpProviders ?? []);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
        <button type="button" className="btn-primary" onClick={onAddPanel}>
          Add Panel
        </button>
      </div>

      {message && (
        <div className="surface-card" style={{ marginBottom: "var(--s-4)", color: "var(--accent-text)" }}>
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
            <div
              key={ap.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "var(--s-3)",
                padding: "8px 0",
                borderBottom: "1px solid var(--border-subtle)",
              }}
            >
              <div>
                <div style={{ fontWeight: 500 }}>{ap.name}</div>
                <div style={{ fontSize: "12px", color: "var(--text-dim)" }}>
                  <code className="identifier">{ap.panelUrl}</code>
                </div>
              </div>
              <button
                type="button"
                className="btn-ghost"
                style={{ color: "var(--danger)" }}
                onClick={async () => {
                  await deleteAccessPoint(ap.id);
                  setAccessPoints(await listAccessPoints());
                }}
              >
                Remove
              </button>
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
