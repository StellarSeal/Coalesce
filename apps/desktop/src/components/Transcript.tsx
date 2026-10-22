import { useEffect, useRef } from "react";
import type { ChatMessage } from "@coalesce/shared";

interface TranscriptProps {
  messages: ChatMessage[];
  loading: boolean;
}

function parseAssistantContent(content: string): { text: string; toolCalls: unknown[] } {
  try {
    const p = JSON.parse(content);
    if (typeof p === "object" && p !== null && ("text" in p || "tool_calls" in p)) {
      return { text: p.text || "", toolCalls: p.tool_calls || [] };
    }
  } catch {
    // raw plain text
  }
  return { text: content, toolCalls: [] };
}

export function Transcript({ messages, loading }: TranscriptProps) {
  const bottomRef = useRef<HTMLDivElement>(null);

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

      {messages.map((m) => {
        const isUser = m.role === "user";
        const isTool = m.role === "tool";
        const isSummary = m.content.startsWith("# Conversation Summary");

        if (isTool) {
          let toolData = m.content;
          try {
            const parsed = JSON.parse(m.content);
            toolData = parsed.content || m.content;
          } catch {
            // raw
          }
          return (
            <div key={m.id} className="message-box assistant" style={{ maxWidth: "90%" }}>
              <div className="message-meta">Tool Result</div>
              <div className="message-tool">
                <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{toolData}</pre>
              </div>
            </div>
          );
        }

        if (isUser) {
          return (
            <div key={m.id} className="message-box user">
              <div className="message-meta">Operator</div>
              <div className="message-bubble">{m.content}</div>
            </div>
          );
        }

        // Assistant
        const { text, toolCalls } = parseAssistantContent(m.content);

        return (
          <div key={m.id} className="message-box assistant">
            <div className="message-meta">
              {isSummary ? (
                <span className="badge accent" style={{ marginRight: "6px" }}>
                  Compacted Summary
                </span>
              ) : (
                "Coalesce Agent"
              )}
            </div>
            {text && <div className="message-bubble">{text}</div>}
            {toolCalls && toolCalls.length > 0 && (
              <div className="message-tool">
                <span style={{ color: "var(--accent)" }}>Tool Calls:</span>{" "}
                {(toolCalls as { function?: { name?: string } }[])
                  .map((tc) => tc.function?.name || "tool")
                  .join(", ")}
              </div>
            )}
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
