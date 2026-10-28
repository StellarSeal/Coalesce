import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../../apps/daemon/src/db";
import {
  addMessage, createRun, createSession, finishRun, listMessages,
  reconcileInterruptedToolCalls, setContextSettings, upsertServer,
} from "../../apps/daemon/src/db/queries";
import { runSessionTurn } from "../../apps/daemon/src/session";
import { openWorkspace } from "../../apps/daemon/src/workspace";
import type { Provider } from "../../apps/daemon/src/agent/provider";
import type { ToolCtx } from "../../apps/daemon/src/agent/tools";

const envelope = (...ids: string[]) => JSON.stringify({ text: null, tool_calls: ids.map(id => ({
  id, type: "function", function: { name: "write_file", arguments: "{}" },
})) });

test("startup closes only missing interrupted/failed results; replay pairs them without execution", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-recovery-"));
  const path = join(dir, "test.db");
  let db = initDb(path);
  const oldKey = process.env.COALESCE_LLM_API_KEY;
  process.env.COALESCE_LLM_API_KEY = "offline-test";
  try {
    upsertServer(db, { name: "test", panelUrl: "https://example.invalid", uuid: "test", credentialsRef: "unused" });
    const session = createSession(db, "test");
    setContextSettings(db, { autoCompact: false, limit: 128000, threshold: 0.8 });
    const interrupted = createRun(db, session.id, "test");
    addMessage(db, session.id, "assistant", envelope("done", "missing"), true, interrupted);
    const completed = JSON.stringify({ tool_call_id: "done", content: "already executed", ok: true });
    addMessage(db, session.id, "tool", completed, true, interrupted);
    const failed = createRun(db, session.id, "test");
    finishRun(db, failed, "failed");
    addMessage(db, session.id, "assistant", envelope("failed"), true, failed);
    addMessage(db, session.id, "tool", "legacy plain text", true, failed);
    const hidden = createRun(db, session.id, "test");
    finishRun(db, hidden, "failed");
    addMessage(db, session.id, "assistant", envelope("hidden"), false, hidden);
    addMessage(db, session.id, "assistant", "plain legacy reply", true, failed);
    addMessage(db, session.id, "assistant", "null", true, failed);
    db.close();
    db = initDb(path);
    expect(reconcileInterruptedToolCalls(db)).toBe(0);
    const results = listMessages(db, session.id).filter(m => m.role === "tool");
    expect(results).toHaveLength(5);
    expect(results.find(m => m.content === completed)).toBeDefined();
    const recovered = results.filter(m => m.content.includes('"interrupted":true'));
    expect(recovered).toHaveLength(3);
    expect(recovered.find(m => JSON.parse(m.content).tool_call_id === "hidden")?.agentVisible).toBe(false);
    expect(recovered.every(m => JSON.parse(m.content).ok === false)).toBe(true);

    // A current in-process run must not be closed by before-replay recovery.
    const running = createRun(db, session.id, "test");
    addMessage(db, session.id, "assistant", envelope("active"), false, running);
    expect(reconcileInterruptedToolCalls(db)).toBe(0);
    let requests = 0;
    const provider = { usage: () => undefined, chat: async (messages: { role: string; tool_call_id?: string }[]) => {
      requests++;
      const assistant = messages.findIndex(m => m.role === "assistant");
      expect(messages.slice(assistant + 1, assistant + 3).map(m => m.tool_call_id)).toEqual(["done", "missing"]);
      expect(messages.filter(m => m.tool_call_id === "failed")).toHaveLength(1);
      return { role: "assistant", content: "Recovered without retrying tools." };
    } } as Provider;
    const ctx = { db, uuid: "test", ws: openWorkspace(dir), confirmDestructive: false,
      client: new Proxy({}, { get() { throw new Error("historical tool dispatched"); } }),
    } as ToolCtx;
    await runSessionTurn({ db, provider, ctx, sessionId: session.id }, "continue");
    expect(requests).toBe(1);
    expect(reconcileInterruptedToolCalls(db)).toBe(0);
  } finally {
    db.close();
    if (oldKey === undefined) delete process.env.COALESCE_LLM_API_KEY;
    else process.env.COALESCE_LLM_API_KEY = oldKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile scopes to session when provided; duplicate call IDs across runs remain distinct", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-recovery-"));
  const path = join(dir, "test.db");
  let db = initDb(path);
  try {
    upsertServer(db, { name: "test", panelUrl: "https://example.invalid", uuid: "test", credentialsRef: "unused" });
    const s1 = createSession(db, "test");
    const s2 = createSession(db, "test");
    const r1 = createRun(db, s1.id, "test");
    const r2 = createRun(db, s2.id, "test");
    finishRun(db, r1, "failed");
    finishRun(db, r2, "failed");
    addMessage(db, s1.id, "assistant", envelope("shared-id"), true, r1);
    addMessage(db, s2.id, "assistant", envelope("shared-id"), true, r2);
    expect(reconcileInterruptedToolCalls(db, s1.id)).toBe(1);
    expect(reconcileInterruptedToolCalls(db, s2.id)).toBe(1);
    const m1 = listMessages(db, s1.id).filter(m => m.role === "tool");
    const m2 = listMessages(db, s2.id).filter(m => m.role === "tool");
    expect(m1).toHaveLength(1);
    expect(m2).toHaveLength(1);
    expect(JSON.parse(m1[0].content).tool_call_id).toBe("shared-id");
    expect(JSON.parse(m2[0].content).tool_call_id).toBe("shared-id");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

