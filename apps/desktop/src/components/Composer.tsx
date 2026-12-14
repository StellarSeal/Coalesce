import { memo, useEffect, useRef, useState } from "react";
import type { PermissionMode } from "@coalesce/shared";

interface ComposerProps {
  /** Session scope key so drafts and pending submissions stay isolated across switches. */
  sessionKey?: string | null;
  /** Provisional server key used before a server has an active session; promoted on first send. */
  provisionalKey?: string | null;
  /** Returns true when the turn was accepted (draft clears); false preserves the draft. */
  onSend: (text: string, planMode: boolean, permissionMode?: PermissionMode) => boolean | Promise<boolean>;
  onCompact: () => void;
  /** Ask the daemon to stop the running turn (flush = checkpoint, not rollback). */
  onStop: () => void;
  /** A turn is running: Send becomes Stop, and Stop stays enabled. */
  running: boolean;
  disabled: boolean;
  contextTokens: number;
  maxContextTokens?: number;
}

export const Composer = memo(function Composer({
  sessionKey,
  provisionalKey,
  onSend,
  onCompact,
  onStop,
  running,
  disabled,
  contextTokens,
  maxContextTokens = 128000,
}: ComposerProps) {
  const key = sessionKey ?? provisionalKey ?? "__default__";
  const isProvisional = !sessionKey && Boolean(provisionalKey);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [submittingKeys, setSubmittingKeys] = useState<Record<string, boolean>>({});
  const [planMode, setPlanMode] = useState(false);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("ask");
  const prevRef = useRef<{ key: string; provisional: boolean }>({ key, provisional: isProvisional });
  const promotedToRef = useRef<Record<string, string>>({});

  // Only promote a draft when a provisional server key becomes a real session id.
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { key, provisional: isProvisional };
    if (prev.provisional && !isProvisional && prev.key !== key) {
      setDrafts((cur) => {
        if (!cur[prev.key] || cur[key]) return cur;
        promotedToRef.current[prev.key] = key;
        return { ...cur, [key]: cur[prev.key], [prev.key]: "" };
      });
    }
  }, [key, isProvisional]);

  const text = drafts[key] ?? "";
  const submitting = Boolean(submittingKeys[key]);

  const setText = (value: string) => {
    setDrafts((prev) => ({ ...prev, [key]: value }));
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || disabled || submitting) return;
    const originKey = key;
    const submittedText = text;
    setSubmittingKeys((prev) => ({ ...prev, [originKey]: true }));
    try {
      const accepted = await onSend(trimmed, planMode, permissionMode);
      if (accepted) {
        const promotedKey = promotedToRef.current[originKey];
        setDrafts((prev) => {
          const next = { ...prev };
          if (prev[originKey] === submittedText) next[originKey] = "";
          if (promotedKey && prev[promotedKey] === submittedText) next[promotedKey] = "";
          return next;
        });
      }
    } finally {
      delete promotedToRef.current[originKey];
      setSubmittingKeys((prev) => {
        if (!prev[originKey]) return prev;
        const next = { ...prev };
        delete next[originKey];
        return next;
      });
    }
  };

  const pct = Math.min(Math.round((contextTokens / maxContextTokens) * 100), 100);

  return (
    <div className="composer-area">
      <div className="composer-input-row">
        <textarea
          className="composer-input"
          placeholder="Ask Coalesce…"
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
          <button className="composer-btn" onClick={handleSend} disabled={disabled || submitting || !text.trim()}>
            Send
          </button>
        )}
      </div>

      <div className="composer-footer">
        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <label
            style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}
            title="Read-only turn: the agent investigates and proposes a plan, and cannot change the server."
          >
            <input type="checkbox" checked={planMode} onChange={(e) => setPlanMode(e.target.checked)} style={{ cursor: "pointer" }} />
            <span style={{ color: planMode ? "var(--accent, var(--warning))" : "var(--text-dim)" }}>Plan mode</span>
          </label>
          <select
            className={`composer-perm-select ${permissionMode === "autonomous" && !planMode ? "autonomous" : ""}`}
            aria-label="Permission mode"
            value={permissionMode}
            disabled={planMode}
            onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
            title={
              planMode
                ? "Plan mode enforces read-only access"
                : permissionMode === "autonomous"
                  ? "Autonomous: auto-approves file edits; destructive actions (commands, power, deletes) still ask"
                  : "Ask for approval before running destructive tool calls"
            }
          >
            <option value="ask">Ask for approval</option>
            <option value="autonomous">Autonomous</option>
          </select>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <span className="metric" style={{ color: pct >= 80 ? "var(--warning)" : "var(--text-dim)", whiteSpace: "nowrap" }}>
            {(contextTokens / 1000).toFixed(1)}k / {Math.round(maxContextTokens / 1000)}k · {pct}%
          </span>
          <button
            onClick={onCompact}
            disabled={disabled}
            style={{
              fontSize: "11px",
              padding: "2px 8px",
              background: "var(--bg-card)",
              border: "1px solid var(--border-subtle)",
              borderRadius: "4px",
              color: "var(--text-muted)",
              whiteSpace: "nowrap",
            }}
            title="Compact older session history using goose-style summarization"
          >
            Compact
          </button>
        </div>
      </div>
    </div>
  );
});
