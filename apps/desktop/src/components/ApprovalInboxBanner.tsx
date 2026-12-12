// Sticky operational approval inbox banner inside the Agent workspace.
// Always attributes the pending approval to its true owning server and session.

import { memo } from "react";
import type { ChatSession, ServerProfile } from "@coalesce/shared";
import type { AgentEventPayload } from "../lib/ipc";
import { StatusDot } from "./Icons";

export const ApprovalInboxBanner = memo(function ApprovalInboxBanner({
  approvals,
  servers = [],
  sessions = [],
  serverName,
  onApprove,
  onDeny,
}: {
  approvals: AgentEventPayload[];
  servers?: ServerProfile[];
  sessions?: ChatSession[];
  serverName?: string | null;
  onApprove: (approvalId: string) => void;
  onDeny: (approvalId: string) => void;
}) {
  if (approvals.length === 0) return null;
  const first = approvals[0];
  const id = first.approvalId ?? "";
  const owningServer =
    servers.find(
      (s) =>
        (first.serverUuid && s.uuid === first.serverUuid) ||
        (first.serverId && (s.serverId === first.serverId || s.uuid === first.serverId))
    ) ?? null;
  const owningSession =
    sessions.find((s) => first.sessionId && s.id === first.sessionId) ?? null;
  const displayServer = owningServer?.name ?? first.serverId ?? first.serverUuid ?? serverName ?? "Unknown server";
  const argsPreview = first.argsPreview || (first.args ? JSON.stringify(first.args) : "");

  return (
    <div className="shell-approval-banner" role="alert" aria-live="polite">
      <div className="shell-approval-meta">
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
          <StatusDot tone="warning" />
          <span>
            Approval required: <code className="identifier">{first.tool || "operation"}</code>
          </span>
          {approvals.length > 1 && (
            <span className="status-pill status-pill--warning">+{approvals.length - 1} queued</span>
          )}
        </div>
        <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
          Server: <strong>{displayServer}</strong>
          {owningSession ? ` · Session: ${owningSession.title}` : first.sessionId ? ` · Session: ${first.sessionId.slice(0, 8)}` : ""}
          {" · "}
          {argsPreview ? <code className="identifier">{argsPreview.slice(0, 140)}</code> : "Exact arguments bound"}
        </div>
      </div>
      <div className="shell-approval-actions">
        <button type="button" className="btn-secondary" onClick={() => id && onDeny(id)}>
          Deny
        </button>
        <button type="button" className="btn-primary" onClick={() => id && onApprove(id)}>
          Approve
        </button>
      </div>
    </div>
  );
});
