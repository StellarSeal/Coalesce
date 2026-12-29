import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { createSession, listRunMessages, upsertServer } from "../src/db/queries";
import { decryptField } from "../src/security/envelope";
import { onAgentEvent, type StampedEvent } from "../src/agent/events";
import { listPendingApprovals, resetPendingApprovals } from "../src/agent/approval";
import { handleMcpApproval } from "../src/agent/mcp-approval";
import type { Provider } from "../src/agent/provider";
import type { ToolCtx } from "../src/agent/tools";
import type { PterodactylClient } from "../src/api/pterodactyl";
import { ensureWorkspace } from "../src/workspace";
import { runCliSessionTurn, type CliBackend } from "../src/session/cli-turn";
import { historyToProviderMessages, runSessionTurn } from "../src/session/index";
import { collectToolCalls } from "../src/session/distill";
import { stopSessionTurn, resetSessionTurns } from "../src/session/abort";
import type { CliStreamEvent } from "../src/agent/detect";

const cleanups: Array<() => void> = [];
const prevWorkspaces = process.env.COALESCE_WORKSPACES;

afterEach(() => {
  resetPendingApprovals();
  resetSessionTurns();
  if (prevWorkspaces === undefined) delete process.env.COALESCE_WORKSPACES;
  else process.env.COALESCE_WORKSPACES = prevWorkspaces;
  while (cleanups.length) {
    cleanups.pop()?.();
  }
});

function setupDb(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  process.env.COALESCE_WORKSPACES = join(dir, "ws");
  const db = initDb(join(dir, "test.db"));
  upsertServer(db, {
    name: "Alpha",
    panelUrl: "https://panel.example.test",
    uuid: "srv-uuid-1",
    serverId: "srv-canonical-1",
    credentialsRef: "ptero/p1/client",
  });
  const session = createSession(db, "srv-uuid-1", "New chat");
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, session };
}

function captureEvents(): StampedEvent[] {
  const events: StampedEvent[] = [];
  const off = onAgentEvent((e) => events.push(e));
  cleanups.push(off);
  return events;
}

describe("unified native and CLI run lifecycle", () => {
  test("CLI turn creates distinct chat_runs row, persists tool envelopes, emits explicit ids, and distills MCP tools", async () => {
    const { db, session } = setupDb("coalesce-cli-parity-");
    const events = captureEvents();

    const cliBackend: CliBackend = {
      resolveRef: async () => null,
      deleteBackendSession: async () => {},
      backendSessionExists: async () => false,
      runCliAgent: async (_cli, _prompt, _model, _timeout, onEvent?: (ev: CliStreamEvent) => void) => {
        onEvent?.({ kind: "thought", text: "Reading config first" });
        onEvent?.({ kind: "tool", name: "coalesce__file_read", argsPreview: '{"path":"server.properties"}', callId: "c1" });
        onEvent?.({ kind: "tool_result", name: "coalesce__file_read", ok: true, callId: "c1" });
        onEvent?.({ kind: "tool", name: "coalesce__file_write", argsPreview: '{"path":"server.properties"}', callId: "c2" });
        onEvent?.({ kind: "tool_result", name: "coalesce__file_write", ok: true, callId: "c2" });
        return "Updated server.properties successfully.";
      },
    };

    const res = await runCliSessionTurn(
      { db, cliBackend, ipcPort: 19999 },
      {
        sessionId: session.id,
        serverUuid: "srv-uuid-1",
        cli: "opencode",
        model: "test-model",
        content: "Please check and update server.properties for max players",
        planMode: false,
      }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.runId).not.toBe(session.id);

    const run = db.query("SELECT id, session_id, server_uuid, state FROM chat_runs WHERE id = ?").get(res.runId) as {
      id: string;
      session_id: string;
      server_uuid: string;
      state: string;
    };
    expect(run.id).toBe(res.runId);
    expect(run.session_id).toBe(session.id);
    expect(run.server_uuid).toBe("srv-uuid-1");
    expect(run.state).toBe("succeeded");

    const runMsgs = listRunMessages(db, session.id, res.runId, true);
    expect(runMsgs.some((m) => m.role === "user")).toBe(true);
    expect(runMsgs.filter((m) => m.role === "tool").length).toBe(2);
    expect(runMsgs.some((m) => m.role === "assistant" && m.content === "Updated server.properties successfully.")).toBe(true);

    const start = events.find((e) => e.type === "agent:task_start" && e.runId === res.runId);
    const done = events.find((e) => e.type === "agent:done" && e.runId === res.runId);
    expect(start?.type === "agent:task_start" && start.sessionId).toBe(session.id);
    expect(start?.type === "agent:task_start" && start.serverId).toBe("srv-canonical-1");
    expect(done?.type === "agent:done" && done.sessionId).toBe(session.id);
    expect(done?.type === "agent:done" && done.serverId).toBe("srv-canonical-1");

    const memories = db.query("SELECT kind, content FROM server_memories WHERE server_uuid = 'srv-uuid-1'").all() as {
      kind: string;
      content: string;
    }[];
    expect(memories.length).toBe(1);
    expect(memories[0].kind).toBe("session");
    const decodedMem = decryptField(memories[0].content, "server_memories.content");
    expect(decodedMem).toContain("file_write");
    expect(decodedMem).toContain("file_read");

    const logs = db.query("SELECT status FROM execution_logs WHERE server_uuid = 'srv-uuid-1'").all() as { status: string }[];
    expect(logs).toEqual([{ status: "success" }]);
  });

  test("CLI turn failure records chat_runs.state = 'failed' and durable error reply", async () => {
    const { db, session } = setupDb("coalesce-cli-fail-");

    const cliBackend: CliBackend = {
      resolveRef: async () => null,
      deleteBackendSession: async () => {},
      backendSessionExists: async () => false,
      runCliAgent: async () => {
        throw new Error("cli crashed password=synthetic-credential");
      },
    };

    const res = await runCliSessionTurn(
      { db, cliBackend, ipcPort: 19999 },
      {
        sessionId: session.id,
        serverUuid: "srv-uuid-1",
        cli: "opencode",
        model: null,
        content: "Inspect latest crash log please",
        planMode: false,
      }
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.reply).toContain("cli crashed");
    expect(res.reply).not.toContain("synthetic-credential");

    const run = db.query("SELECT state FROM chat_runs WHERE id = ?").get(res.runId) as { state: string };
    expect(run.state).toBe("failed");

    const runMsgs = listRunMessages(db, session.id, res.runId, true);
    expect(runMsgs.some((m) => m.role === "assistant" && m.content.includes("cli crashed"))).toBe(true);
    expect(runMsgs.some((m) => m.content.includes("synthetic-credential"))).toBe(false);
  });

  test("CLI turn operator stop records interrupted, revokes turn token, and distills", async () => {
    const { db, session } = setupDb("coalesce-cli-stop-");
    let capturedToken = "";
    let pendingPromise: Promise<{ status: number; body: { approved: boolean; reason?: string } }> | undefined;

    const cliBackend: CliBackend = {
      resolveRef: async () => null,
      deleteBackendSession: async () => {},
      backendSessionExists: async () => false,
      runCliAgent: async (_cli, _prompt, _model, _timeout, onEvent, _args, _cwd, env, signal) => {
        capturedToken = env?.COALESCE_TURN_TOKEN ?? "";
        onEvent?.({ kind: "tool", name: "coalesce__file_read", argsPreview: '{"path":"logs/latest.log"}', callId: "c-stop" });
        onEvent?.({ kind: "tool_result", name: "coalesce__file_read", ok: true, callId: "c-stop" });
        pendingPromise = handleMcpApproval(db, {
          token: capturedToken,
          tool: "file_write",
          args: { uuid: "srv-uuid-1", path: "a.txt", content: "x" },
        });
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("stopped by operator");
      },
    };

    const turnPromise = runCliSessionTurn(
      { db, cliBackend, ipcPort: 19999 },
      {
        sessionId: session.id,
        serverUuid: "srv-uuid-1",
        cli: "opencode",
        model: null,
        content: "Read latest log and patch a.txt safely",
        planMode: false,
      }
    );

    // Wait deterministically for the pending approval to appear.
    const deadline = Date.now() + 5000;
    while (listPendingApprovals().length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(capturedToken.length).toBeGreaterThan(0);
    expect(listPendingApprovals().length).toBe(1);
    expect(listPendingApprovals()[0].sessionId).toBe(session.id);

    expect(stopSessionTurn(session.id)).toBe(true);
    const res = await turnPromise;
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const approvalRes = await pendingPromise!;
    expect(approvalRes.body.approved).toBe(false);
    expect(listPendingApprovals().length).toBe(0);

    // Token is revoked after turn ends
    const postRevoke = await handleMcpApproval(db, {
      token: capturedToken,
      tool: "file_write",
      args: { uuid: "srv-uuid-1", path: "a.txt", content: "x" },
    });
    expect(postRevoke.status).toBe(401);

    const run = db.query("SELECT state FROM chat_runs WHERE id = ?").get(res.runId) as { state: string };
    expect(run.state).toBe("interrupted");

    const memories = db.query("SELECT content FROM server_memories WHERE server_uuid = 'srv-uuid-1'").all() as { content: string }[];
    expect(memories[0] ? decryptField(memories[0].content, "server_memories.content") : "").toContain("Outcome: interrupted");
  });

  test("native runSessionTurn operator stop denies waiting approval immediately and persists interrupted state", async () => {
    const { db, session } = setupDb("coalesce-native-stop-");
    const events = captureEvents();

    const ws = ensureWorkspace(db, "srv-uuid-1");
    const ctx: ToolCtx = {
      client: {
        writeFile: async () => {
          throw new Error("should not execute denied write");
        },
      } as unknown as PterodactylClient,
      db,
      uuid: "srv-uuid-1",
      serverId: "srv-canonical-1",
      ws,
      interactiveApproval: true,
    };

    let callCount = 0;
    const provider: Provider = {
      usage: () => undefined,
      chat: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "tc-1",
                type: "function",
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({ path: "test.txt", content: "hello" }),
                },
              },
            ],
          } as never;
        }
        return { role: "assistant", content: "done" } as never;
      },
    };

    const turnPromise = runSessionTurn({ db, provider, ctx, sessionId: session.id }, "Write test.txt on the server now");

    try {
      const deadline = Date.now() + 5000;
      while (listPendingApprovals().length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(listPendingApprovals().length).toBe(1);
      const pending = listPendingApprovals()[0];
      expect(pending.sessionId).toBe(session.id);
      expect(pending.serverId).toBe("srv-canonical-1");

      expect(stopSessionTurn(session.id)).toBe(true);
      const result = await turnPromise;
      expect(result.reply).toBe("(stopped by operator)");
      expect(listPendingApprovals().length).toBe(0);

      const run = db.query("SELECT id, state FROM chat_runs WHERE session_id = ?").get(session.id) as {
        id: string;
        state: string;
      };
      expect(run.state).toBe("interrupted");

      const resolved = events.find((e) => e.type === "agent:approval_resolved" && e.approvalId === pending.id);
      expect(resolved?.type === "agent:approval_resolved" && resolved.approved).toBe(false);
      expect(resolved?.type === "agent:approval_resolved" && resolved.sessionId).toBe(session.id);
      expect(resolved?.type === "agent:approval_resolved" && resolved.runId).toBe(run.id);

      const done = events.find((e) => e.type === "agent:done" && e.runId === run.id);
      expect(done?.type === "agent:done" && done.sessionId).toBe(session.id);
      expect(done?.type === "agent:done" && done.serverId).toBe("srv-canonical-1");
    } finally {
      stopSessionTurn(session.id);
      await turnPromise.catch(() => {});
    }
  });

  test("collectToolCalls pairs out-of-order tool results by tool_call_id", () => {
    const base = { sessionId: "s", agentVisible: true, createdAt: "t" };
    const paired = collectToolCalls(
      [
        {
          id: 1,
          ...base,
          role: "assistant",
          content: JSON.stringify({
            tool_calls: [
              { id: "call-read", function: { name: "coalesce__file_read" } },
              { id: "call-write", function: { name: "coalesce__file_write" } },
            ],
          }),
        },
        { id: 2, ...base, role: "tool", content: JSON.stringify({ tool_call_id: "call-write", ok: false }) },
        { id: 3, ...base, role: "tool", content: JSON.stringify({ tool_call_id: "call-write", ok: true }) },
        { id: 4, ...base, role: "tool", content: JSON.stringify({ tool_call_id: "unknown-id", ok: true }) },
        { id: 5, ...base, role: "tool", content: JSON.stringify({ tool_call_id: "call-read", ok: true }) },
      ] as never
    );
    expect(paired).toEqual([
      { name: "coalesce__file_write", ok: false },
      { name: "coalesce__file_read", ok: true },
    ]);
  });

  test("native history redacts thoughts, arguments and results without changing live calls or pairing", async () => {
    const { db, session } = setupDb("coalesce-native-redact-");
    const uuid = session.serverUuid;
    const path = "logs/ptlc_1234567890abcdefghijklmnop.log";
    let readPath = "";
    const ctx: ToolCtx = {
      db, uuid, ws: ensureWorkspace(db, uuid),
      client: {
        readFile: async (_uuid: string, file: string) => {
          readPath = file;
          return "server started\npassword=synthetic-result";
        },
      } as unknown as PterodactylClient,
    };
    const args = JSON.stringify({ path, tail: 2, config: { password: 'synthetic-"quoted"', note: "token=synthetic-note" } });
    const callId = "a".repeat(40);
    const provider: Provider = {
      usage: () => undefined,
      chat: async (messages) => {
        if (messages.at(-1)?.role === "tool") {
          expect(messages.at(-1)?.content).toContain("synthetic-result");
          return { role: "assistant", content: "Checked logs. token=synthetic-final", refusal: null };
        }
        return {
          role: "assistant", content: "Checking apiKey=synthetic-thought", refusal: null,
          tool_calls: [{ id: callId, type: "function", function: { name: "read_logs", arguments: args } }],
        };
      },
    };
    await runSessionTurn({ db, provider, ctx, sessionId: session.id }, "Inspect latest server log");
    expect(readPath).toBe(path);
    const history = historyToProviderMessages(db, session.id);
    expect(JSON.stringify(history)).not.toContain("synthetic-");
    expect(JSON.stringify(history)).not.toContain("ptlc_");
    expect(history[1].content).toContain("[redacted]");
    const [call] = history[1].tool_calls as { id: string; function: { arguments: string } }[];
    expect(call.id).toBe(callId);
    expect(JSON.parse(call.function.arguments)).toEqual({
      path: "logs/[redacted].log", tail: 2, config: { password: "[redacted]", note: "token=[redacted]" },
    });
    expect(history[2].tool_call_id).toBe(callId);
    expect(history[2].content).toContain("server started");
    expect(history[2].content).toContain("password=[redacted]");
    expect(history[3].content).toBe("Checked logs. token=[redacted]");
  });

  test("CLI turn redacts secret values in persisted thoughts and tool args", async () => {
    const { db, session } = setupDb("coalesce-cli-redact-");
    const secret = "ptlc_1234567890abcdefghijklmnop";
    const cliBackend: CliBackend = {
      resolveRef: async () => null,
      deleteBackendSession: async () => {},
      backendSessionExists: async () => false,
      runCliAgent: async (_cli, _prompt, _model, _timeout, onEvent?: (ev: CliStreamEvent) => void) => {
        onEvent?.({ kind: "thought", text: `found token ${secret}` });
        onEvent?.({ kind: "tool", name: "coalesce__file_read", argsPreview: `{"token":"${secret}"}`, callId: "r1" });
        onEvent?.({ kind: "tool_result", name: "coalesce__file_read", ok: true, callId: "r1" });
        onEvent?.({ kind: "tool", name: "coalesce__file_read", argsPreview: '{"token":"synthetic-partial', callId: "r2" });
        onEvent?.({ kind: "tool_result", name: "coalesce__file_read", ok: true, callId: "r2" });
        return "Checked config. token=synthetic-final";
      },
    };
    const res = await runCliSessionTurn(
      { db, cliBackend, ipcPort: 19999 },
      {
        sessionId: session.id,
        serverUuid: "srv-uuid-1",
        cli: "opencode",
        model: null,
        content: "Check config for leaked credentials",
        planMode: false,
      }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const msgs = listRunMessages(db, session.id, res.runId, true);
    expect(msgs.some((m) => m.content.includes(secret))).toBe(false);
    expect(msgs.some((m) => m.content.includes("synthetic-partial"))).toBe(false);
    expect(msgs.at(-1)?.content).toBe("Checked config. token=[redacted]");
  });
});
