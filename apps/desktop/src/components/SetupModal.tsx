import { useState } from "react";
import type { ServerProfile } from "@coalesce/shared";

interface SetupModalProps {
  server: ServerProfile;
  initialSetup?: {
    description?: string;
    context?: string;
    conventions?: string;
  };
  onSave: (setup: { description?: string; context?: string; conventions?: string }) => void;
  onCancel: () => void;
}

export function SetupModal({ server, initialSetup, onSave, onCancel }: SetupModalProps) {
  const [description, setDescription] = useState(initialSetup?.description || "");
  const [context, setContext] = useState(initialSetup?.context || "");
  const [conventions, setConventions] = useState(initialSetup?.conventions || "");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSave({ description, context, conventions });
  };

  return (
    <div className="modal-overlay">
      <div className="modal-card">
        <div className="modal-header">
          <div className="modal-title">Initial Server Setup: {server.name}</div>
          <button onClick={onCancel} style={{ color: "var(--text-dim)", fontSize: "16px" }}>
            ✕
          </button>
        </div>

        <p style={{ fontSize: "12px", color: "var(--text-muted)" }}>
          Provide baseline server context before starting the first agent session. The agent will
          read this setup before every investigation.
        </p>

        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          <div className="modal-form-group">
            <label className="modal-label">Server Description</label>
            <input
              className="modal-input"
              placeholder="e.g. Paper 1.20.4 SMP server with custom economy and survival plugins"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div className="modal-form-group">
            <label className="modal-label">Operating Context &amp; Known Issues</label>
            <textarea
              className="modal-input"
              rows={3}
              placeholder="e.g. TPS drops around 8 PM; plugin X has a memory leak in chunk ticking"
              value={context}
              onChange={(e) => setContext(e.target.value)}
            />
          </div>

          <div className="modal-form-group">
            <label className="modal-label">Agent Conventions &amp; Boundaries</label>
            <textarea
              className="modal-input"
              rows={2}
              placeholder="e.g. Always backup before editing configs; do not touch database.yml"
              value={conventions}
              onChange={(e) => setConventions(e.target.value)}
            />
          </div>

          <div className="modal-actions">
            <button
              type="button"
              onClick={onCancel}
              style={{
                padding: "8px 14px",
                borderRadius: "4px",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-muted)",
              }}
            >
              Skip for now
            </button>
            <button
              type="submit"
              style={{
                padding: "8px 16px",
                background: "var(--text-main)",
                color: "#000",
                fontWeight: 600,
                borderRadius: "4px",
              }}
            >
              Save &amp; Continue
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
