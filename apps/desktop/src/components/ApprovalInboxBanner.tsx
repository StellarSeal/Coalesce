// Sticky operational approval inbox banner inside the Agent workspace.

import type { AgentEventPayload } from "../lib/ipc";
import { StatusDot } from "./Icons";

export function ApprovalInboxBanner({
  approvals,
  serverName,
  onApprove,
  onDeny,
}: {
  approvals: AgentEventPayload[];
  serverName: string | null;
  onApprove: (approvalId: string) => void;
  onDeny: (approvalId: string) => void;
}) {
  if (approvals.length === 0) return null;
  const first = approvals[0];
  const id = first.approvalId ?? "";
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
          {serverName ? `Server: ${serverName} · ` : ""}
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
}
