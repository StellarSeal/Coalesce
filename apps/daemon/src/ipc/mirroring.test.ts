import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureWorkspace as registerWorkspace } from "../db/queries";
import { initDb } from "../db";
import { createSession, upsertServer, getSession, getServer, setAgentLink, getAgentLink, setSetting, listMessages } from "../db/queries";
import { withSessionLock } from "../session";
import { startIpcServer, type IpcDeps } from "./server";

function fixture() {
  const db = initDb(":memory:");
  const uuid = crypto.randomUUID();
  upsertServer(db, { uuid, name: "test", panelUrl: "https://example.com", credentialsRef: "test" });
  const root = mkdtempSync(join(tmpdir(), "coalesce-mirror-"));
  registerWorkspace(db, uuid, root);
  const session = createSession(db, uuid);
  const cli: NonNullable<IpcDeps["cli"]> = {
    resolveRef: async () => null,
    backendSessionExists: async () => true,
    deleteBackendSession: async () => {},
    runCliAgent: async () => "reply",
  };
  const server = startIpcServer({ panelUrl: "", serverUuid: "", ipcPort: 0, logLevel: "error", ipcToken: "", devNoAuth: true }, { db, shutdown() {}, cli });
  const request = (path: string, method: string, body?: unknown) => fetch(
    `http://127.0.0.1:${server.port}${path}`,
    { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }
  );
  return { db, uuid, root, session, cli, request, close() { server.stop(true); db.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("pending binding cleanup retains failed lookup, then resolves backend before deletion", async () => {
  const f = fixture();
  try {
    setAgentLink(f.db, f.session.id, "opencode", null, "model");
    f.cli.resolveRef = async () => { throw new Error("listing offline"); };
    const ids = [f.session.id];
    expect((await f.request("/sessions", "DELETE", { ids })).status).toBe(502);
    expect(getAgentLink(f.db, f.session.id)?.cli).toBe("opencode");
    f.cli.resolveRef = async () => "recovered";
    let purged = "";
    f.cli.deleteBackendSession = async (_cli, ref) => { purged = ref; };
    expect((await f.request("/sessions", "DELETE", { ids })).status).toBe(200);
    expect(purged).toBe("recovered");
  } finally { f.close(); }
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

test("backend delete failure retains every row and link; retry succeeds", async () => {
  const f = fixture();
  try {
    const second = createSession(f.db, f.uuid);
    setAgentLink(f.db, f.session.id, "opencode", "first", "model");
    setAgentLink(f.db, second.id, "opencode", "second");
    let fail = true;
    f.cli.deleteBackendSession = async (_cli, ref) => { if (ref === "second" && fail) throw new Error("offline"); };
    const ids = [f.session.id, second.id];
    expect((await f.request("/sessions", "DELETE", { ids })).status).toBe(502);
    expect(getSession(f.db, f.session.id)).not.toBeNull();
    expect(getAgentLink(f.db, second.id)?.ref).toBe("second");
    fail = false;
    expect((await f.request("/sessions", "DELETE", { ids })).status).toBe(200);
    expect(getSession(f.db, second.id)).toBeNull();
  } finally { f.close(); }
});

test("multi-delete locks all ids before any backend work; held delete rejects send", async () => {
  const f = fixture();
  const held = gate();
  const entered = gate();
  try {
    const second = createSession(f.db, f.uuid);
    setAgentLink(f.db, f.session.id, "opencode", "first");
    let deletes = 0;
    f.cli.deleteBackendSession = async () => { deletes++; entered.release(); await held.wait; };
    await withSessionLock(second.id, async () => {
      expect((await f.request("/sessions", "DELETE", { ids: [f.session.id, second.id] })).status).toBe(409);
      expect(deletes).toBe(0);
    });
    const deleting = f.request("/sessions", "DELETE", { ids: [f.session.id] });
    await entered.wait;
    expect((await f.request(`/sessions/${f.session.id}/messages`, "POST", { content: "hi" })).status).toBe(409);
    held.release();
    expect((await deleting).status).toBe(200);
  } finally { held.release(); f.close(); }
});

test("server deletion blocks creation and sends; failed cleanup retains server; retry cleans", async () => {
  const f = fixture(); const held = gate(); const entered = gate();
  try {
    setAgentLink(f.db, f.session.id, "opencode", "backend");
    f.cli.deleteBackendSession = async () => { entered.release(); await held.wait; throw new Error("offline"); };
    const deleting = f.request(`/servers/${f.uuid}`, "DELETE");
    await entered.wait;
    expect((await f.request("/sessions", "POST", { serverUuid: f.uuid })).status).toBe(409);
    expect((await f.request(`/sessions/${f.session.id}/messages`, "POST", { content: "hi" })).status).toBe(409);
    held.release(); expect((await deleting).status).toBe(502);
    expect(getServer(f.db, f.uuid)).not.toBeNull();
    f.cli.deleteBackendSession = async () => {};
    expect((await f.request(`/servers/${f.uuid}`, "DELETE")).status).toBe(204);
    expect(getSession(f.db, f.session.id)).toBeNull();
  } finally { held.release(); f.close(); }
});

test("linked CLI and model survive global changes; missing backend never spawns", async () => {
  const f = fixture();
  try {
    setAgentLink(f.db, f.session.id, "opencode", "backend", "bound-model");
    setSetting(f.db, "agent.cli", "goose"); setSetting(f.db, "agent.model", "global-model");
    const calls: unknown[][] = [];
    f.cli.runCliAgent = async (...args) => { calls.push(args); return "reply"; };
    const path = `/sessions/${f.session.id}/messages`;
    expect((await f.request(path, "POST", { content: "hi" })).status).toBe(200);
    expect(calls[0]?.[0]).toBe("opencode"); expect(calls[0]?.[2]).toBe("bound-model");
    f.cli.backendSessionExists = async () => false;
    expect((await f.request(path, "POST", { content: "hi" })).status).toBe(409);
    expect(calls.length).toBe(1);
  } finally { f.close(); }
});

test("failed first turn retains pending binding; retry resolves and resumes; diagnostics stay out of messages", async () => {
  const f = fixture();
  try {
    setSetting(f.db, "agent.cli", "opencode"); setSetting(f.db, "agent.model", "bound-model");
    let spawned = false;
    f.cli.resolveRef = async () => { if (spawned) throw new Error("listing offline"); return null; };
    f.cli.runCliAgent = async () => { spawned = true; throw new Error("turn failed"); };
    const path = `/sessions/${f.session.id}/messages`;
    const failed = await f.request(path, "POST", { content: "hi" });
    // Failed CLI turn: durable error reply (200) instead of a vanishing 502 —
    // the transcript must still show the failure after a reload.
    expect(failed.status).toBe(200);
    expect(getAgentLink(f.db, f.session.id)).toEqual({ cli: "opencode", ref: null, model: "bound-model" });
    const failureReply = listMessages(f.db, f.session.id).filter((m) => m.role === "assistant").at(-1);
    expect(failureReply?.content).toContain("turn failed");
    expect(failureReply?.content).toContain("opencode");
    setSetting(f.db, "agent.cli", "goose"); setSetting(f.db, "agent.model", "other");
    f.cli.resolveRef = async () => "recovered";
    f.cli.runCliAgent = async (cli, _prompt, model, _signal, _event, args) => {
      expect(cli).toBe("opencode"); expect(model).toBe("bound-model"); expect(args).toEqual(["--session", "recovered"]); return "reply";
    };
    expect((await f.request(path, "POST", { content: "retry" })).status).toBe(200);
    expect(getAgentLink(f.db, f.session.id)?.ref).toBe("recovered");
  } finally { f.close(); }
});


test("default model remains default after global model changes", async () => {
  const f = fixture();
  try {
    setAgentLink(f.db, f.session.id, "opencode", "backend", null);
    setSetting(f.db, "agent.cli", "opencode"); setSetting(f.db, "agent.model", "changed");
    f.cli.runCliAgent = async (_cli, _prompt, model) => { expect(model).toBeUndefined(); return "reply"; };
    expect((await f.request(`/sessions/${f.session.id}/messages`, "POST", { content: "hi" })).status).toBe(200);
  } finally { f.close(); }
});

test("successful reply survives post-turn binding lookup failure; retry resumes", async () => {
  const f = fixture();
  try {
    setSetting(f.db, "agent.cli", "opencode");
    let spawned = false;
    f.cli.resolveRef = async () => { if (spawned) throw Error("listing unavailable"); return null; };
    f.cli.runCliAgent = async () => { spawned = true; return "completed action"; };
    const path = `/sessions/${f.session.id}/messages`;
    expect((await f.request(path, "POST", { content: "do task" })).status).toBe(200);
    expect(listMessages(f.db, f.session.id).at(-1)?.content).toBe("completed action");
    expect(getAgentLink(f.db, f.session.id)?.ref).toBeNull();
    f.cli.resolveRef = async () => "recovered";
    f.cli.runCliAgent = async (_cli, _prompt, _model, _timeout, _event, args) => {
      expect(args).toEqual(["--session", "recovered"]); return "next reply";
    };
    expect((await f.request(path, "POST", { content: "next task" })).status).toBe(200);
  } finally { f.close(); }
});


test("partial backend batch removal retains mappings; retry purges remainder", async () => {
  const f = fixture();
  try {
    const second = createSession(f.db, f.uuid);
    setAgentLink(f.db, f.session.id, "opencode", "first"); setAgentLink(f.db, second.id, "opencode", "second");
    const existing = new Set(["first", "second"]);
    let offline = true;
    f.cli.deleteBackendSession = async (_cli, ref) => {
      if (ref === "second" && offline) throw Error("offline");
      existing.delete(ref); // absent deletion also succeeds
    };
    const ids = [f.session.id, second.id];
    expect((await f.request("/sessions", "DELETE", { ids })).status).toBe(502);
    expect([...existing]).toEqual(["second"]);
    expect(getAgentLink(f.db, f.session.id)?.ref).toBe("first");
    offline = false;
    expect((await f.request("/sessions", "DELETE", { ids })).status).toBe(200);
    expect(existing.size).toBe(0);
    expect(getSession(f.db, f.session.id)).toBeNull(); expect(getSession(f.db, second.id)).toBeNull();
  } finally { f.close(); }
});


test("first turn injects context once; resumed turns and management use server chat cwd", async () => {
  const f = fixture();
  try {
    setSetting(f.db, "agent.cli", "opencode");
    let ref: string | null = null;
    const cwd = join(f.root, "chats", f.session.id);
    f.cli.resolveRef = async (_cli, _id, dir) => { expect(dir).toBe(cwd); return ref; };
    f.cli.backendSessionExists = async (_cli, _ref, dir) => { expect(dir).toBe(cwd); return true; };
    let turn = 0;
    f.cli.runCliAgent = async (_cli, prompt, _model, _timeout, _event, args, dir) => {
      expect(dir).toBe(cwd); expect(existsSync(cwd)).toBe(true);
      if (turn++ === 0) {
        expect(prompt).toContain("[Task]\ninitial question");
        expect(prompt).toContain(f.uuid);
        expect(args).toEqual(["--title", "coalesce-" + f.session.id]);
        ref = "backend";
      } else {
        expect(prompt).toBe("follow-up");
        expect(args).toEqual(["--session", "backend"]);
      }
      return "reply";
    };
    const path = `/sessions/${f.session.id}/messages`;
    expect((await f.request(path, "POST", { content: "initial question" })).status).toBe(200);
    expect((await f.request(path, "POST", { content: "follow-up" })).status).toBe(200);
    expect(turn).toBe(2);
    f.cli.deleteBackendSession = async (_cli, _ref, dir) => { expect(dir).toBe(cwd); };
    expect((await f.request("/sessions", "DELETE", { ids: [f.session.id] })).status).toBe(200);
  } finally { f.close(); }
});

test("recovered pending backend does not receive context a second time", async () => {
  const f = fixture();
  try {
    setAgentLink(f.db, f.session.id, "opencode", null);
    f.cli.resolveRef = async () => "recovered";
    f.cli.runCliAgent = async (_cli, prompt) => { expect(prompt).toBe("follow-up"); return "reply"; };
    expect((await f.request(`/sessions/${f.session.id}/messages`, "POST", { content: "follow-up" })).status).toBe(200);
  } finally { f.close(); }
});
