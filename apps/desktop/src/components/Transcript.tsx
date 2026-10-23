import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ChatMessage } from "@coalesce/shared";
import type { AgentEventPayload } from "../lib/ipc";
import { buildTimeline, redactArgs, truncate, type ToolCallView } from "../lib/timeline";
import { safeUrl } from "../lib/markdown";

interface TranscriptProps {
  messages: ChatMessage[];
  loading: boolean;
  /** Latest agent event for the running turn — drives the live activity line. */
  activity?: AgentEventPayload | null;
  /** Accumulated live reply text for the running turn (streamed deltas). */
  liveText?: string;
  /** Active interactive approval request for the running turn. */
  pendingApproval?: AgentEventPayload | null;
  onGrantApproval?: (approvalId: string) => void;
  onDenyApproval?: (approvalId: string) => void;
}

/** One renderer for live and final assistant text — same plugins, same URL policy. */
function Markdown({ text }: { text: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={safeUrl}>
      {text}
    </ReactMarkdown>
  );
}

function activityLabel(a: AgentEventPayload): string {
  switch (a.type) {
    case "agent:task_start":
      return "Working on it…";
    case "agent:iteration":
      return `Thinking (step ${(a.n ?? 0) + 1})…`;
    case "agent:tool":
      return `Running tool: ${a.tool ?? "?"}…`;
    case "agent:tool_result":
      return `Tool ${a.tool ?? "?"} ${a.ok ? "finished" : "failed"}`;
    case "agent:done":
      return "Composing reply…";
    default:
      return "Reasoning & executing tools…";
  }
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

export function Transcript({
  messages,
  loading,
  activity,
  liveText,
  pendingApproval,
  onGrantApproval,
  onDenyApproval,
}: TranscriptProps) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Follow-scroll: stick to the bottom while the operator is already there;
  // reading up pins the view, a jump button returns.
  const [pinned, setPinned] = useState(true);
  const items = useMemo(() => buildTimeline(messages), [messages]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
  };

  const jumpToLatest = () => {
    setPinned(true);
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(() => {
    if (pinned) bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading, liveText, pinned]);

  return (
    <div className="transcript" ref={scrollRef} onScroll={onScroll} style={{ position: "relative" }}>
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
        // Assistant — markdown reply, then one expandable card per tool call,
        // then orphan results (legacy/malformed records render safely).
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
            {it.text && (
              <div className="message-bubble md">
                <Markdown text={it.text} />
              </div>
            )}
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

      {pendingApproval && onGrantApproval && onDenyApproval && (
        <div className="approval-card" style={{ maxWidth: "90%" }}>
          <div className="approval-header">
            <span className="badge warning">Action Approval Required</span>
            <span style={{ fontSize: "11px", color: "var(--text-dim)" }}>one-use</span>
          </div>
          <div style={{ marginTop: "6px", fontSize: "13px" }}>
            The agent requested approval to execute <strong style={{ color: "var(--accent)" }}>{pendingApproval.tool}</strong> on server <code>{pendingApproval.serverUuid}</code>:
          </div>
          <pre className="approval-args">
            {pendingApproval.argsPreview || JSON.stringify(pendingApproval.args ?? {}, null, 2)}
          </pre>
          <div className="approval-actions">
            <button
              className="approval-btn approve"
              onClick={() => onGrantApproval(pendingApproval.approvalId!)}
            >
              Approve Call
            </button>
            <button
              className="approval-btn deny"
              onClick={() => onDenyApproval(pendingApproval.approvalId!)}
            >
              Deny
            </button>
          </div>
        </div>
      )}

      {loading && (
        <div className="message-box assistant">
          <div className="message-meta">Coalesce Agent</div>
          {liveText ? (
            <div className="message-bubble md">
              <Markdown text={liveText} />
              <div className="message-meta" style={{ marginTop: "6px" }}>
                {activity ? activityLabel(activity) : "…"}
              </div>
            </div>
          ) : (
            <div className="message-bubble md thinking-bubble">
              <span className="think-dots" aria-label="thinking">
                <i />
                <i />
                <i />
              </span>
              <span className="think-label">
                {activity ? activityLabel(activity) : "Reasoning & executing tools…"}
              </span>
            </div>
          )}
        </div>
      )}

      {!pinned && (
        <button
          onClick={jumpToLatest}
          aria-label="Jump to latest messages"
          style={{
            position: "sticky",
            bottom: "10px",
            marginLeft: "auto",
            display: "block",
            padding: "4px 12px",
            borderRadius: "999px",
            border: "1px solid var(--border)",
            background: "var(--bg)",
            color: "var(--text-dim)",
            cursor: "pointer",
            fontSize: "12px",
          }}
        >
          ↓ jump to latest
        </button>
      )}

      <div ref={bottomRef} />
    </div>
  );
}
