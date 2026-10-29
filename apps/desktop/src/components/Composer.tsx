import { useState } from "react";

interface ComposerProps {
  onSend: (text: string, confirmDestructive: boolean, planMode: boolean) => void;
  onCompact: () => void;
  /** Ask the daemon to stop the running turn (flush = checkpoint, not rollback). */
  onStop: () => void;
  /** A turn is running: Send becomes Stop, and Stop stays enabled. */
  running: boolean;
  disabled: boolean;
  contextTokens: number;
  maxContextTokens?: number;
}

export function Composer({
  onSend,
  onCompact,
  onStop,
  running,
  disabled,
  contextTokens,
  maxContextTokens = 128000,
}: ComposerProps) {
  const [text, setText] = useState("");
  const [confirmDestructive, setConfirmDestructive] = useState(false);
  const [planMode, setPlanMode] = useState(false);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleSend = () => {
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    onSend(trimmed, confirmDestructive, planMode);
    setText("");
  };

  const pct = Math.min(Math.round((contextTokens / maxContextTokens) * 100), 100);

  return (
    <div className="composer-area">
      <div className="composer-input-row">
        <textarea
          className="composer-input"
          placeholder="Instruct agent (e.g., 'Check latest crash logs and fix the plugin config')..."
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          rows={2}
        />
        {running ? (
          <button
            className="composer-btn stop"
            onClick={onStop}
            title="Stop the running turn. Work already done is kept as a checkpoint."
          >
            Stop
          </button>
        ) : (
          <button className="composer-btn" onClick={handleSend} disabled={disabled || !text.trim()}>
            Send
          </button>
        )}
      </div>

      <div className="composer-footer">
        <label
          style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}
          title="Read-only turn: the agent investigates and proposes a plan, and cannot change the server."
        >
          <input type="checkbox" checked={planMode} onChange={(e) => setPlanMode(e.target.checked)} style={{ cursor: "pointer" }} />
          <span style={{ color: planMode ? "var(--accent, var(--warning))" : "var(--text-dim)" }}>Plan mode</span>
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={confirmDestructive}
            onChange={(e) => setConfirmDestructive(e.target.checked)}
            style={{ cursor: "pointer" }}
          />
          <span style={{ color: confirmDestructive ? "var(--warning)" : "var(--text-dim)" }}>
            Allow Destructive Actions (write_file, power)
          </span>
        </label>

        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <span style={{ color: pct >= 80 ? "var(--warning)" : "var(--text-dim)" }}>
            Context: {contextTokens} / {maxContextTokens} tok ({pct}%)
          </span>
          <button
            onClick={onCompact}
            disabled={disabled}
            style={{
              fontSize: "11px",
              padding: "2px 6px",
              background: "var(--bg-card)",
              border: "1px solid var(--border-subtle)",
              borderRadius: "4px",
              color: "var(--text-muted)",
            }}
            title="Compact older session history using goose-style summarization"
          >
            Compact Now
          </button>
        </div>
      </div>
    </div>
  );
}
