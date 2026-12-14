import { useEffect, useRef } from "react";
import type { StartupStage } from "../lib/startup";
import { CoalesceMark } from "./Icons";

const LABEL: Record<StartupStage, string> = {
  daemon: "Starting daemon",
  workspace: "Loading workspace",
  ready: "Ready",
};

/** Exit fallback in case transitionend never fires (reduced motion, hidden window). */
const EXIT_FALLBACK_MS = 400;

/**
 * Status-driven splash: reflects real startup stage, shows failure + retry,
 * and fades out (opacity only) when `exiting`, then calls `onExited`.
 */
export function BootSplash({
  stage,
  error,
  exiting,
  onRetry,
  onExited,
}: {
  stage: StartupStage;
  error: string | null;
  exiting: boolean;
  onRetry: () => void;
  onExited: () => void;
}) {
  const done = useRef(false);
  const finish = () => {
    if (done.current) return;
    done.current = true;
    onExited();
  };
  useEffect(() => {
    if (!exiting) return;
    const t = setTimeout(finish, EXIT_FALLBACK_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exiting]);

  return (
    <div
      className={`boot-splash${exiting ? " boot-exit" : ""}`}
      role="status"
      aria-live="polite"
      onTransitionEnd={(e) => {
        if (exiting && e.target === e.currentTarget) finish();
      }}
    >
      <div className={`boot-mark${error ? " boot-mark-idle" : ""}`}>
        <CoalesceMark size={36} />
      </div>
      <div className="boot-logo">Coalesce</div>
      <div className="boot-sub">server operations, unified</div>
      <div className="boot-status">
        {error ? (
          <>
            <span className="boot-error">{error}</span>
            <button className="boot-retry" onClick={onRetry}>
              Retry
            </button>
          </>
        ) : (
          <span key={stage} className="boot-stage">
            {LABEL[stage]}
          </span>
        )}
      </div>
      <div className={`boot-bar${error ? " boot-bar-idle" : ""}`}>
        <div className="boot-bar-fill" />
      </div>
    </div>
  );
}
