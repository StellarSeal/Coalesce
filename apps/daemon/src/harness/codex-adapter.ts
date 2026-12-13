// Codex CLI harness adapter (verified against codex-cli 0.177.3).
// Prefers external `codex-acp` ACP bridge when available, automatically falling
// back to `codex exec --json` with JSONL parsing and strict env scrubbing.

import type { HarnessCapabilities, HarnessInfo } from "@coalesce/shared";
import { detectAgents, killTree, resolveCmd, scrubCoalesceEnv, type CliStreamEvent } from "../agent/detect";
import { findMcpExe } from "../agent/boundary";
import { logger } from "../log";
import { isAcpDisabled, resolveCodexAcpCmd, runAcpTurn } from "./acp-adapters";
import type { AcpPermissionHandler } from "./acp-client";
import type { HarnessAdapter, HarnessTurnRequest, HarnessTurnResult } from "./types";

export interface ParsedCodexLine {
  events: CliStreamEvent[];
  threadId?: string;
  finalText?: string;
}

/** Parse a single JSONL line emitted by `codex exec --json`. */
export function parseCodexJsonLine(line: string): ParsedCodexLine {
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
  let threadId: string | undefined;
  let finalText: string | undefined;

  if (parsed.type === "thread.started" && typeof parsed.thread_id === "string" && parsed.thread_id) {
    threadId = parsed.thread_id;
    return { events, threadId };
  }

  const item = parsed.item as Record<string, unknown> | undefined;
  if (!item || typeof item !== "object") return { events };

  if (parsed.type === "item.started" && item.type === "mcp_tool_call") {
    const name = typeof item.tool === "string" && item.tool ? item.tool : "tool";
    const callId = typeof item.id === "string" && item.id ? item.id : `codex-${Date.now()}`;
    const argsPreview = item.arguments !== undefined ? JSON.stringify(item.arguments).slice(0, 300) : "";
    events.push({ kind: "tool", name, argsPreview, callId });
  } else if (parsed.type === "item.completed") {
    if (item.type === "reasoning" && typeof item.text === "string" && item.text) {
      events.push({ kind: "thought", text: item.text });
    } else if (item.type === "agent_message" && typeof item.text === "string" && item.text) {
      events.push({ kind: "text", text: item.text });
      finalText = item.text;
    } else if (item.type === "mcp_tool_call") {
      const name = typeof item.tool === "string" && item.tool ? item.tool : "tool";
      const callId = typeof item.id === "string" ? item.id : "";
      const ok = item.status !== "failed" && !item.error;
      events.push({ kind: "tool_result", name, ok, callId });
    }
  }

  return { events, threadId, finalText };
}

export function buildCodexArgs(req: HarnessTurnRequest): string[] {
  const args = req.sessionRef
    ? ["exec", "resume", req.sessionRef, "--json", "--skip-git-repo-check"]
    : ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check"];
  if (req.model) args.push("-m", req.model);
  if (req.extraArgs?.length) {
    for (let i = 0; i < req.extraArgs.length; i++) {
      const flag = req.extraArgs[i];
      if (flag === "--skip-git-repo-check") continue;
      if (flag === "--sandbox") {
        // Already emitted for new sessions and invalid on `codex exec resume`.
        i += 1;
        continue;
      }
      args.push(flag);
    }
  }
  args.push("-");
  return args;
}

const CODEX_CAPABILITIES: HarnessCapabilities = {
  acp: false,
  streaming: true,
  sessionResume: true,
  sessionDelete: false,
  modelListing: false,
  permissionBridge: true,
  mcpIsolation: true,
};

export function createCodexHarnessAdapter(opts?: {
  resolveExecutable?: () => string | null;
  resolveAcpExecutable?: () => string | null;
  acpArgs?: string[];
  findMcp?: () => string | null;
  permissionHandler?: AcpPermissionHandler;
}): HarnessAdapter {
  const resolveExe = opts?.resolveExecutable ?? (() => resolveCmd("codex"));
  const resolveAcpExe = opts?.resolveAcpExecutable ?? resolveCodexAcpCmd;
  const acpArgs = opts?.acpArgs ?? [];
  const findMcp = opts?.findMcp ?? findMcpExe;
  const hasAcp = () => !isAcpDisabled() && Boolean(resolveAcpExe());

  return {
    id: "codex",
    name: "Codex",
    get transport() {
      return hasAcp() ? "acp" : "cli-stream";
    },
    verified: true,
    get capabilities() {
      return { ...CODEX_CAPABILITIES, acp: hasAcp() };
    },
    async probe(): Promise<HarnessInfo> {
      const detected = (await detectAgents()).find((a) => a.id === "codex");
      const acpExe = isAcpDisabled() ? null : resolveAcpExe();
      const installed = detected?.installed === true || Boolean(acpExe);
      return {
        id: "codex",
        name: "Codex",
        transport: acpExe ? "acp" : "cli-stream",
        installed,
        verified: true,
        readiness: installed ? "ready" : "missing",
        version: detected?.version ?? null,
        path: acpExe ?? detected?.path ?? null,
        capabilities: { ...CODEX_CAPABILITIES, acp: Boolean(acpExe) },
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
            logger.warn("codex acp unavailable; falling back to codex cli-stream", {
              reason: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
            });
          } else {
            throw outcome.error;
          }
        }
      }

      const exe = resolveExe();
      if (!exe) throw new Error("codex executable not found");

      const args = buildCodexArgs(req);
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

        let threadId: string | null = req.sessionRef ?? null;
        let finalText = "";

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
                const parsed = parseCodexJsonLine(buf.slice(0, nl));
                buf = buf.slice(nl + 1);
                if (parsed.threadId) threadId = parsed.threadId;
                if (parsed.finalText !== undefined) finalText = parsed.finalText;
                for (const ev of parsed.events) req.onEvent?.(ev);
              }
            }
            if (buf.trim()) {
              const parsed = parseCodexJsonLine(buf);
              if (parsed.threadId) threadId = parsed.threadId;
              if (parsed.finalText !== undefined) finalText = parsed.finalText;
              for (const ev of parsed.events) req.onEvent?.(ev);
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
        if (timedOut) throw new Error(`codex timed out after ${timeoutMs}ms`);
        if (code !== 0) {
          throw new Error(stderrText.trim().slice(0, 300) || `codex exited ${code}`);
        }
        return { reply: finalText.trim(), sessionRef: threadId };
      } finally {
        clearTimeout(timer);
        if (req.signal) req.signal.removeEventListener("abort", onAbort);
        killTree(proc.pid);
        await proc.exited.catch(() => {});
      }
    },
  };
}
