// Operator-initiated stop: the daemon owns the AbortController for each
// running session turn. The HTTP request's own signal only covers "requester
// gone" — an explicit Stop must survive the request still being open, so the
// two are combined here.
//
// Persistence contract (why Stop is a resumable checkpoint):
//   - the user message is persisted before the turn starts
//   - each assistant tool-call envelope is persisted before its tools run
//   - each tool result is persisted immediately after it completes
// So whatever ran is already on disk. Stop only unwinds the loop; the next
// turn replays the durable transcript and continues from the last result.

import type { Db } from "../db";

interface Entry {
  controller: AbortController;
  /** True when the operator pressed Stop (rather than the requester leaving). */
  stopRequested: boolean;
}

const active = new Map<string, Entry>();

/**
 * Install the abort controller for a session turn and return the signal the
 * tool loop should watch. Any controller left from a previous turn is replaced:
 * a turn only runs while holding the session lock, so a stale entry is dead.
 */
export function beginSessionTurn(sessionId: string): AbortSignal {
  const controller = new AbortController();
  active.set(sessionId, { controller, stopRequested: false });
  return controller.signal;
}

/** Drop the turn's controller. Safe to call for a session that has no entry. */
export function endSessionTurn(sessionId: string): void {
  active.delete(sessionId);
}

/**
 * Combine the caller's request signal with the operator stop signal.
 * Either one aborts the resulting signal, so a dropped request still stops
 * billing and a Stop press still stops a live request.
 */
export function combineSignals(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const live = signals.filter((s): s is AbortSignal => s !== undefined);
  if (live.length === 0) return undefined;
  if (live.length === 1) return live[0];
  if (live.some((s) => s.aborted)) {
    const already = new AbortController();
    already.abort();
    return already.signal;
  }
  const merged = new AbortController();
  for (const s of live) {
    s.addEventListener("abort", () => merged.abort(), { once: true });
  }
  return merged.signal;
}

/**
 * Ask the running turn for a session to stop. Returns false when nothing is
 * running (an already-finished turn — the operator gets a harmless no-op).
 */
export function stopSessionTurn(sessionId: string): boolean {
  const entry = active.get(sessionId);
  if (!entry) return false;
  entry.stopRequested = true;
  entry.controller.abort(new Error("stopped by operator"));
  return true;
}

/** Did the operator press Stop for the turn currently unwinding? */
export function wasStopped(sessionId: string): boolean {
  return active.get(sessionId)?.stopRequested ?? false;
}

/**
 * True when a thrown value is an abort rather than a genuine failure. Providers
 * surface DOMException AbortError; we also abort with our own Error reason.
 */
export function isAbortError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === "AbortError") return true;
  return e.message === "stopped by operator" || e.message === "aborted";
}

/**
 * Flush the write-ahead log so everything persisted before a stop is durable
 * on disk, not only in the WAL. PASSIVE never blocks on readers, so this is
 * safe to call mid-turn while the UI may still be listing messages.
 */
export function checkpoint(db: Db): void {
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE);");
  } catch {
    // Checkpointing is best-effort: a busy WAL still replays on recovery.
  }
}

/** Testing helper: forget every turn (no abort fired on any of them). */
export function resetSessionTurns(): void {
  active.clear();
}
