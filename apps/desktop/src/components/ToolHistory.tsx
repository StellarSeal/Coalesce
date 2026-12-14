import { memo, useState } from "react";
import { redactArgs, truncate, type ToolCallView } from "../lib/timeline";
import { Modal } from "./ui";

/** One-line arg preview: secrets redacted, whitespace collapsed, bounded. */
const preview = (args: string) => redactArgs(args, 80).replace(/\s+/g, " ");

/** Collapsible tool-call history. Rows stay short; the ⤢ icon opens the full call. */
export const ToolHistory = memo(function ToolHistory({
  calls,
  label,
  defaultOpen = false,
}: {
  calls: readonly ToolCallView[];
  /** Header text; defaults to "N tool call(s)". */
  label?: string;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [detail, setDetail] = useState<ToolCallView | null>(null);
  if (calls.length === 0 && !label) return null;
  return (
    <div className="tool-history">
      <button
        className="tool-history-header"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        disabled={calls.length === 0}
      >
        <span className="tool-history-caret">{open ? "▾" : "▸"}</span>
        <span>{label ?? `${calls.length} tool call${calls.length === 1 ? "" : "s"}`}</span>
        {label && calls.length > 0 && <span style={{ color: "var(--text-dim)" }}>· {calls.length}</span>}
      </button>
      <div className={`tool-history-body ${open ? "open" : ""}`} aria-hidden={!open}>
        <div className="tool-history-body-inner">
          {open && (
            <ul className="tool-history-list">
              {calls.map((c) => (
                <li key={c.key} className="tool-row">
                  <span className={`tool-dot ${c.ok === null ? "pending" : c.ok ? "ok" : "fail"}`} />
                  <span className="tool-row-name">{c.name}</span>
                  <span className="tool-row-args">{preview(c.args)}</span>
                  {c.durationMs !== null && (
                    <span className="tool-row-dur">{(c.durationMs / 1000).toFixed(1)}s</span>
                  )}
                  <button
                    className="icon-btn"
                    aria-label={`Show full ${c.name} call`}
                    title="Show full call"
                    onClick={() => setDetail(c)}
                  >
                    ⤢
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {detail && (
        <Modal title={`Tool call · ${detail.name}`} onClose={() => setDetail(null)} wide>
          <div className="message-meta">
            Status: {detail.ok === null ? "pending / unknown" : detail.ok ? "ok" : "failed"}
            {detail.durationMs !== null && ` · ${(detail.durationMs / 1000).toFixed(1)}s`}
          </div>
          <div className="message-meta">Arguments</div>
          <pre className="tool-detail-pre">{redactArgs(detail.args, 20000)}</pre>
          <div className="message-meta">Result</div>
          <pre className="tool-detail-pre">
            {detail.result === null ? "(no result recorded)" : truncate(detail.result, 50000)}
          </pre>
        </Modal>
      )}
    </div>
  );
});
