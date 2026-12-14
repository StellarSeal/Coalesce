// Structured JSON-lines logging to stdout. Zero deps.
import { redact } from "./security/redact";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

export type LogListener = (line: string) => void;
const listeners = new Set<LogListener>();

/** Subscribe to every emitted log line (IPC log tail). Returns unsubscribe. */
export function onLog(cb: LogListener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

let threshold: LogLevel = "info";
export function setLogLevel(level: LogLevel): void {
  threshold = level;
}

export function log(level: LogLevel, msg: string, data?: Record<string, unknown>): void {
  if (LEVELS[level] < LEVELS[threshold]) return;
  const safeLine = redact(
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg,
      ...(data ?? {}),
    })
  );
  for (const cb of listeners) cb(safeLine);
  if (level === "error") console.error(safeLine);
  else console.log(safeLine);
}

export const logger = {
  debug: (msg: string, data?: Record<string, unknown>) => log("debug", msg, data),
  info: (msg: string, data?: Record<string, unknown>) => log("info", msg, data),
  warn: (msg: string, data?: Record<string, unknown>) => log("warn", msg, data),
  error: (msg: string, data?: Record<string, unknown>) => log("error", msg, data),
};
