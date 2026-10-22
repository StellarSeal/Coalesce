import { useEffect, useMemo, useRef } from "react";
import type { ChatMessage } from "@coalesce/shared";
import { buildTimeline, redactArgs, truncate, type ToolCallView } from "../lib/timeline";

interface TranscriptProps {
  messages: ChatMessage[];
  loading: boolean;
}

/** One expandable card per composite tool call (envelope + provider call id).
 * Native <details> keeps expansion keyboard-accessible; previews are bounded. */
function ToolCard({ call }: { call: ToolCallView }) {
  return (
    <details className="message-tool" style={{ marginTop: "6px" }}>
      <summary style={{ cursor: "pointer", display: "inline-flex", gap: "10px", alignItems: "baseline" }}>
        <span style={{ color: "var(--accent)" }}>{call.name}</span>
        {call.ok !== null && (
          <span style={{ color: call.ok ? "var(--success)" : "var(--danger)" }}>
            {call.ok ? "ok" : "failed"}
          </span>
        )}
        {call.durationMs !== null && (
          <span style={{ color: "var(--text-dim)" }}>{(call.durationMs / 1000).toFixed(1)}s</span>
        )}
        {call.result === null && <span style={{ color: "var(--text-dim)" }}>no result recorded</span>}
      </summary>
      <div style={{ marginTop: "6px" }}>
        <div className="message-meta">Arguments</div>
        <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", margin: "2px 0 8px" }}>
          {redactArgs(call.args)}
        </pre>
        {call.result !== null && (
          <>
            <div className="message-meta">Result</div>
            <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", margin: "2px 0 0" }}>
              {truncate(call.result, 4000)}
            </pre>
          </>
        )}
      </div>
    </details>
  );
}

export function Transcript({ messages, loading }: TranscriptProps) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => buildTimeline(messages), [messages]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  return (
    <div className="transcript">
      {messages.length === 0 && !loading && (
        <div className="anim-in" style={{ color: "var(--text-dim)", textAlign: "center", marginTop: "40px" }}>
          Start a conversation or trigger an autonomous server investigation.
        </div>
      )}

      {items.map((it) => {
        if (it.kind === "user") {
          return (
            <div key={it.key} className="message-box user">
              <div className="message-meta">Operator</div>
              <div className="message-bubble">{it.content}</div>
            </div>
          );
        }
        if (it.kind === "orphan-tool") {
          return (
            <div key={it.key} className="message-box assistant" style={{ maxWidth: "90%" }}>
              <div className="message-meta">Tool Result</div>
              <div className="message-tool">
                <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{truncate(it.content, 4000)}</pre>
              </div>
            </div>
          );
        }
        // Assistant — text, then one expandable card per tool call, then
        // orphan results (legacy/malformed records render safely).
        return (
          <div key={it.key} className="message-box assistant">
            <div className="message-meta">
              {it.summary ? (
                <span className="badge accent" style={{ marginRight: "6px" }}>
                  Compacted Summary
                </span>
              ) : (
                "Coalesce Agent"
              )}
            </div>
            {it.text && <div className="message-bubble">{it.text}</div>}
            {it.calls.map((call) => (
              <ToolCard key={call.key} call={call} />
            ))}
            {it.orphanResults.map((o) => (
              <div key={o.key} className="message-tool">
                <div className="message-meta">Tool Result</div>
                <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{truncate(o.content, 4000)}</pre>
              </div>
            ))}
          </div>
        );
      })}

      {loading && (
        <div className="message-box assistant">
          <div className="message-meta">Coalesce Agent</div>
          <div className="message-bubble" style={{ color: "var(--text-dim)" }}>
            Reasoning &amp; executing tools...
          </div>
        </div>
      )}

      <div ref={bottomRef} />
    </div>
  );
}
