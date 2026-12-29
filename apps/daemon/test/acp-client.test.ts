import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer } from "../src/db/queries";
import { listOperationApprovals } from "../src/capabilities/audit";
import {
  denyPendingApproval,
  grantPendingApproval,
  listPendingApprovals,
  resetPendingApprovals,
} from "../src/agent/approval";
import type { CliStreamEvent } from "../src/agent/detect";
import { AcpClient, createCoalescePermissionBridge } from "../src/harness/acp-client";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  resetPendingApprovals();
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

const MOCK_ACP_SOURCE = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");

let pendingPermResolve: ((res: unknown) => void) | null = null;
let permSeq = 100;
let cancelled = false;
let activePromptId: number | null = null;

function askPermission(title: string, rawInput: unknown) {
  return new Promise((resolve) => {
    const id = permSeq++;
    pendingPermResolve = resolve;
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId: "sess-mock-1",
        toolCall: { toolCallId: "tc-" + id, title, rawInput },
        options: [
          { optionId: "opt-allow", kind: "allow_once", name: "Allow once" },
          { optionId: "opt-reject", kind: "reject_once", name: "Reject once" },
        ],
      },
    });
  });
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Response to our permission request
  if (msg.id && !msg.method && pendingPermResolve) {
    const fn = pendingPermResolve;
    pendingPermResolve = null;
    fn(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-acp" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-mock-1" } });
    return;
  }
  if (msg.method === "session/delete") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not supported" } });
    return;
  }
  if (msg.method === "session/cancel") {
    cancelled = true;
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text === "STREAM_TEST") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-mock-1", update: { sessionUpdate: "agent_thought_chunk", content: { text: "Checking config" } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-mock-1",
          update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "coalesce__file_read", rawInput: { path: "server.properties" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-mock-1", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-mock-1", update: { sessionUpdate: "agent_message_chunk", content: { text: "Hello " } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-mock-1", update: { sessionUpdate: "agent_message_chunk", content: { text: "world!" } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text.startsWith("PERM:")) {
      const tool = text.slice(5);
      const perm = await askPermission(tool, { path: "test.yml" });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-mock-1", update: { sessionUpdate: "agent_message_chunk", content: { text: JSON.stringify(perm) } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "WAIT_CANCEL") {
      cancelled = false;
      activePromptId = msg.id;
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;

function writeMockAcp(): { dir: string; scriptPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-acp-"));
  const spacedDir = join(dir, "spaced dir");
  mkdirSync(spacedDir, { recursive: true });
  const scriptPath = join(spacedDir, "mock-acp.ts");
  writeFileSync(scriptPath, MOCK_ACP_SOURCE, "utf8");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, scriptPath };
}

describe("ACP stdio client and permission bridge", () => {
  test("the bridge only selects unambiguous, one-time options for active runs", async () => {
    const bridge = createCoalescePermissionBridge({
      serverUuid: "srv", runId: "run", permissionMode: "autonomous",
    });
    const toolCall = { title: "coalesce__file_read" };
    const persistent = [
      { optionId: "remember", kind: "allow_always" },
      { optionId: "block", kind: "reject_always" },
    ];
    const allow = { optionId: "allow", kind: "allow_once" };
    const reject = { optionId: "deny", kind: "reject_once" };
    expect((await bridge({ toolCall, options: persistent })).outcome).toEqual({ outcome: "cancelled" });
    expect((await bridge({ toolCall: { title: "shell" }, options: persistent })).outcome).toEqual({ outcome: "cancelled" });
    expect((await bridge({ toolCall, options: [allow, { ...reject, optionId: "allow" }] })).outcome)
      .toEqual({ outcome: "cancelled" });
    expect((await bridge({ toolCall, options: [...persistent, allow] })).outcome)
      .toEqual({ outcome: "selected", optionId: "allow" });
    for (const conflicting of [
      { ...toolCall, name: "shell" },
      { ...toolCall, rawInput: { server: "other", tool: "file_read" } },
      { ...toolCall, rawInput: { uuid: "other" } },
    ]) {
      expect((await bridge({ toolCall: conflicting, options: [allow, reject] })).outcome)
        .toEqual({ outcome: "selected", optionId: "deny" });
    }
    const stopped = createCoalescePermissionBridge({
      serverUuid: "srv", runId: "run", signal: AbortSignal.abort(), permissionMode: "autonomous",
    });
    const write = { title: "coalesce__file_write" };
    expect((await stopped({ toolCall: write, options: [allow, reject] })).outcome).toEqual({ outcome: "cancelled" });
    const noRun = createCoalescePermissionBridge({ serverUuid: "srv", runId: "", timeoutMs: 10 });
    const result = noRun({ toolCall: write, options: [allow, reject] });
    expect(listPendingApprovals()).toHaveLength(0);
    expect((await result).outcome).toEqual({ outcome: "selected", optionId: "deny" });
  });

  test("initializes, streams thought/tool/tool_result/text chunks, ignores unsupported setModel, and deletes session", async () => {
    const { dir, scriptPath } = writeMockAcp();
    const client = new AcpClient({ command: process.execPath, args: ["run", scriptPath], cwd: dir });
    cleanups.push(() => client.close());

    await client.initialize();
    const { sessionId } = await client.newSession({ cwd: dir });
    expect(sessionId).toBe("sess-mock-1");

    await client.setModel(sessionId, "any-model"); // -32601 ignored gracefully

    const events: CliStreamEvent[] = [];
    const { reply, stopReason } = await client.prompt(sessionId, "STREAM_TEST", {
      onEvent: (ev) => events.push(ev),
    });

    expect(reply).toBe("Hello world!");
    expect(stopReason).toBe("end_turn");
    expect(events.some((e) => e.kind === "thought" && e.text === "Checking config")).toBe(true);
    expect(events.some((e) => e.kind === "tool" && e.name === "coalesce__file_read")).toBe(true);
    expect(events.some((e) => e.kind === "tool_result" && e.ok === true)).toBe(true);

    await client.deleteSession(sessionId);
  });

  test("permission bridge fails closed on host tools, allows reads, and bridges destructive calls to approvals", async () => {
    const { dir, scriptPath } = writeMockAcp();
    const db = initDb(join(dir, "test.db"));
    upsertServer(db, {
      name: "Alpha",
      panelUrl: "https://panel.example.test",
      uuid: "srv-uuid-1",
      serverId: "srv-canon-1",
      credentialsRef: "ptero/p1/client",
    });
    cleanups.push(() => db.close());

    const bridge = createCoalescePermissionBridge({
      db,
      serverUuid: "srv-uuid-1",
      serverId: "srv-canon-1",
      sessionId: "sess-1",
      runId: "run-1",
    });
    const client = new AcpClient({
      command: process.execPath,
      args: ["run", scriptPath],
      cwd: dir,
      permissionHandler: bridge,
    });
    cleanups.push(() => client.close());

    await client.initialize();
    const { sessionId } = await client.newSession({ cwd: dir });

    // Unknown/host tool fails closed (reject_once).
    const hostRes = await client.prompt(sessionId, "PERM:bash");
    expect(JSON.parse(hostRes.reply).outcome).toEqual({ outcome: "selected", optionId: "opt-reject" });

    // Read-only Coalesce capability auto-allowed.
    const readRes = await client.prompt(sessionId, "PERM:coalesce__file_read");
    expect(JSON.parse(readRes.reply).outcome).toEqual({ outcome: "selected", optionId: "opt-allow" });

    // Destructive Coalesce capability pauses for interactive approval (grant).
    const writeGrantPromise = client.prompt(sessionId, "PERM:coalesce__file_write");
    const deadline1 = Date.now() + 5000;
    while (listPendingApprovals().length === 0 && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(listPendingApprovals().length).toBe(1);
    expect(grantPendingApproval(listPendingApprovals()[0].id, db).ok).toBe(true);
    const writeGrantRes = await writeGrantPromise;
    expect(JSON.parse(writeGrantRes.reply).outcome).toEqual({ outcome: "selected", optionId: "opt-allow" });

    // Destructive Coalesce capability (deny).
    const writeDenyPromise = client.prompt(sessionId, "PERM:coalesce__file_write");
    const deadline2 = Date.now() + 5000;
    while (listPendingApprovals().length === 0 && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(denyPendingApproval(listPendingApprovals()[0].id, db)).toBe(true);
    const writeDenyRes = await writeDenyPromise;
    expect(JSON.parse(writeDenyRes.reply).outcome).toEqual({ outcome: "selected", optionId: "opt-reject" });

    const statuses = listOperationApprovals(db, { runId: "run-1" }).map((r) => r.status);
    expect(statuses).toContain("consumed");
    expect(statuses).toContain("denied");
  });

  test("AbortSignal sends session/cancel and resolves without hanging", async () => {
    const { dir, scriptPath } = writeMockAcp();
    const client = new AcpClient({ command: process.execPath, args: ["run", scriptPath], cwd: dir });
    cleanups.push(() => client.close());

    await client.initialize();
    const { sessionId } = await client.newSession({ cwd: dir });

    const ac = new AbortController();
    const p = client.prompt(sessionId, "WAIT_CANCEL", { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    const res = await p;
    expect(res.stopReason).toBe("cancelled");
  });
});
