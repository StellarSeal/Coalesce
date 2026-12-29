import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_CLIS, type CliStreamEvent } from "../src/agent/detect";
import { gooseAcpDelete } from "../src/agent/cli-session";
import { buildMcpServers, createAcpHarnessAdapter } from "../src/harness/acp-adapters";
import { turnBoundary } from "../src/agent/boundary";

const prevDisableAcp = process.env.COALESCE_DISABLE_ACP;
const cleanups: Array<() => void> = [];

afterEach(() => {
  if (prevDisableAcp === undefined) delete process.env.COALESCE_DISABLE_ACP;
  else process.env.COALESCE_DISABLE_ACP = prevDisableAcp;
  while (cleanups.length) cleanups.pop()?.();
});

const MOCK_ADAPTER_SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    if (process.env.MOCK_FAIL_INIT === "1") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "init boom" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-42" } });
    return;
  }
  if (msg.method === "session/delete") {
    send({ jsonrpc: "2.0", id: msg.id, result: { deleted: msg.params?.sessionId } });
    return;
  }
  if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-sess-42", update: { sessionUpdate: "agent_thought_chunk", content: { text: "thinking..." } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-sess-42", update: { sessionUpdate: "agent_message_chunk", content: { text: "ACP reply OK" } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;

function makeMockScript(subdir = "Goose Spaced Path"): { dir: string; scriptPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-acp-ad-"));
  const sub = join(dir, subdir);
  mkdirSync(sub, { recursive: true });
  const scriptPath = join(sub, "mock-acp.ts");
  writeFileSync(scriptPath, MOCK_ADAPTER_SERVER, "utf8");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, scriptPath };
}

describe("Goose and OpenCode ACP adapters", () => {
  test("MCP receives only the explicit turn settings, never daemon secrets or overrides", () => {
    const turn = {
      COALESCE_PANEL_URL: "https://panel.test",
      COALESCE_CRED_REF: "ptero/p1/client",
      COALESCE_DB_PATH: "test.db",
      COALESCE_SERVER_UUID: "server",
      COALESCE_RUN_ID: "run",
      COALESCE_PLAN_MODE: "1",
      COALESCE_IPC_URL: "http://127.0.0.1:8787",
      COALESCE_TURN_TOKEN: "test-turn",
    };
    const [server] = buildMcpServers({
      ...turn, COALESCE_IPC_TOKEN: "test-ipc", COALESCE_MCP_ALLOW_DESTRUCTIVE: "1",
      COALESCE_PTERO_KEY: "test-key", COALESCE_UNRELATED: "unrelated",
    }, () => "mock-mcp");
    expect(Object.fromEntries(server.env!.map(({ name, value }) => [name, value]))).toEqual(turn);
  });

  test("runs full ACP turn, streams events, and returns sessionRef", async () => {
    const { dir, scriptPath } = makeMockScript();
    const def = AGENT_CLIS.find((c) => c.id === "goose")!;
    let fallbackCalled = false;

    const adapter = createAcpHarnessAdapter({
      def,
      resolveExecutable: () => process.execPath,
      acpArgs: ["run", scriptPath],
      findMcp: () => null,
      legacyRun: async () => {
        fallbackCalled = true;
        return "legacy";
      },
    });

    const events: CliStreamEvent[] = [];
    const res = await adapter.runTurn!({
      prompt: "status please",
      model: "deepseek-chat",
      cwd: dir,
      onEvent: (ev) => events.push(ev),
    });

    expect(fallbackCalled).toBe(false);
    expect(res.reply).toBe("ACP reply OK");
    expect(res.sessionRef).toBe("acp-sess-42");
    expect(events.some((e) => e.kind === "thought" && e.text === "thinking...")).toBe(true);
    expect(events.some((e) => e.kind === "text" && e.text === "ACP reply OK")).toBe(true);
  });

  test("falls back to legacy CLI runner when ACP initialize fails or COALESCE_DISABLE_ACP=1", async () => {
    const { dir, scriptPath } = makeMockScript();
    const def = AGENT_CLIS.find((c) => c.id === "opencode")!;
    let fallbackCount = 0;

    const adapter = createAcpHarnessAdapter({
      def,
      resolveExecutable: () => process.execPath,
      acpArgs: ["run", scriptPath],
      findMcp: () => null,
      legacyRun: async () => {
        fallbackCount++;
        return `legacy-${fallbackCount}`;
      },
    });

    // 1. Handshake failure falls back cleanly.
    const r1 = await adapter.runTurn!({
      prompt: "hello",
      cwd: dir,
      env: { MOCK_FAIL_INIT: "1" },
    });
    expect(r1.reply).toBe("legacy-1");
    expect(fallbackCount).toBe(1);

    // 2. Explicit env disable bypasses ACP completely.
    process.env.COALESCE_DISABLE_ACP = "1";
    expect(adapter.transport).toBe("cli-oneshot");
    expect(adapter.capabilities.acp).toBe(false);
    const r2 = await adapter.runTurn!({ prompt: "hello", cwd: dir });
    expect(r2.reply).toBe("legacy-2");
    expect(fallbackCount).toBe(2);
  });

  test("gooseAcpDelete succeeds through a spaced executable/script path", async () => {
    const { dir, scriptPath } = makeMockScript("Goose Spaced Path");
    await expect(
      gooseAcpDelete("coalesce-sess-spaced", dir, {
        command: process.execPath,
        args: ["run", scriptPath],
      })
    ).resolves.toBeUndefined();
  });

  test("antigravity ACP adapter and sandbox/plan-mode boundary work cleanly", async () => {
    const { dir, scriptPath } = makeMockScript("Agy Mock");
    const def = AGENT_CLIS.find((c) => c.id === "antigravity")!;
    expect(def.verified).toBe(true);

    const bNormal = turnBoundary("antigravity", {
      panelUrl: "https://panel.test/",
      credentialsRef: "ptero/p1/client",
      dbPath: "C:/db/c.db",
      runId: "r1",
      serverUuid: "u1",
    });
    expect(bNormal.gated).toBe(true);
    expect(bNormal.argv).toEqual(["--sandbox"]);
    expect(bNormal.env.COALESCE_PANEL_URL).toBe("https://panel.test");
    expect(JSON.stringify(bNormal)).not.toMatch(/ptlc_|PTERO_KEY/);

    const bPlan = turnBoundary("antigravity", {
      panelUrl: "https://panel.test",
      credentialsRef: "ptero/p1/client",
      planMode: true,
    });
    expect(bPlan.argv).toEqual(["--sandbox", "--mode", "plan"]);

    const adapter = createAcpHarnessAdapter({
      def,
      resolveExecutable: () => process.execPath,
      acpArgs: ["run", scriptPath],
      findMcp: () => null,
    });
    const res = await adapter.runTurn!({ prompt: "hello agy", cwd: dir });
    expect(res.reply).toBe("ACP reply OK");
    expect(res.sessionRef).toBe("acp-sess-42");
  });
});
