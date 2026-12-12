// Activity & durable audit log viewer.

import { useEffect, useMemo, useState } from "react";
import type { ServerProfile } from "@coalesce/shared";
import { listAuditEvents, type AuditEventRecord } from "../lib/ipc";

const OUTCOMES = ["all", "approved", "consumed", "denied", "cancelled", "expired"] as const;

function pillTone(outcome: string): string {
  switch (outcome) {
    case "approved":
    case "consumed":
      return "status-pill--success";
    case "denied":
    case "expired":
      return "status-pill--danger";
    case "cancelled":
      return "status-pill--warning";
    default:
      return "status-pill--info";
  }
}

export function ActivityView({
  server,
  initialEvents,
}: {
  server: ServerProfile | null;
  initialEvents?: AuditEventRecord[];
}) {
  const [events, setEvents] = useState<AuditEventRecord[]>(initialEvents ?? []);
  const [outcomeFilter, setOutcomeFilter] = useState<(typeof OUTCOMES)[number]>("all");
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    void listAuditEvents(server?.uuid, 100)
      .then((rows) => {
        setEvents(rows);
        setError(null);
      })
      .catch((e) => setError(String(e instanceof Error ? e.message : e)));
  };

  useEffect(() => {
    if (initialEvents) return;
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server?.uuid]);

  const filtered = useMemo(
    () => (outcomeFilter === "all" ? events : events.filter((e) => e.outcome === outcomeFilter)),
    [events, outcomeFilter]
  );

  return (
    <div className="shell-view-scroll">
      <div className="shell-view-header">
        <div>
          <h1 className="shell-view-title">Activity & Audit</h1>
          <p className="shell-view-subtitle">
            Durable approval and operational evidence {server ? `for ${server.name}` : "across all servers"}
          </p>
        </div>
        <button type="button" className="btn-secondary" onClick={load}>
          Refresh
        </button>
      </div>

      <div style={{ display: "flex", gap: "var(--s-2)", flexWrap: "wrap", marginBottom: "var(--s-4)" }}>
        {OUTCOMES.map((o) => (
          <button
            key={o}
            type="button"
            className={outcomeFilter === o ? "btn-primary" : "btn-ghost"}
            onClick={() => setOutcomeFilter(o)}
          >
            {o}
          </button>
        ))}
      </div>

      {error && (
        <div className="surface-card" style={{ borderColor: "var(--danger)", color: "var(--danger)", marginBottom: "var(--s-4)" }}>
          {error}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="empty-state">
          <div style={{ fontWeight: 600, color: "var(--text-main)" }}>No audit events</div>
          <div>Approvals, denials, and operational actions will appear here.</div>
        </div>
      ) : (
        <div className="surface-card" style={{ padding: 0, overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--fs-label)" }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid var(--border-subtle)", color: "var(--text-dim)" }}>
                <th style={{ padding: "10px 14px" }}>Time</th>
                <th style={{ padding: "10px 14px" }}>Outcome</th>
                <th style={{ padding: "10px 14px" }}>Tool / Capability</th>
                <th style={{ padding: "10px 14px" }}>Detail</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((ev) => (
                <tr key={ev.id} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                  <td style={{ padding: "10px 14px", whiteSpace: "nowrap" }}>
                    <time className="metric" dateTime={ev.createdAt}>
                      {ev.createdAt.replace("T", " ").slice(0, 19)}
                    </time>
                  </td>
                  <td style={{ padding: "10px 14px" }}>
                    <span className={`status-pill ${pillTone(ev.outcome)}`}>{ev.outcome}</span>
                  </td>
                  <td style={{ padding: "10px 14px" }}>
                    <code className="identifier">{ev.capabilityId || ev.toolName || ev.eventType}</code>
                  </td>
                  <td style={{ padding: "10px 14px", color: "var(--text-muted)" }}>
                    {ev.detail || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
