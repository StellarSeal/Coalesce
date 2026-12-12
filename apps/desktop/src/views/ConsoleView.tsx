// Live Console view: full obsidian terminal surface with filtering, pause, copy, and clear.

import { memo, useMemo, useRef, useState } from "react";
import { StatusDot } from "../components/Icons";
import { daemonLogStore, useDaemonLogs } from "../lib/streamStore";

export const ConsoleView = memo(function ConsoleView({
  logs,
  daemonOnline,
  onClear,
}: {
  logs?: readonly string[];
  daemonOnline: boolean;
  onClear?: () => void;
}) {
  const storeLogs = useDaemonLogs();
  const activeLogs = logs ?? storeLogs;
  const handleClear = onClear ?? daemonLogStore.clear;
  const [filter, setFilter] = useState("");
  const [paused, setPaused] = useState(false);
  const pausedSnapshotRef = useRef<readonly string[] | null>(null);

  const sourceLogs = paused ? (pausedSnapshotRef.current ?? activeLogs) : activeLogs;

  const visibleLogs = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q ? sourceLogs.filter((l) => l.toLowerCase().includes(q)) : sourceLogs;
    return paused ? list.slice(-200) : list.slice(-500);
  }, [sourceLogs, filter, paused]);

  const togglePause = () => {
    setPaused((prev) => {
      if (!prev) {
        pausedSnapshotRef.current = activeLogs;
      } else {
        pausedSnapshotRef.current = null;
      }
      return !prev;
    });
  };

  const handleCopy = () => {
    void navigator.clipboard?.writeText(visibleLogs.join("\n"));
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "var(--s-3)",
          padding: "var(--s-3) var(--s-4)",
          borderBottom: "1px solid var(--border-subtle)",
          background: "var(--bg-panel)",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "var(--s-3)" }}>
          <h1 style={{ fontSize: "var(--fs-section)", fontWeight: 600 }}>Console</h1>
          <span className={`status-pill ${daemonOnline ? "status-pill--success" : "status-pill--danger"}`}>
            <StatusDot tone={daemonOnline ? "success" : "danger"} />
            {daemonOnline ? "Streaming" : "Disconnected"}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "var(--s-2)" }}>
          <input
            type="text"
            aria-label="Filter console output"
            placeholder="Filter logs..."
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            style={{
              minHeight: 32,
              padding: "0 10px",
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--border-strong)",
              background: "var(--bg-input)",
              color: "var(--text-main)",
              fontSize: "var(--fs-label)",
            }}
          />
          <button type="button" className="btn-secondary" onClick={togglePause}>
            {paused ? "Resume" : "Pause"}
          </button>
          <button type="button" className="btn-secondary" onClick={handleCopy}>
            Copy
          </button>
          <button type="button" className="btn-ghost" onClick={handleClear}>
            Clear
          </button>
        </div>
      </div>

      <div
        className="console"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: "var(--s-4)",
          background: "var(--bg-console)",
          color: "var(--text-main)",
          userSelect: "text",
        }}
      >
        {visibleLogs.length === 0 ? (
          <div style={{ color: "var(--text-muted)", padding: "var(--s-6) 0" }}>
            {filter.trim() ? "No lines match the current filter." : "No console lines captured yet."}
          </div>
        ) : (
          visibleLogs.map((line, i) => (
            <div key={i} style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", padding: "1px 0" }}>
              {line}
            </div>
          ))
        )}
      </div>
    </div>
  );
});
