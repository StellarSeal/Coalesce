import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { createSession, getAgentLink, upsertServer } from "../src/db/queries";
import {
  denyPendingApproval,
  grantPendingApproval,
  listPendingApprovals,
  resetPendingApprovals,
} from "../src/agent/approval";
import { turnBoundary } from "../src/agent/boundary";
import { backendSessionExists, deleteBackendSession, resolveRef } from "../src/agent/cli-session";
import { resolveCmd, type CliStreamEvent } from "../src/agent/detect";
import { normalizeCapabilityName } from "../src/capabilities/registry";
import { resolveClaudeAcpCmd, resolveCodexAcpCmd } from "../src/harness/acp-adapters";
import { AcpClient, createCoalescePermissionBridge } from "../src/harness/acp-client";
import { createClaudeHarnessAdapter } from "../src/harness/claude-adapter";
import { buildCodexArgs, createCodexHarnessAdapter } from "../src/harness/codex-adapter";
import { probeHarnesses } from "../src/harness/registry";
import { runCliSessionTurn } from "../src/session/cli-turn";

const prevDisableAcp = process.env.COALESCE_DISABLE_ACP;
const prevWorkspaces = process.env.COALESCE_WORKSPACES;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  resetPendingApprovals();
  if (prevDisableAcp === undefined) delete process.env.COALESCE_DISABLE_ACP;
  else process.env.COALESCE_DISABLE_ACP = prevDisableAcp;
  if (prevWorkspaces === undefined) delete process.env.COALESCE_WORKSPACES;
  else process.env.COALESCE_WORKSPACES = prevWorkspaces;
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

const MOCK_BRIDGE_SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");

let pendingPermResolve: ((res: unknown) => void) | null = null;
let loadedSessionId: string | null = null;
let lastMcpServers: unknown[] = [];

function askPermission(title: string, rawInput: unknown) {
  return new Promise((resolve) => {
    pendingPermResolve = resolve;
    send({
      jsonrpc: "2.0",
      id: 901,
      method: "session/request_permission",
      params: {
        sessionId: loadedSessionId ?? "bridge-sess-1",
        toolCall: { toolCallId: "tc-bridge-1", title, rawInput },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
        ],
      },
    });
  });
}

rl.on("line", async (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);

  if (msg.id && !msg.method && pendingPermResolve) {
    const fn = pendingPermResolve;
    pendingPermResolve = null;
    fn(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    if (process.env.MOCK_FAIL_INIT === "1") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "bridge init failed" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-bridge" } } });
    return;
  }
  if (msg.method === "session/new") {
    lastMcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    loadedSessionId = "bridge-sess-1";
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: loadedSessionId } });
    return;
  }
  if (msg.method === "session/load") {
    lastMcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    loadedSessionId = msg.params?.sessionId ?? "bridge-sess-1";
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    if (text.includes("REQUIRE_WRITE_PERM")) {
      const perm = await askPermission("mcp__coalesce__file_write", { path: "server.properties", content: "max-players=50" });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: loadedSessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: JSON.stringify(perm) } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: loadedSessionId, update: { sessionUpdate: "agent_thought_chunk", content: [{ text: "Checking " }, { text: "server" }] } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: loadedSessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp__coalesce__file_read", rawInput: { path: "latest.log" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: loadedSessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } },
    });
    const payload = JSON.stringify({
      sessionId: loadedSessionId,
      mcpCount: lastMcpServers.length,
      resumed: text.includes("RESUME_TURN"),
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: loadedSessionId, update: { sessionUpdate: "agent_message_chunk", content: [{ text: payload }] } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;

function makeMockFixtures(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const bridgeScript = join(dir, "mock-bridge.ts");
  const fakeMcp = join(dir, "coalesce-mcp.exe");
  const codexFallbackScript = join(dir, "mock-codex.ts");
  const claudeFallbackScript = join(dir, "mock-claude.ts");

  writeFileSync(bridgeScript, MOCK_BRIDGE_SERVER, "utf8");
  writeFileSync(fakeMcp, "", "utf8");
  writeFileSync(
    codexFallbackScript,
    `process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "codex-cli-fb" }) + "\\n");` +
      `process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "codex fallback ok" } }) + "\\n");`,
    "utf8"
  );
  writeFileSync(
    claudeFallbackScript,
    `process.stdout.write(JSON.stringify({ type: "result", session_id: "claude-cli-fb", result: "claude fallback ok" }) + "\\n");`,
    "utf8"
  );

  const makeCmdShim = (name: string, target: string) => {
    const bat = join(dir, `${name}.cmd`);
    writeFileSync(bat, `@echo off\r\n"${process.execPath}" run "${target}"\r\n`, "utf8");
    return bat;
  };

  const codexFallbackExe = process.platform === "win32" ? makeCmdShim("mock-codex", codexFallbackScript) : codexFallbackScript;
  const claudeFallbackExe = process.platform === "win32" ? makeCmdShim("mock-claude", claudeFallbackScript) : claudeFallbackScript;

  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { dir, bridgeScript, fakeMcp, codexFallbackExe, claudeFallbackExe };
}

describe("Codex and Claude Code ACP bindings", () => {
  test("buildCodexArgs deduplicates --skip-git-repo-check and strips --sandbox on resume", () => {
    const boundary = turnBoundary("codex", {
      panelUrl: "https://panel.test",
      credentialsRef: "ptero/p1/client",
    });
    const newArgs = buildCodexArgs({ prompt: "hi", model: "gpt-5", extraArgs: boundary.argv });
    expect(newArgs.filter((a) => a === "--skip-git-repo-check")).toHaveLength(1);
    expect(newArgs.filter((a) => a === "--sandbox")).toHaveLength(1);

    const resumeArgs = buildCodexArgs({ prompt: "hi", sessionRef: "thr-42", model: "gpt-5", extraArgs: boundary.argv });
    expect(resumeArgs).toContain("resume");
    expect(resumeArgs).toContain("thr-42");
    expect(resumeArgs).not.toContain("--sandbox");
    expect(resumeArgs.filter((a) => a === "--skip-git-repo-check")).toHaveLength(1);
  });

  test("normalizeCapabilityName and permission bridge handle Claude/Codex MCP prefixes and fail closed on host tools", async () => {
    expect(normalizeCapabilityName("mcp__coalesce__file_read")).toBe("file_read");
    expect(normalizeCapabilityName("coalesce/file_read")).toBe("file_read");
    expect(normalizeCapabilityName("coalesce:file_write")).toBe("file_write");
    expect(normalizeCapabilityName("Bash")).toBe("Bash");

    const dir = mkdtempSync(join(tmpdir(), "coalesce-acp-perm-"));
    const db = initDb(join(dir, "test.db"));
    upsertServer(db, {
      name: "Alpha",
      panelUrl: "https://panel.test",
      uuid: "srv-1",
      serverId: "canon-1",
      credentialsRef: "ptero/p1/client",
    });
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const opts = [
      { optionId: "allow_once", kind: "allow_once" },
      { optionId: "reject_once", kind: "reject_once" },
    ];
    const bridge = createCoalescePermissionBridge({
      db,
      serverUuid: "srv-1",
      serverId: "canon-1",
      sessionId: "sess-1",
      runId: "run-1",
    });

    // Host tools fail closed.
    for (const hostTool of ["Bash", "Edit", "Write", "shell"]) {
      const r = await bridge({ toolCall: { title: hostTool }, options: opts });
      expect(r.outcome).toEqual({ outcome: "selected", optionId: "reject_once" });
    }

    // Read-only MCP tools auto-allow.
    const rRead1 = await bridge({ toolCall: { title: "mcp__coalesce__file_read" }, options: opts });
    const rRead2 = await bridge({ toolCall: { title: "coalesce/file_read" }, options: opts });
    expect(rRead1.outcome).toEqual({ outcome: "selected", optionId: "allow_once" });
    expect(rRead2.outcome).toEqual({ outcome: "selected", optionId: "allow_once" });

    // Plan mode rejects destructive MCP tools immediately without prompting.
    const planBridge = createCoalescePermissionBridge({
      db,
      serverUuid: "srv-1",
      serverId: "canon-1",
      sessionId: "sess-1",
      runId: "run-plan",
      planMode: true,
    });
    const rPlan = await planBridge({ toolCall: { title: "mcp__coalesce__file_write" }, options: opts });
    expect(rPlan.outcome).toEqual({ outcome: "selected", optionId: "reject_once" });
    expect(listPendingApprovals()).toHaveLength(0);

    // Normal mode prompts and respects deny.
    const denyPromise = bridge({ toolCall: { title: "mcp__coalesce__file_write", rawInput: { path: "a.yml" } }, options: opts });
    const deadline = Date.now() + 2000;
    while (listPendingApprovals().length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(denyPendingApproval(listPendingApprovals()[0].id, db)).toBe(true);
    expect((await denyPromise).outcome).toEqual({ outcome: "selected", optionId: "reject_once" });
  });

  for (const kind of ["codex", "claude"] as const) {
    test(`${kind} adapter runs ACP turn, resumes via session/load, and falls back to cli-stream`, async () => {
      const { dir, bridgeScript, fakeMcp, codexFallbackExe, claudeFallbackExe } = makeMockFixtures(`coalesce-${kind}-acp-`);
      const makeAdapter = kind === "codex" ? createCodexHarnessAdapter : createClaudeHarnessAdapter;
      const fallbackExe = kind === "codex" ? codexFallbackExe : claudeFallbackExe;
      const expectedFallbackReply = kind === "codex" ? "codex fallback ok" : "claude fallback ok";

      const adapter = makeAdapter({
        resolveExecutable: () => fallbackExe,
        resolveAcpExecutable: () => process.execPath,
        acpArgs: ["run", bridgeScript],
        findMcp: () => fakeMcp,
      });

      expect(adapter.transport).toBe("acp");
      expect(adapter.capabilities.acp).toBe(true);
      const probed = await adapter.probe();
      expect(probed.transport).toBe("acp");
      expect(probed.capabilities.acp).toBe(true);

      const events: CliStreamEvent[] = [];
      const r1 = await adapter.runTurn!({
        prompt: "Inspect status",
        model: kind === "codex" ? "gpt-5" : "sonnet",
        cwd: dir,
        env: { COALESCE_PANEL_URL: "https://panel.test", COALESCE_CRED_REF: "ptero/p1/client" },
        onEvent: (ev) => events.push(ev),
      });
      expect(r1.sessionRef).toBe("bridge-sess-1");
      expect(JSON.parse(r1.reply)).toEqual({ sessionId: "bridge-sess-1", mcpCount: 1, resumed: false });
      expect(events.some((e) => e.kind === "thought" && e.text === "Checking server")).toBe(true);
      expect(events.some((e) => e.kind === "tool" && e.name === "mcp__coalesce__file_read")).toBe(true);
      expect(events.some((e) => e.kind === "tool_result" && e.ok === true)).toBe(true);

      // Turn 2 resumes via session/load.
      const r2 = await adapter.runTurn!({
        prompt: "RESUME_TURN",
        sessionRef: r1.sessionRef,
        cwd: dir,
        env: { COALESCE_PANEL_URL: "https://panel.test", COALESCE_CRED_REF: "ptero/p1/client" },
      });
      expect(JSON.parse(r2.reply)).toEqual({ sessionId: "bridge-sess-1", mcpCount: 1, resumed: true });

      // Init failure falls back cleanly to cli-stream.
      const rFail = await adapter.runTurn!({
        prompt: "fallback check",
        cwd: dir,
        env: { MOCK_FAIL_INIT: "1" },
      });
      expect(rFail.reply).toBe(expectedFallbackReply);

      // COALESCE_DISABLE_ACP=1 bypasses ACP completely.
      process.env.COALESCE_DISABLE_ACP = "1";
      expect(adapter.transport).toBe("cli-stream");
      expect(adapter.capabilities.acp).toBe(false);
      const rDisabled = await adapter.runTurn!({ prompt: "disabled check", cwd: dir });
      expect(rDisabled.reply).toBe(expectedFallbackReply);
    });
  }

  test("runCliSessionTurn dispatches Codex and Claude through ACP adapters, persists sessionRef, and bridges approvals", async () => {
    const { dir, bridgeScript, fakeMcp, codexFallbackExe, claudeFallbackExe } = makeMockFixtures("coalesce-cli-turn-acp-");
    process.env.COALESCE_WORKSPACES = join(dir, "ws");
    const db = initDb(join(dir, "test.db"));
    upsertServer(db, {
      name: "Alpha",
      panelUrl: "https://panel.test",
      uuid: "srv-uuid-1",
      serverId: "canon-1",
      credentialsRef: "ptero/p1/client",
    });
    cleanups.push(() => db.close());

    const codexAdapter = createCodexHarnessAdapter({
      resolveExecutable: () => codexFallbackExe,
      resolveAcpExecutable: () => process.execPath,
      acpArgs: ["run", bridgeScript],
      findMcp: () => fakeMcp,
    });
    const claudeAdapter = createClaudeHarnessAdapter({
      resolveExecutable: () => claudeFallbackExe,
      resolveAcpExecutable: () => process.execPath,
      acpArgs: ["run", bridgeScript],
      findMcp: () => fakeMcp,
    });

    const cliBackend = {
      resolveRef,
      backendSessionExists,
      deleteBackendSession,
      runCliAgent: async () => {
        throw new Error("should not call legacy runCliAgent when adapter is wired");
      },
      getHarness: (id: string) => (id === "codex" ? codexAdapter : id === "claude" ? claudeAdapter : null),
    };

    for (const cli of ["codex", "claude"] as const) {
      const session = createSession(db, "srv-uuid-1", `${cli} ACP session`);

      // Turn 1: persists returned sessionRef without throwing "unsupported CLI".
      const t1 = await runCliSessionTurn(
        { db, cliBackend, ipcPort: 19999 },
        { sessionId: session.id, serverUuid: "srv-uuid-1", cli, model: null, content: "first turn", planMode: false }
      );
      expect(t1.ok).toBe(true);
      expect(getAgentLink(db, session.id)?.ref).toBe("bridge-sess-1");

      // Turn 2: destructive permission request inside ACP turn pauses for operator approval.
      const t2Promise = runCliSessionTurn(
        { db, cliBackend, ipcPort: 19999 },
        { sessionId: session.id, serverUuid: "srv-uuid-1", cli, model: null, content: "REQUIRE_WRITE_PERM", planMode: false }
      );
      const deadline = Date.now() + 5000;
      while (listPendingApprovals().length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(listPendingApprovals().length).toBe(1);
      expect(grantPendingApproval(listPendingApprovals()[0].id, db).ok).toBe(true);

      const t2 = await t2Promise;
      expect(t2.ok).toBe(true);
      if (t2.ok) {
        expect(JSON.parse(t2.reply).outcome).toEqual({ outcome: "selected", optionId: "allow_once" });
      }

      // Cleanup does not throw for codex/claude.
      await expect(deleteBackendSession(cli, "bridge-sess-1", dir)).resolves.toBeUndefined();
    }
  });

  test("zero-quota local host probe reports codex and claude honestly (and initializes any installed ACP bridge)", async () => {
    const codexBin = resolveCmd("codex");
    const claudeBin = resolveCmd("claude");
    const codexAcpBin = resolveCodexAcpCmd();
    const claudeAcpBin = resolveClaudeAcpCmd();
    const probed = await probeHarnesses();

    const codexInfo = probed.find((h) => h.id === "codex")!;
    const claudeInfo = probed.find((h) => h.id === "claude")!;
    expect(codexInfo).toBeDefined();
    expect(claudeInfo).toBeDefined();
    expect(codexInfo.installed).toBe(Boolean(codexBin || codexAcpBin));
    expect(claudeInfo.installed).toBe(Boolean(claudeBin || claudeAcpBin));
    expect(codexInfo.capabilities.acp).toBe(Boolean(codexAcpBin));
    expect(claudeInfo.capabilities.acp).toBe(Boolean(claudeAcpBin));

    // Zero-quota ACP initialize() handshake only when a real bridge binary is installed.
    for (const [label, bin] of [
      ["codex-acp", codexAcpBin],
      ["claude-acp", claudeAcpBin],
    ] as const) {
      if (!bin) continue;
      const client = new AcpClient({ command: bin, args: [], defaultTimeoutMs: 10_000 });
      try {
        const init = await client.initialize();
        expect(init.protocolVersion).toBe(1);
      } finally {
        await client.close();
      }
      console.log(`[live zero-quota probe] ${label} initialize() OK: ${bin}`);
    }

    console.log(
      JSON.stringify(
        {
          codex: { bin: codexBin, acpBin: codexAcpBin, transport: codexInfo.transport, version: codexInfo.version, readiness: codexInfo.readiness },
          claude: { bin: claudeBin, acpBin: claudeAcpBin, transport: claudeInfo.transport, version: claudeInfo.version, readiness: claudeInfo.readiness },
        },
        null,
        2
      )
    );
  });
});
