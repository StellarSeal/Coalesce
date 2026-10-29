import { afterEach, describe, expect, test } from "bun:test";
import {
  beginSessionTurn,
  combineSignals,
  endSessionTurn,
  isAbortError,
  resetSessionTurns,
  stopSessionTurn,
  wasStopped,
} from "../src/session/abort";

afterEach(() => resetSessionTurns());

describe("stopSessionTurn", () => {
  test("aborts the running turn's signal and records that it was a stop", () => {
    const signal = beginSessionTurn("s1");
    expect(signal.aborted).toBe(false);
    expect(wasStopped("s1")).toBe(false);

    expect(stopSessionTurn("s1")).toBe(true);
    expect(signal.aborted).toBe(true);
    // The distinction matters: an abort the operator asked for must not be
    // reported to them as a failure.
    expect(wasStopped("s1")).toBe(true);
  });

  test("a session with no running turn is a harmless no-op", () => {
    // Pressing Stop as the turn completes must not raise.
    expect(stopSessionTurn("never-started")).toBe(false);
  });

  test("a finished turn cannot be stopped and stops reporting as stopped", () => {
    const signal = beginSessionTurn("s1");
    endSessionTurn("s1");
    expect(stopSessionTurn("s1")).toBe(false);
    expect(wasStopped("s1")).toBe(false);
    expect(signal.aborted).toBe(false);
  });

  test("a new turn replaces the previous controller", () => {
    const first = beginSessionTurn("s1");
    const second = beginSessionTurn("s1");
    expect(second).not.toBe(first);
    stopSessionTurn("s1");
    expect(second.aborted).toBe(true);
  });

  test("turns are isolated per session", () => {
    const a = beginSessionTurn("a");
    const b = beginSessionTurn("b");
    stopSessionTurn("a");
    expect(a.aborted).toBe(true);
    expect(b.aborted).toBe(false);
    expect(wasStopped("b")).toBe(false);
  });
});

describe("combineSignals", () => {
  test("no signals yields no signal", () => {
    expect(combineSignals(undefined, undefined)).toBeUndefined();
  });

  test("a single signal is passed through unchanged", () => {
    const only = new AbortController().signal;
    expect(combineSignals(undefined, only)).toBe(only);
  });

  test("either input aborts the result — requester gone stops billing", () => {
    const request = new AbortController();
    const stop = beginSessionTurn("s1");
    const merged = combineSignals(request.signal, stop)!;

    request.abort();
    expect(merged.aborted).toBe(true);
  });

  test("either input aborts the result — operator Stop ends a live request", () => {
    const request = new AbortController();
    beginSessionTurn("s1");
    const merged = combineSignals(request.signal, beginSessionTurn("s2"))!;

    stopSessionTurn("s2");
    expect(merged.aborted).toBe(true);
  });

  test("an already-aborted input yields an already-aborted result", () => {
    const pre = new AbortController();
    pre.abort();
    const late = new AbortController();
    expect(combineSignals(pre.signal, late.signal)!.aborted).toBe(true);
  });
});

describe("isAbortError", () => {
  test("recognises provider AbortError and our own stop reason", () => {
    const dom = new Error("The operation was aborted.");
    dom.name = "AbortError";
    expect(isAbortError(dom)).toBe(true);
    expect(isAbortError(new Error("stopped by operator"))).toBe(true);
  });

  test("does not mistake a real failure for a stop", () => {
    // Treating a genuine error as a clean stop would hide it from the operator.
    expect(isAbortError(new Error("provider returned 400"))).toBe(false);
    expect(isAbortError("nope")).toBe(false);
    expect(isAbortError(null)).toBe(false);
  });
});
