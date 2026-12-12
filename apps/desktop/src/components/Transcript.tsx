import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import type { ChatMessage } from "@coalesce/shared";
import type { AgentEventPayload } from "../lib/ipc";
import { buildTimeline, redactArgs, truncate, type TimelineItem, type ToolCallView } from "../lib/timeline";
import { pendingOperatorText } from "../lib/pendingMessage";
import { safeUrl } from "../lib/markdown";
import { ToolHistory } from "./ToolHistory";
import { CoalesceMark } from "./Icons";

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS = [rehypeHighlight];
const EMPTY_THOUGHTS: readonly string[] = [];
const EMPTY_LIVE_CALLS: readonly ToolCallView[] = [];
const QUICK_PROMPTS = [
  "Check latest logs for errors or crashes",
  "Summarize installed plugins and versions",
  "Review server resource health and TPS",
] as const;

interface TranscriptProps {
  messages: ChatMessage[];
  loading: boolean;
  /** Latest agent event for the running turn — drives the live activity line. */
  activity?: AgentEventPayload | null;
  /** Accumulated live reply text for the running turn (streamed deltas). */
  liveText?: string;
  /** Pre-tool narration paragraphs flushed so far this turn (live only). */
  thoughts?: readonly string[];
  /** Wall-clock start of the running turn — drives the elapsed counter. */
  turnStartTs?: string | null;
  /** Tool calls made so far in the running turn (from live agent events). */
  liveCalls?: readonly ToolCallView[];
  /** Operator text sent this turn that no durable row shows yet. */
  pendingUserText?: string | null;
  /** Active interactive approval request for the running turn. */
  pendingApproval?: AgentEventPayload | null;
  onGrantApproval?: (approvalId: string) => void;
  onDenyApproval?: (approvalId: string) => void;
  onQuickPrompt?: (text: string) => void;
}

/** One renderer for live and final assistant text — same plugins, same URL policy. */
const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} urlTransform={safeUrl}>
      {text}
    </ReactMarkdown>
  );
});

const TimelineRow = memo(function TimelineRow({ item: it }: { item: TimelineItem }) {
  if (it.kind === "user") {
    return (
      <div className="message-box user">
        <div className="message-meta">Operator</div>
        <div className="message-bubble">{it.content}</div>
      </div>
    );
  }
  if (it.kind === "orphan-tool") {
    return (
      <div className="message-box assistant" style={{ maxWidth: "90%" }}>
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
    <div className="message-box assistant">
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
      <ToolHistory calls={it.calls} />
      {it.orphanResults.map((o) => (
        <div key={o.key} className="message-tool">
          <div className="message-meta">Tool Result</div>
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{truncate(o.content, 4000)}</pre>
        </div>
      ))}
    </div>
  );
});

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

const fmtElapsed = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Live status line: elapsed time, the running tool with its args, and tool
 * progress — more than a static "Working on it…". Ticks once per second. */
const ActivityLine = memo(function ActivityLine({
  activity = null,
  liveCalls,
  startedAt,
}: {
  activity?: AgentEventPayload | null;
  liveCalls: readonly ToolCallView[];
  startedAt: string | null;
}) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const open = [...liveCalls].reverse().find((c) => c.result === null);
  const done = liveCalls.filter((c) => c.result !== null).length;
  const started = startedAt ? Date.parse(startedAt) : NaN;
  const bits = [
    open
      ? `running ${open.name}${open.args ? ` ${redactArgs(open.args, 120)}` : ""}`
      : activity
        ? activityLabel(activity)
        : "Reasoning…",
    liveCalls.length > 0 ? `${done}/${liveCalls.length} tools` : null,
    !isNaN(started) ? fmtElapsed(Date.now() - started) : null,
  ].filter(Boolean);
  return <span className="think-label">{bits.join(" · ")}</span>;
});

export const Transcript = memo(function Transcript({
  messages,
  loading,
  activity,
  liveText,
  thoughts = EMPTY_THOUGHTS,
  turnStartTs = null,
  liveCalls = EMPTY_LIVE_CALLS,
  pendingUserText = null,
  pendingApproval,
  onGrantApproval,
  onDenyApproval,
  onQuickPrompt,
}: TranscriptProps) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Follow-scroll: stick to the bottom while the operator is already there;
  // reading up pins the view, a jump button returns.
  const [pinned, setPinned] = useState(true);
  const items = useMemo(() => buildTimeline(messages), [messages]);
  // The operator's message must stay on screen for the whole turn, even if a
  // refetch replaced the optimistic row with a shorter durable list.
  const pendingText = useMemo(
    () => pendingOperatorText(pendingUserText, messages),
    [pendingUserText, messages]
  );

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
  }, []);

  const jumpToLatest = useCallback(() => {
    setPinned(true);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, []);

  useEffect(() => {
    if (pinned && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, loading, liveText, thoughts, pinned]);

  return (
    <div className="transcript" ref={scrollRef} onScroll={onScroll} style={{ position: "relative" }}>
      {messages.length === 0 && !loading && (
        <div className="transcript-empty anim-in">
          <CoalesceMark size={32} />
          <div className="transcript-empty-title">Ready to inspect your server</div>
          <p className="transcript-empty-sub">
            Start a conversation to read logs, inspect plugin configs, or propose safe changes with exact per-call approval.
          </p>
          {onQuickPrompt && (
            <div className="transcript-quick-prompts">
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="btn-secondary"
                  onClick={() => onQuickPrompt(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {items.map((it) => (
        <TimelineRow key={it.key} item={it} />
      ))}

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

      {pendingText && (
        <div className="message-box user">
          <div className="message-meta">Operator</div>
          <div className="message-bubble">{pendingText}</div>
        </div>
      )}

      {loading && (
        <div className="message-box assistant">
          <div className="message-meta">Coalesce Agent</div>
          {/* Pre-tool narration: one dim paragraph per flushed segment, gone
              once the durable reply replaces the turn. */}
          {thoughts.length > 0 && (
            <details className="thought-block" open>
              <summary className="think-label">agent notes · {thoughts.length}</summary>
              {thoughts.map((t, i) => (
                <div key={i} className="message-bubble md thought-para">
                  <Markdown text={t} />
                </div>
              ))}
            </details>
          )}
          {liveCalls.length > 0 && <ToolHistory calls={liveCalls} label="Tool activity" defaultOpen />}
          {liveText ? (
            <div className="message-bubble md">
              <Markdown text={liveText} />
              <div className="message-meta" style={{ marginTop: "6px" }}>
                <ActivityLine activity={activity} liveCalls={liveCalls} startedAt={turnStartTs} />
              </div>
            </div>
          ) : (
            <div className="message-bubble md thinking-bubble">
              <span className="think-dots" aria-label="thinking">
                <i />
                <i />
                <i />
              </span>
              <ActivityLine activity={activity} liveCalls={liveCalls} startedAt={turnStartTs} />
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
});
