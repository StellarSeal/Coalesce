import { useEffect, useState } from "react";
import type { ServerProfile } from "@coalesce/shared";
import { promptPreview, type PromptPreview } from "../lib/ipc";

interface SetupModalProps {
  server: ServerProfile;
  initialSetup?: {
    description?: string;
    context?: string;
    conventions?: string;
    instructions?: string;
  };
  onSave: (setup: { description?: string; context?: string; conventions?: string; instructions?: string }) => void;
  onCancel: () => void;
}

export function SetupModal({ server, initialSetup, onSave, onCancel }: SetupModalProps) {
  const [description, setDescription] = useState(initialSetup?.description || "");
  const [context, setContext] = useState(initialSetup?.context || "");
  const [conventions, setConventions] = useState(initialSetup?.conventions || "");
  const [instructions, setInstructions] = useState(initialSetup?.instructions || "");
  const [preview, setPreview] = useState<PromptPreview | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  // Load the effective prompt preview on demand (first open of the details pane).
  useEffect(() => {
    if (!previewOpen || preview) return;
    promptPreview(server.uuid).then(setPreview).catch(() => setPreview(null));
  }, [previewOpen, preview, server.uuid]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSave({ description, context, conventions, instructions });
  };

  return (
    <div className="modal-overlay">
      <div className="modal-card">
        <div className="modal-header">
          <div className="modal-title">Server Setup: {server.name}</div>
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

          <div className="modal-form-group">
            <label className="modal-label">
              Custom Instructions{" "}
              <span style={{ color: "var(--text-dim)", fontWeight: 400 }}>
                (per-server, injected into every prompt — max 8000 chars)
              </span>
            </label>
            <textarea
              className="modal-input"
              rows={4}
              placeholder="e.g. Prefer concise reports; always show the exact config diff before applying it"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
            />
            <button
              type="button"
              onClick={() => setInstructions("")}
              style={{
                marginTop: "4px",
                alignSelf: "flex-start",
                padding: "2px 10px",
                borderRadius: "4px",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-muted)",
                fontSize: "12px",
                cursor: "pointer",
              }}
            >
              Reset instructions
            </button>
          </div>

          <details
            style={{ fontSize: "12px", color: "var(--text-muted)" }}
            open={previewOpen}
            onToggle={(e) => setPreviewOpen((e.target as HTMLDetailsElement).open)}
          >
            <summary style={{ cursor: "pointer" }}>Effective prompt preview</summary>
            {preview ? (
              <div style={{ marginTop: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
                <div>
                  {preview.sections.map((s) => (
                    <div key={s.label} style={{ display: "flex", gap: "8px" }}>
                      <span style={{ color: "var(--text-dim)" }}>
                        {s.readOnly ? "🔒" : "•"} {s.label}
                      </span>
                      <span style={{ color: "var(--text-dim)" }}>— {s.source}</span>
                    </div>
                  ))}
                </div>
                <div style={{ color: "var(--text-dim)" }}>
                  Settings: {preview.settings.provider || "unset"} / {preview.settings.model} (
                  {preview.settings.source})
                </div>
                <div style={{ color: "var(--text-dim)", fontStyle: "italic" }}>
                  CLI preview shows only the Coalesce-supplied context prefix — the CLI's own
                  system prompt is not known or shown.
                </div>
                <pre
                  style={{
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    maxHeight: "160px",
                    overflow: "auto",
                    margin: "0",
                    fontSize: "11px",
                  }}
                >
                  {preview.cli.prefix}
                </pre>
              </div>
            ) : (
              <div style={{ marginTop: "6px", color: "var(--text-dim)" }}>loading…</div>
            )}
          </details>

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
