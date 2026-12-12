import { memo, useState, useRef, useEffect } from "react";
import type { AgentEventPayload } from "../lib/ipc";
import {
  agentEventStore,
  daemonLogStore,
  useAgentEventCount,
  useAgentEvents,
  useDaemonLogCount,
  useDaemonLogs,
} from "../lib/streamStore";

interface ConsoleDrawerProps {
  logs?: readonly string[];
  events?: readonly AgentEventPayload[];
  onClear?: () => void;
}

const DEFAULT_CLEAR = () => {
  daemonLogStore.clear();
  agentEventStore.clear();
};

function ConsoleDrawerStream({
  activeTab,
  logs,
  events,
}: {
  activeTab: "events" | "logs";
  logs?: readonly string[];
  events?: readonly AgentEventPayload[];
}) {
  const storeLogs = useDaemonLogs();
  const storeEvents = useAgentEvents();
  const activeLogs = logs ?? storeLogs;
  const activeEvents = events ?? storeEvents;
  const streamRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = streamRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeLogs, activeEvents, activeTab]);

  return (
    <div className="console-stream" ref={streamRef}>
      {activeTab === "events" ? (
        <>
          {activeEvents.length === 0 && (
            <div style={{ color: "var(--text-dim)" }}>No active agent telemetry yet.</div>
          )}
          {activeEvents.map((ev, i) => {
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
              <div key={i} className="log-line event">
                {text}
              </div>
            );
          })}
        </>
      ) : (
        <>
          {activeLogs.length === 0 && (
            <div style={{ color: "var(--text-dim)" }}>No daemon log lines received.</div>
          )}
          {activeLogs.map((line, i) => (
            <div key={i} className="log-line">
              {line}
            </div>
          ))}
        </>
      )}
    </div>
  );
}

export const ConsoleDrawer = memo(function ConsoleDrawer({
  logs,
  events,
  onClear = DEFAULT_CLEAR,
}: ConsoleDrawerProps) {
  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<"events" | "logs">("events");
  const storeLogCount = useDaemonLogCount();
  const storeEventCount = useAgentEventCount();
  const logCount = logs ? logs.length : storeLogCount;
  const eventCount = events ? events.length : storeEventCount;

  // Clicking the active tab toggles the drawer; another tab switches + opens.
  const clickTab = (tab: "events" | "logs") => {
    setExpanded(tab === activeTab ? !expanded : true);
    setActiveTab(tab);
  };

  return (
    <div className={`console-drawer ${expanded ? "expanded" : "collapsed"}`}>
      <div className="console-bar" onClick={() => setExpanded(!expanded)}>
        <div className="console-tabs" onClick={(e) => e.stopPropagation()}>
          <button
            className={`console-tab ${activeTab === "events" ? "active" : ""}`}
            aria-expanded={expanded && activeTab === "events"}
            onClick={() => clickTab("events")}
          >
            ● Live Agent Mirror ({eventCount})
          </button>
          <button
            className={`console-tab ${activeTab === "logs" ? "active" : ""}`}
            aria-expanded={expanded && activeTab === "logs"}
            onClick={() => clickTab("logs")}
          >
            Daemon Logs ({logCount})
          </button>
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
          <span
            style={{ fontSize: "11px", color: "var(--text-dim)", cursor: "pointer" }}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "▼ Collapse" : "▲ Console"}
          </span>
        </div>
      </div>

      {expanded && (
        <ConsoleDrawerStream activeTab={activeTab} logs={logs} events={events} />
      )}
    </div>
  );
});
