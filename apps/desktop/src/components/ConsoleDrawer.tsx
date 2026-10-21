import { useState, useRef, useEffect } from "react";
import type { AgentEventPayload } from "../lib/ipc";

interface ConsoleDrawerProps {
  logs: string[];
  events: AgentEventPayload[];
  onClear: () => void;
}

export function ConsoleDrawer({ logs, events, onClear }: ConsoleDrawerProps) {
  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<"events" | "logs">("events");
  const streamEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (expanded) {
      streamEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [logs, events, expanded, activeTab]);

  return (
    <div className={`console-drawer ${expanded ? "expanded" : "collapsed"}`}>
      <div className="console-bar" onClick={() => setExpanded(!expanded)}>
        <div className="console-tabs" onClick={(e) => e.stopPropagation()}>
          <span
            className={`console-tab ${activeTab === "events" ? "active" : ""}`}
            onClick={() => {
              setActiveTab("events");
              if (!expanded) setExpanded(true);
            }}
          >
            ● Live Agent Mirror ({events.length})
          </span>
          <span
            className={`console-tab ${activeTab === "logs" ? "active" : ""}`}
            onClick={() => {
              setActiveTab("logs");
              if (!expanded) setExpanded(true);
            }}
          >
            Daemon Logs ({logs.length})
          </span>
        </div>

        <div
          style={{ display: "flex", gap: "10px", alignItems: "center" }}
          onClick={(e) => e.stopPropagation()}
        >
          {expanded && (
            <button
              onClick={onClear}
              style={{ fontSize: "10px", color: "var(--text-dim)" }}
            >
              Clear
            </button>
          )}
          <span style={{ fontSize: "11px", color: "var(--text-dim)", cursor: "pointer" }} onClick={() => setExpanded(!expanded)}>
            {expanded ? "▼ Collapse" : "▲ Console"}
          </span>
        </div>
      </div>

      {expanded && (
        <div className="console-stream">
          {activeTab === "events" ? (
            <>
              {events.length === 0 && (
                <div style={{ color: "var(--text-dim)" }}>No active agent telemetry yet.</div>
              )}
              {events.map((ev, i) => {
                let text = "";
                if (ev.type === "agent:task_start") {
                  text = `[START] Task: "${ev.prompt}"`;
                } else if (ev.type === "agent:iteration") {
                  text = `[LOOP] Iteration #${ev.n}`;
                } else if (ev.type === "agent:tool") {
                  text = `[TOOL] Executing ${ev.tool} args: ${ev.argsPreview}`;
                } else if (ev.type === "agent:tool_result") {
                  text = `[TOOL] ${ev.tool} -> ${ev.ok ? "SUCCESS" : "FAIL/BLOCKED"}`;
                } else if (ev.type === "agent:done") {
                  text = `[DONE] Summary: ${ev.summary}`;
                } else {
                  text = JSON.stringify(ev);
                }
                return (
                  <div key={i} className={`log-line event`}>
                    {text}
                  </div>
                );
              })}
            </>
          ) : (
            <>
              {logs.length === 0 && (
                <div style={{ color: "var(--text-dim)" }}>No daemon log lines received.</div>
              )}
              {logs.map((line, i) => (
                <div key={i} className="log-line">
                  {line}
                </div>
              ))}
            </>
          )}
          <div ref={streamEndRef} />
        </div>
      )}
    </div>
  );
}
