// Unified CLI agent session turn runner.
// Mirrors native runSessionTurn lifecycle: durable chat_runs row, distinct runId,
// persisted (redacted) tool-call/result envelopes linked to runId, accurate terminal state,
// explicit sessionId/serverId/runId on events, approval cleanup, and run-scoped distillation.

import type { PermissionMode } from "@coalesce/shared";
import type { Db } from "../db";
import { logger } from "../log";
import { emitAgentEvent } from "../agent/events";
import { denyPendingForRun } from "../agent/approval";
import { buildCliContextPrefix } from "../agent/policy";
import { turnBoundary } from "../agent/boundary";
import { issueTurnToken, revokeTurnToken } from "../agent/mcp-approval";
import { sessionArgs, resolveRef, deleteBackendSession, backendSessionExists } from "../agent/cli-session";
import { warmupCli, warmupState } from "../agent/warmup";
import { runCliAgent, type CliStreamEvent } from "../agent/detect";
import { createCoalescePermissionBridge } from "../harness/acp-client";
import type { HarnessAdapter } from "../harness/types";
import { redact, redactToolArguments } from "../security/redact";
import {
  addMessage,
  createRun,
  finishRun,
  getAgentLink,
  getServer,
  getSession,
  reconcileInterruptedToolCalls,
  setAgentLink,
  touchSession,
} from "../db/queries";
import { ensureChatDirectory, ensureWorkspace, readSetup } from "../workspace";
import { beginSessionTurn, combineSignals, endSessionTurn, isAbortError, wasStopped, checkpoint } from "./abort";
import { distillSession } from "./distill";
import { isServerDeleting, maybeAutoTitle, updateContextTokens, withSessionLock } from "./index";

export interface CliBackend {
  resolveRef: typeof resolveRef;
  deleteBackendSession: typeof deleteBackendSession;
  backendSessionExists: typeof backendSessionExists;
  runCliAgent: typeof runCliAgent;
  getHarness?: (id: string) => HarnessAdapter | null;
}

export interface CliSessionTurnDeps {
  db: Db;
  cliBackend: CliBackend;
  ipcPort: number;
}

export interface CliSessionTurnInput {
  sessionId: string;
  serverUuid: string;
  cli: string;
  model: string | null;
  content: string;
  planMode: boolean;
  permissionMode?: PermissionMode;
  /** Optional requester abort signal (client disconnected). */
  signal?: AbortSignal;
}

export type CliSessionTurnResult =
  | { ok: true; reply: string; runId: string; compacted: false }
  | { ok: false; status: number; error: string };

/**
 * Execute one CLI agent turn with full lifecycle parity with runSessionTurn.
 * Throws SessionBusyError if the session already has an active turn.
 */
export async function runCliSessionTurn(
  deps: CliSessionTurnDeps,
  input: CliSessionTurnInput
): Promise<CliSessionTurnResult> {
  const { db, cliBackend, ipcPort } = deps;
  const { sessionId, serverUuid, cli, model, content, planMode, signal } = input;
  const permissionMode: PermissionMode = input.permissionMode ?? "ask";

  return withSessionLock(sessionId, async () => {
    const liveSession = getSession(db, sessionId);
    const liveServer = getServer(db, serverUuid);
    if (!liveSession || !liveServer) {
      return { ok: false, status: 404, error: "session or server no longer exists" };
    }
    if (isServerDeleting(serverUuid)) {
      return { ok: false, status: 409, error: "server deletion in progress" };
    }

    // Warm-up gate: a CLI whose last probe failed gets one inline re-probe;
    // a fresh failure rejects fast (503) instead of running a doomed turn.
    const st = warmupState(`cli:${cli}`);
    if (st && !st.ok) {
      const fresh = await warmupCli(db, cli, model || undefined);
      if (!fresh.ok) {
        return { ok: false, status: 503, error: `agent backend not responding (${cli}): ${fresh.detail}` };
      }
    }

    const ws = ensureWorkspace(db, serverUuid);
    const cwd = ensureChatDirectory(ws, sessionId);
    let link = getAgentLink(db, sessionId);
    if (!link) {
      setAgentLink(db, sessionId, cli, null, model);
      link = getAgentLink(db, sessionId)!;
    }
    let ref = link.ref;
    if (ref) {
      if (!(await cliBackend.backendSessionExists(cli, ref, cwd))) {
        logger.warn("linked backend session missing; restarting backend conversation", { id: sessionId, cli });
        setAgentLink(db, sessionId, cli, null, model);
        ref = null;
      }
    } else {
      ref = await cliBackend.resolveRef(cli, sessionId, cwd);
      if (ref) setAgentLink(db, sessionId, cli, ref, model ?? "");
    }

    reconcileInterruptedToolCalls(db, sessionId);

    const serverId = liveServer.serverId || liveServer.uuid;
    const runId = createRun(db, sessionId, serverUuid, {
      mode: "cli",
      cli,
      model: model || null,
      planMode,
      serverId,
    });

    // Default to failed so any unexpected throw before completion terminalizes accurately.
    let runState: "succeeded" | "failed" | "interrupted" = "failed";
    let reply = "";
    let doneSummary = "";
    let taskStarted = false;
    let turnToken = "";
    let turnStarted = false;
    let boundaryCleanup: (() => void) | undefined;

    try {
      const ipcUrl = `http://127.0.0.1:${ipcPort}`;
      turnToken = issueTurnToken({ serverUuid, serverId, sessionId, runId, planMode, permissionMode });
      const boundary = turnBoundary(cli, {
        panelUrl: liveServer.panelUrl,
        credentialsRef: liveServer.credentialsRef,
        serverUuid,
        runId,
        planMode,
        ipcUrl,
        turnToken,
      });
      boundaryCleanup = boundary.cleanup;
      if (boundary.refused || !boundary.gated) {
        revokeTurnToken(turnToken);
        turnToken = "";
      }
      if (boundary.refused) {
        logger.warn("cli turn refused: gate unavailable", { id: sessionId, cli, reason: boundary.refused });
        doneSummary = boundary.refused.slice(0, 500);
        return { ok: false, status: 503, error: boundary.refused };
      }

      const disclosure = boundary.disclosure;
      const prompt = ref
        ? `${disclosure ? disclosure + "\n\n" : ""}${content}`
        : `${buildCliContextPrefix(serverUuid, readSetup(ws))}${disclosure ? "\n\n" + disclosure : ""}\n\n[Task]\n${content}`;

      addMessage(db, sessionId, "user", content, true, runId);
      emitAgentEvent({
        type: "agent:task_start",
        taskId: sessionId,
        sessionId,
        serverUuid,
        serverId,
        prompt: content,
        runId,
      });
      taskStarted = true;

      let callSeq = 0;
      let pendingThought = "";
      const pendingCallIds = new Map<string, string[]>();

      const stopSignal = beginSessionTurn(sessionId);
      turnStarted = true;
      const combinedSignal = combineSignals(signal, stopSignal);
      const turnEnv = turnToken
        ? { ...boundary.env, COALESCE_IPC_URL: ipcUrl, COALESCE_TURN_TOKEN: turnToken }
        : boundary.env;

      const onEvent = (ev: CliStreamEvent) => {
        if (ev.kind === "tool") {
          const callId = ev.callId || `cli-call-${++callSeq}`;
          if (!ev.callId) {
            const queue = pendingCallIds.get(ev.name) ?? [];
            queue.push(callId);
            pendingCallIds.set(ev.name, queue);
          }
          addMessage(
            db,
            sessionId,
            "assistant",
            JSON.stringify({
              text: pendingThought ? redact(pendingThought) : null,
              tool_calls: [{ id: callId, type: "function", function: { name: ev.name, arguments: redactToolArguments(ev.argsPreview) } }],
            }),
            true,
            runId
          );
          pendingThought = "";
          emitAgentEvent({
            type: "agent:tool",
            taskId: sessionId,
            tool: ev.name,
            argsPreview: ev.argsPreview,
            toolCallId: callId,
          });
        } else if (ev.kind === "tool_result") {
          const callId = ev.callId || pendingCallIds.get(ev.name)?.shift() || `cli-call-${callSeq}`;
          addMessage(
            db,
            sessionId,
            "tool",
            JSON.stringify({
              tool_call_id: callId,
              content: ev.ok ? `${ev.name} succeeded` : `${ev.name} failed`,
              ok: ev.ok,
            }),
            true,
            runId
          );
          emitAgentEvent({
            type: "agent:tool_result",
            taskId: sessionId,
            tool: ev.name,
            ok: ev.ok,
            toolCallId: callId,
          });
        } else if (ev.kind === "thought") {
          pendingThought = pendingThought ? `${pendingThought}\n${ev.text}` : ev.text;
          emitAgentEvent({ type: "agent:thought", taskId: sessionId, text: ev.text });
        } else {
          emitAgentEvent({ type: "agent:text_delta", taskId: sessionId, text: ev.text });
        }
      };

      const extraArgs = [...boundary.argv, ...sessionArgs(cli, sessionId, ref)];
      const adapter = cliBackend.getHarness?.(cli);

      try {
        if (adapter?.runTurn) {
          const permissionHandler = createCoalescePermissionBridge({
            db,
            serverUuid,
            serverId,
            sessionId,
            runId,
            planMode,
            permissionMode,
            signal: combinedSignal,
          });
          const turnRes = await adapter.runTurn({
            prompt,
            model: model || undefined,
            cwd,
            env: turnEnv,
            extraArgs,
            sessionRef: ref,
            sessionId,
            signal: combinedSignal,
            onEvent,
            permissionHandler,
          });
          reply = turnRes.reply;
          if (turnRes.sessionRef && turnRes.sessionRef !== ref) {
            setAgentLink(db, sessionId, cli, turnRes.sessionRef, model);
            ref = turnRes.sessionRef;
          }
        } else {
          reply = await cliBackend.runCliAgent(
            cli,
            prompt,
            model || undefined,
            undefined,
            onEvent,
            extraArgs,
            cwd,
            turnEnv,
            combinedSignal
          );
        }
        if (wasStopped(sessionId) || signal?.aborted) {
          runState = "interrupted";
          if (!reply) reply = "(stopped by operator)";
        } else {
          runState = "succeeded";
        }
      } catch (e) {
        if (wasStopped(sessionId) || (isAbortError(e) && signal?.aborted)) {
          runState = "interrupted";
          reply = "(stopped by operator)";
        } else {
          runState = "failed";
          const msg = redact(e instanceof Error ? e.message : String(e));
          logger.error("cli agent turn failed", { id: sessionId, cli, error: msg });
          reply = `Error: agent CLI (${cli}) failed - ${msg}. No reply was produced; resend to retry.`;
        }
      }

      // Persist the final assistant reply before closing & distilling so distillation sees the full run.
      // Plain string keeps compatibility with existing transcript consumers and tests.
      const savedReply = redact(reply);
      addMessage(db, sessionId, "assistant", savedReply, true, runId);
      doneSummary = savedReply.slice(0, 500);
      try {
        updateContextTokens(db, sessionId, ws, serverUuid);
        if (runState === "succeeded" && reply) maybeAutoTitle(db, sessionId);
        touchSession(db, sessionId);
      } catch (e) {
        logger.warn("cli post-turn bookkeeping failed", { id: sessionId, error: String(e) });
      }

      if (!ref) {
        try {
          const resolved = await cliBackend.resolveRef(cli, sessionId, cwd);
          if (resolved) setAgentLink(db, sessionId, cli, resolved, model);
        } catch (e) {
          logger.warn("backend binding recovery failed", { id: sessionId, error: String(e) });
        }
      }

      return { ok: true, reply, runId, compacted: false };
    } catch (e) {
      runState = "failed";
      if (!doneSummary) {
        doneSummary = redact(e instanceof Error ? e.message : String(e)).slice(0, 500);
      }
      throw e;
    } finally {
      boundaryCleanup?.();
      if (turnToken) revokeTurnToken(turnToken);
      denyPendingForRun(runId);
      finishRun(db, runId, runState);
      try {
        distillSession({ db, sessionId, runId, outcome: runState });
      } catch {
        // Distillation is a convenience, never a reason to fail a turn.
      }
      checkpoint(db);
      if (turnStarted) endSessionTurn(sessionId);
      if (taskStarted) {
        emitAgentEvent({
          type: "agent:done",
          taskId: sessionId,
          sessionId,
          serverId,
          summary: doneSummary,
          runId,
        });
      }
    }
  });
}
