// Claude Code harness adapter (verified against claude 2.1.345).
// Prefers external `claude-agent-acp` / `claude-code-acp` ACP bridge when available,
// automatically falling back to `-p --output-format stream-json --verbose` over stdin.

import type { HarnessCapabilities, HarnessInfo } from "@coalesce/shared";
import { detectAgents, killTree, resolveCmd, scrubCoalesceEnv, type CliStreamEvent } from "../agent/detect";
import { findMcpExe } from "../agent/boundary";
import { logger } from "../log";
import { isAcpDisabled, resolveClaudeAcpCmd, runAcpTurn } from "./acp-adapters";
import type { AcpPermissionHandler } from "./acp-client";
import type { HarnessAdapter, HarnessTurnRequest, HarnessTurnResult } from "./types";

export interface ParsedClaudeLine {
  events: CliStreamEvent[];
  sessionId?: string;
  resultText?: string;
}

/** Parse a single NDJSON line emitted by `claude -p --output-format stream-json --verbose`. */
export function parseClaudeStreamLine(line: string): ParsedClaudeLine {
  const trimmed = line.trim();
  if (!trimmed) return { events: [] };
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { events: [] };
    parsed = raw as Record<string, unknown>;
  } catch {
    return { events: [] };
  }

  const events: CliStreamEvent[] = [];
  const sessionId = typeof parsed.session_id === "string" && parsed.session_id ? parsed.session_id : undefined;
  let resultText: string | undefined;

  const message = parsed.message as { content?: unknown } | undefined;
  const blocks = Array.isArray(message?.content) ? (message!.content as Record<string, unknown>[]) : [];

  if (parsed.type === "assistant") {
    for (const block of blocks) {
      if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
        events.push({ kind: "thought", text: block.thinking });
      } else if (block.type === "text" && typeof block.text === "string" && block.text) {
        events.push({ kind: "text", text: block.text });
      } else if (block.type === "tool_use") {
        const name = typeof block.name === "string" && block.name ? block.name : "tool";
        const callId = typeof block.id === "string" && block.id ? block.id : `claude-${Date.now()}`;
        const argsPreview = block.input !== undefined ? JSON.stringify(block.input).slice(0, 300) : "";
        events.push({ kind: "tool", name, argsPreview, callId });
      }
    }
  } else if (parsed.type === "user") {
    for (const block of blocks) {
      if (block.type === "tool_result") {
        const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const ok = block.is_error !== true;
        events.push({ kind: "tool_result", name: "tool", ok, callId });
      }
    }
  } else if (parsed.type === "result" && typeof parsed.result === "string") {
    resultText = parsed.result;
  }

  return { events, sessionId, resultText };
}

export function buildClaudeArgs(req: HarnessTurnRequest): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (req.model) args.push("--model", req.model);
  if (req.sessionRef) args.push("--resume", req.sessionRef);
  if (req.extraArgs?.length) args.push(...req.extraArgs);
  return args;
}

const CLAUDE_CAPABILITIES: HarnessCapabilities = {
  acp: false,
  streaming: true,
  sessionResume: true,
  sessionDelete: false,
  modelListing: false,
  permissionBridge: true,
  mcpIsolation: true,
};

export function createClaudeHarnessAdapter(opts?: {
  resolveExecutable?: () => string | null;
  resolveAcpExecutable?: () => string | null;
  acpArgs?: string[];
  findMcp?: () => string | null;
  permissionHandler?: AcpPermissionHandler;
}): HarnessAdapter {
  const resolveExe = opts?.resolveExecutable ?? (() => resolveCmd("claude"));
  const resolveAcpExe = opts?.resolveAcpExecutable ?? resolveClaudeAcpCmd;
  const acpArgs = opts?.acpArgs ?? [];
  const findMcp = opts?.findMcp ?? findMcpExe;
  const hasAcp = () => !isAcpDisabled() && Boolean(resolveAcpExe());

  return {
    id: "claude",
    name: "Claude Code",
    get transport() {
      return hasAcp() ? "acp" : "cli-stream";
    },
    verified: true,
    get capabilities() {
      return { ...CLAUDE_CAPABILITIES, acp: hasAcp() };
    },
    async probe(): Promise<HarnessInfo> {
      const detected = (await detectAgents()).find((a) => a.id === "claude");
      const acpExe = isAcpDisabled() ? null : resolveAcpExe();
      const installed = detected?.installed === true || Boolean(acpExe);
      return {
        id: "claude",
        name: "Claude Code",
        transport: acpExe ? "acp" : "cli-stream",
        installed,
        verified: true,
        readiness: installed ? "ready" : "missing",
        version: detected?.version ?? null,
        path: acpExe ?? detected?.path ?? null,
        capabilities: { ...CLAUDE_CAPABILITIES, acp: Boolean(acpExe) },
      };
    },
    async runTurn(req: HarnessTurnRequest): Promise<HarnessTurnResult> {
      if (!isAcpDisabled()) {
        const acpExe = resolveAcpExe();
        if (acpExe) {
          const outcome = await runAcpTurn({
            command: acpExe,
            args: acpArgs,
            req,
            env: { ...(req.env ?? {}) },
            findMcp,
            permissionHandler: opts?.permissionHandler,
          });
          if (outcome.ok) return outcome.result;
          if (!outcome.handshakeComplete && !req.signal?.aborted) {
            logger.warn("claude acp unavailable; falling back to claude cli-stream", {
              reason: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
            });
          } else {
            throw outcome.error;
          }
        }
      }

      const exe = resolveExe();
      if (!exe) throw new Error("claude executable not found");

      const args = buildClaudeArgs(req);
      const argv =
        process.platform === "win32" && /\.(cmd|bat)$/i.test(exe)
          ? ["cmd", "/c", exe, ...args]
          : [exe, ...args];
      const env = scrubCoalesceEnv({ ...process.env, ...req.env });
      const proc = Bun.spawn(argv, {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        cwd: req.cwd,
        env,
      });

      const timeoutMs = req.timeoutMs ?? 120_000;
      let aborted = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(proc.pid);
      }, timeoutMs);
      const onAbort = () => {
        aborted = true;
        killTree(proc.pid);
      };
      if (req.signal) {
        if (req.signal.aborted) onAbort();
        else req.signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        proc.stdin.write(req.prompt);
        await proc.stdin.flush();
        proc.stdin.end();

        let sessionId: string | null = req.sessionRef ?? null;
        let accumulatedText = "";
        let resultText: string | undefined;
        const toolNames = new Map<string, string>();

        const readStdout = (async () => {
          const reader = proc.stdout.getReader();
          const dec = new TextDecoder();
          let buf = "";
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let nl: number;
              while ((nl = buf.indexOf("\n")) !== -1) {
                const parsed = parseClaudeStreamLine(buf.slice(0, nl));
                buf = buf.slice(nl + 1);
                if (parsed.sessionId) sessionId = parsed.sessionId;
                if (parsed.resultText !== undefined) resultText = parsed.resultText;
                for (const ev of parsed.events) {
                  if (ev.kind === "tool") toolNames.set(ev.callId, ev.name);
                  if (ev.kind === "tool_result") {
                    const resolved = toolNames.get(ev.callId);
                    if (resolved) ev.name = resolved;
                  }
                  if (ev.kind === "text") accumulatedText += ev.text;
                  req.onEvent?.(ev);
                }
              }
            }
            if (buf.trim()) {
              const parsed = parseClaudeStreamLine(buf);
              if (parsed.sessionId) sessionId = parsed.sessionId;
              if (parsed.resultText !== undefined) resultText = parsed.resultText;
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }
        })();

        const [stderrText, , code] = await Promise.all([
          new Response(proc.stderr).text(),
          readStdout,
          proc.exited,
        ]);

        if (aborted) {
          throw req.signal?.reason instanceof Error ? req.signal.reason : new Error("stopped by operator");
        }
        if (timedOut) throw new Error(`claude timed out after ${timeoutMs}ms`);
        if (code !== 0) {
          throw new Error(stderrText.trim().slice(0, 300) || `claude exited ${code}`);
        }
        return { reply: (resultText ?? accumulatedText).trim(), sessionRef: sessionId };
      } finally {
        clearTimeout(timer);
        if (req.signal) req.signal.removeEventListener("abort", onAbort);
        killTree(proc.pid);
        await proc.exited.catch(() => {});
      }
    },
  };
}
