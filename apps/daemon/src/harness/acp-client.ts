// Reusable ACP (Agent Client Protocol) JSON-RPC 2.0 client over stdio NDJSON.
// Handles bidirectional requests (including session/request_permission bridged
// to Coalesce's exact approval gate), session/update event streaming, abort
// cancellation, and deterministic child-tree cleanup.

import type { PermissionMode } from "@coalesce/shared";
import type { Db } from "../db";
import { buildChildEnv, killTree, type CliStreamEvent } from "../agent/detect";
import { autoApproveForRun, requestInteractiveApproval } from "../agent/approval";
import { getCapability } from "../capabilities/registry";
import { matchesServerScope } from "../mcp/scope";

export interface AcpMcpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpPermissionRequest {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    name?: string;
    kind?: string;
    rawInput?: unknown;
  };
  options?: AcpPermissionOption[];
}

export interface AcpPermissionOutcome {
  outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}

export type AcpPermissionHandler = (req: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;

export interface AcpSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  permissionHandler?: AcpPermissionHandler;
  defaultTimeoutMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const STDERR_CAP = 16_384;

// A decision belongs to this call only. Never ask the agent to remember it.
function onceOutcome(
  options: AcpPermissionOption[] | undefined,
  kind: "reject_once" | "allow_once" = "reject_once"
): AcpPermissionOutcome {
  if (Array.isArray(options)) {
    const id = options.find((o) => o?.kind === kind)?.optionId;
    if (typeof id === "string" && id.trim() && options.filter((o) => o?.optionId === id).length === 1) {
      return { outcome: { outcome: "selected", optionId: id } };
    }
  }
  return { outcome: { outcome: "cancelled" } };
}

function extractChunkText(update: Record<string, unknown>): string {
  const content = update.content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
      .join("");
  }
  if (content && typeof content === "object") {
    const text = (content as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  if (typeof update.text === "string") return update.text;
  return "";
}

function toArgsRecord(rawInput: unknown): Record<string, unknown> {
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>;
  }
  return rawInput === undefined ? {} : { value: rawInput };
}

export class AcpClient {
  private readonly proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly permissionHandler?: AcpPermissionHandler;
  private readonly defaultTimeoutMs: number;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly toolNames = new Map<string, string>();
  private nextId = 1;
  private closed = false;
  private stderrBuf = "";
  private activeOnEvent?: (ev: CliStreamEvent) => void;
  private activeReply = "";
  private readonly readLoopPromise: Promise<void>;
  private readonly stderrPromise: Promise<void>;

  constructor(opts: AcpSpawnOptions) {
    this.permissionHandler = opts.permissionHandler;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 60_000;

    // Spawn .exe / non-shim executables directly on Windows so spaced paths aren't mangled by cmd /c.
    const argv =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(opts.command)
        ? ["cmd", "/c", opts.command, ...opts.args]
        : [opts.command, ...opts.args];

    const env = buildChildEnv(opts.env);
    this.proc = Bun.spawn(argv, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      cwd: opts.cwd,
      env,
    });
    this.reader = this.proc.stdout.getReader();
    this.stderrPromise = this.drainStderr();
    this.readLoopPromise = this.readLoop();
  }

  get pid(): number {
    return this.proc.pid;
  }

  get stderr(): string {
    return this.stderrBuf;
  }

  private async drainStderr(): Promise<void> {
    const r = this.proc.stderr.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await r.read();
        if (done) break;
        const chunk = dec.decode(value, { stream: true });
        if (this.stderrBuf.length < STDERR_CAP) {
          this.stderrBuf += chunk.slice(0, STDERR_CAP - this.stderrBuf.length);
        }
      }
    } catch {
      // Process closed / cancelled.
    } finally {
      try {
        r.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  private async writeJson(payload: unknown): Promise<void> {
    if (this.closed) throw new Error("acp client closed");
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
    await this.proc.stdin.flush();
  }

  private async notify(method: string, params: unknown): Promise<void> {
    await this.writeJson({ jsonrpc: "2.0", method, params });
  }

  private request<T = Record<string, unknown>>(
    method: string,
    params: unknown,
    timeoutMs = this.defaultTimeoutMs
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("acp client closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.reject(new Error(`acp ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      this.writeJson({ jsonrpc: "2.0", id, method, params }).catch((err) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private async readLoop(): Promise<void> {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await this.reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(line);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
            msg = parsed as Record<string, unknown>;
          } catch {
            continue;
          }
          if (msg.jsonrpc !== "2.0") continue;
          await this.handleMessage(msg);
        }
      }
    } catch {
      // Closed or killed during read.
    } finally {
      this.rejectAllPending(new Error("acp server exited"));
      try {
        this.reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  private async handleMessage(msg: Record<string, unknown>): Promise<void> {
    const hasId = "id" in msg && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // Server -> Client request
    if (hasId && hasMethod) {
      const id = msg.id;
      const method = msg.method as string;
      const params = msg.params;
      if (method === "session/request_permission") {
        const req = (params && typeof params === "object" ? params : {}) as AcpPermissionRequest;
        let result: AcpPermissionOutcome;
        if (!this.permissionHandler) {
          result = onceOutcome(req.options);
        } else {
          try {
            result = await this.permissionHandler(req);
          } catch {
            result = onceOutcome(req.options);
          }
        }
        await this.writeJson({ jsonrpc: "2.0", id, result }).catch(() => {});
        return;
      }
      await this.writeJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      }).catch(() => {});
      return;
    }

    // Response to Client -> Server request
    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if ("error" in msg && msg.error) {
        const errObj = msg.error as { code?: number; message?: string };
        const err = new Error(errObj.message ?? "acp protocol error") as Error & { code?: number };
        if (typeof errObj.code === "number") err.code = errObj.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Notification
    if (!hasId && hasMethod && msg.method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }

  private handleSessionUpdate(params: unknown): void {
    if (!params || typeof params !== "object") return;
    const update = (params as { update?: Record<string, unknown> }).update;
    if (!update || typeof update !== "object") return;
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      const text = extractChunkText(update);
      if (text) {
        this.activeReply += text;
        this.activeOnEvent?.({ kind: "text", text });
      }
    } else if (kind === "agent_thought_chunk") {
      const text = extractChunkText(update);
      if (text) {
        this.activeOnEvent?.({ kind: "thought", text });
      }
    } else if (kind === "tool_call") {
      const callId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : `acp-${Date.now()}`;
      const name =
        typeof update.title === "string" && update.title
          ? update.title
          : typeof update.name === "string" && update.name
            ? update.name
            : "tool";
      this.toolNames.set(callId, name);
      const argsPreview =
        update.rawInput !== undefined ? JSON.stringify(update.rawInput).slice(0, 300) : "";
      this.activeOnEvent?.({ kind: "tool", name, argsPreview, callId });
    } else if (kind === "tool_call_update") {
      const status = update.status;
      if (status === "completed" || status === "failed") {
        const callId = typeof update.toolCallId === "string" ? update.toolCallId : "";
        const name =
          this.toolNames.get(callId) ??
          (typeof update.title === "string" && update.title ? update.title : "tool");
        if (callId) this.toolNames.delete(callId);
        this.activeOnEvent?.({ kind: "tool_result", name, ok: status === "completed", callId });
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  async initialize(clientInfo = { name: "coalesce", version: "1.0.0" }): Promise<Record<string, unknown>> {
    const result = await this.request<Record<string, unknown>>("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo,
    });
    if (!result || typeof result !== "object" || result.protocolVersion !== 1) {
      throw new Error("acp invalid initialize result");
    }
    return result;
  }

  async newSession(params: { cwd: string; mcpServers?: AcpMcpServerConfig[] }): Promise<{ sessionId: string }> {
    const result = await this.request<{ sessionId?: unknown }>("session/new", {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    });
    if (!result || typeof result.sessionId !== "string" || !result.sessionId) {
      throw new Error("acp session/new returned no sessionId");
    }
    return { sessionId: result.sessionId };
  }

  async loadSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers?: AcpMcpServerConfig[];
  }): Promise<void> {
    await this.request("session/load", {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.request("session/delete", { sessionId });
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    try {
      await this.request("session/set_model", { sessionId, modelId });
    } catch (e) {
      const code = (e as { code?: number })?.code;
      if (code === -32601) return; // Method not supported by this ACP agent.
      throw e;
    }
  }

  async prompt(
    sessionId: string,
    text: string,
    opts?: { onEvent?: (ev: CliStreamEvent) => void; signal?: AbortSignal; timeoutMs?: number }
  ): Promise<{ reply: string; stopReason?: string }> {
    this.activeOnEvent = opts?.onEvent;
    this.activeReply = "";
    this.toolNames.clear();

    const onAbort = () => {
      void this.notify("session/cancel", { sessionId }).catch(() => {});
    };
    if (opts?.signal) {
      if (opts.signal.aborted) {
        throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("aborted");
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const res = await this.request<{ stopReason?: string }>(
        "session/prompt",
        {
          sessionId,
          prompt: [{ type: "text", text }],
        },
        opts?.timeoutMs
      );
      return { reply: this.activeReply, stopReason: res?.stopReason };
    } finally {
      if (opts?.signal) opts.signal.removeEventListener("abort", onAbort);
      this.activeOnEvent = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new Error("acp client closed"));
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    killTree(this.proc.pid);
    await Promise.race([
      Promise.allSettled([this.reader.cancel(), this.readLoopPromise, this.stderrPromise]),
      this.proc.exited,
    ]);
    await this.proc.exited.catch(() => {});
  }
}

export interface CoalescePermissionBridgeCtx {
  db?: Db;
  serverUuid: string;
  serverId?: string;
  sessionId?: string;
  runId: string;
  planMode?: boolean;
  permissionMode?: PermissionMode;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Bridge ACP session/request_permission requests to Coalesce's capability
 * registry and exact-call approval gate. Unknown / host tools fail closed.
 */
export function createCoalescePermissionBridge(ctx: CoalescePermissionBridgeCtx): AcpPermissionHandler {
  return async (req: AcpPermissionRequest): Promise<AcpPermissionOutcome> => {
    if (ctx.signal?.aborted) return { outcome: { outcome: "cancelled" } };
    const allow = onceOutcome(req.options, "allow_once");
    if (allow.outcome.outcome === "cancelled") return onceOutcome(req.options);
    // A display title must never override an explicit tool name. ACP kind
    // describes an operation category, not a Coalesce capability.
    const { name, title } = req.toolCall ?? {};
    let toolName = name ?? title;
    const rawInput = req.toolCall?.rawInput;
    if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
      const rec = rawInput as Record<string, unknown>;
      if ("uuid" in rec && (typeof rec.uuid !== "string" || !matchesServerScope(ctx.serverUuid, rec.uuid))) {
        return onceOutcome(req.options);
      }
      const srv = rec.ServerName ?? rec.server;
      const inner = rec.ToolName ?? rec.tool;
      if (srv !== undefined && inner !== undefined) {
        if (srv !== "coalesce" || typeof inner !== "string") return onceOutcome(req.options);
        if (name !== undefined && (typeof name !== "string" || getCapability(name)?.id !== getCapability(inner)?.id)) {
          return onceOutcome(req.options);
        }
        toolName = inner;
      }
    }
    if (!ctx.serverUuid.trim() || typeof toolName !== "string") return onceOutcome(req.options);
    const cap = getCapability(toolName);
    if (!cap || (ctx.planMode && (cap.requiresApproval || cap.risk !== "read"))) {
      return onceOutcome(req.options);
    }
    if (!cap.requiresApproval) return allow;
    if (!ctx.runId?.trim() || !ctx.db) return onceOutcome(req.options);
    if (ctx.permissionMode === "autonomous") {
      const approved = autoApproveForRun(ctx.db, {
        serverUuid: ctx.serverUuid,
        serverId: ctx.serverId,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        toolCallId: req.toolCall?.toolCallId,
        tool: toolName,
        args: toArgsRecord(req.toolCall?.rawInput),
      });
      if (approved) return allow;
      // High-risk capabilities fall through to 1-click interactive approval.
    }
    const approved = await requestInteractiveApproval(
      ctx.serverUuid,
      ctx.runId,
      toolName,
      toArgsRecord(req.toolCall?.rawInput),
      ctx.timeoutMs,
      {
        db: ctx.db,
        sessionId: ctx.sessionId,
        serverId: ctx.serverId,
        toolCallId: req.toolCall?.toolCallId,
        signal: ctx.signal,
      }
    );
    if (ctx.signal?.aborted) return { outcome: { outcome: "cancelled" } };
    return approved ? allow : onceOutcome(req.options);
  };
}
