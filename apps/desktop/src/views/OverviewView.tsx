// Server Overview view: health metrics, operational identity, and quick actions.

import { useEffect, useState } from "react";
import type { HarnessInfo, ServerProfile, SftpConfig } from "@coalesce/shared";
import { getSftpConfig, listHarnesses, listKnowledgeDocs } from "../lib/ipc";
import type { AppViewId } from "../lib/navigation";
import { StatusDot } from "../components/Icons";

export function OverviewView({
  server,
  daemonOnline,
  setupDone,
  onNavigate,
}: {
  server: ServerProfile | null;
  daemonOnline: boolean;
  setupDone: boolean;
  onNavigate: (view: AppViewId) => void;
}) {
  const [sftp, setSftp] = useState<SftpConfig | null>(null);
  const [docCount, setDocCount] = useState<number | null>(null);
  const [candidateCount, setCandidateCount] = useState<number | null>(null);
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>([]);

  useEffect(() => {
    let active = true;
    void listHarnesses()
      .then((list) => {
        if (active) setHarnesses(list);
      })
      .catch(() => {});
    if (!server) {
      setSftp(null);
      setDocCount(null);
      setCandidateCount(null);
      return () => {
        active = false;
      };
    }
    void getSftpConfig(server.uuid)
      .then((cfg) => {
        if (active) setSftp(cfg);
      })
      .catch(() => {
        if (active) setSftp(null);
      });
    void listKnowledgeDocs(server.uuid)
      .then((docs) => {
        if (!active) return;
        setDocCount(docs.filter((d) => d.status === "published").length);
        setCandidateCount(docs.filter((d) => d.status === "candidate").length);
      })
      .catch(() => {
        if (active) {
          setDocCount(null);
          setCandidateCount(null);
        }
      });
    return () => {
      active = false;
    };
  }, [server]);

  if (!server) {
    return (
      <div className="shell-view-scroll">
        <div className="empty-state">
          <h1 className="shell-view-title">No server selected</h1>
          <p>Add a Pterodactyl panel in Connections or choose a server from the top bar.</p>
          <button type="button" className="btn-primary" onClick={() => onNavigate("connections")}>
            Open Connections
          </button>
        </div>
      </div>
    );
  }

  const readyHarnesses = harnesses.filter((h) => h.readiness === "ready").length;

  return (
    <div className="shell-view-scroll">
      <div className="shell-view-header">
        <div>
          <h1 className="shell-view-title">{server.name}</h1>
          <p className="shell-view-subtitle">
            <code className="identifier">{server.serverId || server.uuid}</code> · {server.panelUrl}
          </p>
        </div>
        <button type="button" className="btn-primary" onClick={() => onNavigate("agent")}>
          Open Agent
        </button>
      </div>

      <div className="shell-metrics-grid">
        <div className="surface-card">
          <div className="shell-metric-label">Daemon</div>
          <div className="shell-metric-value" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "20px" }}>
            <StatusDot tone={daemonOnline ? "success" : "danger"} />
            {daemonOnline ? "Online" : "Offline"}
          </div>
        </div>
        <div className="surface-card">
          <div className="shell-metric-label">Published knowledge</div>
          <div className="shell-metric-value metric">{docCount ?? "—"}</div>
          {candidateCount !== null && candidateCount > 0 && (
            <div style={{ marginTop: 6 }}>
              <span className="status-pill status-pill--warning">
                {candidateCount} {candidateCount === 1 ? "candidate" : "candidates"}
              </span>
            </div>
          )}
        </div>
        <div className="surface-card">
          <div className="shell-metric-label">SFTP transport</div>
          <div className="shell-metric-value" style={{ fontSize: "20px" }}>
            {sftp ? (sftp.readOnly ? "Read-only" : "Read / Write") : "Not configured"}
          </div>
        </div>
        <div className="surface-card">
          <div className="shell-metric-label">Ready harnesses</div>
          <div className="shell-metric-value metric">{readyHarnesses}</div>
        </div>
      </div>

      <div className="surface-card" style={{ marginTop: "var(--s-4)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "var(--s-3)" }}>
          <div>
            <div style={{ fontWeight: 600 }}>Quick actions</div>
            <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
              Workspace setup: {setupDone ? "Configured" : "Pending"} · Environment: {server.environment || "production"}
            </div>
          </div>
          <div style={{ display: "flex", gap: "var(--s-2)", flexWrap: "wrap" }}>
            <button type="button" className="btn-secondary" onClick={() => onNavigate("knowledge")}>
              Knowledge bank
            </button>
            <button type="button" className="btn-secondary" onClick={() => onNavigate("files")}>
              Files / SFTP
            </button>
            <button type="button" className="btn-secondary" onClick={() => onNavigate("tasks")}>
              Tasks & Scheduler
            </button>
            <button type="button" className="btn-secondary" onClick={() => onNavigate("console")}>
              Live Console
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
