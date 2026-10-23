import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { initDb } from "../db/index";
import { createSession, addMessage, listMessages, deleteSessions, deleteServer, listSessions, upsertServer } from "../db/queries";
import { fetchFiles, slugify } from "../workspace/index";
import { runTool } from "./tools";
import { runToolLoop } from "./loop";
import { runSessionTurn } from "../session/index";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Baseline checks: remaining PASS results confirm current defects (FK disabled,
// orphan inserts accepted). Slug, console-gate, transcript-durability and
// turn-serialization tests assert fixed (desired) behavior.
test("workspace slugs stay unique per server uuid", () => {
 expect(slugify("12345678-abcd-1111")).not.toBe(slugify("12345678-abcd-2222"));
});
test("foreign keys are enforced: ghost inserts rejected, deletes cascade", () => {
 const db = initDb(":memory:");
 try {
  expect((db.query("PRAGMA foreign_keys").get() as any).foreign_keys).toBe(1);
  expect(() => createSession(db, "ghost-server")).toThrow(); // no server row
  upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" });
  const s = createSession(db, "fake-server");
  addMessage(db, s.id, "user", "one");
  expect(() => addMessage(db, "ghost-session", "user", "x")).toThrow();
  expect(deleteSessions(db, [s.id])).toBe(2); // counts messages plus sessions
  expect(() => addMessage(db, s.id, "assistant", "late reply")).toThrow(); // session gone
  expect(deleteServer(db, "fake-server")).toBe(true); // cascades remaining children
  expect(listSessions(db, "fake-server")).toHaveLength(0);
 } finally { db.close(); }
});
test("reopen cleans orphaned rows from the FK-off era", () => {
 const file = join(tmpdir(), `coalesce-orphan-${Date.now()}.db`);
 const db = initDb(file);
 upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" });
 const s = createSession(db, "fake-server");
 addMessage(db, s.id, "user", "x");
 db.close();
 const raw = new Database(file); // legacy writer without enforcement
 raw.exec("PRAGMA foreign_keys = OFF;");
 raw.query("DELETE FROM chat_sessions").run();
 raw.close();
 const reopened = initDb(file);
 try {
  expect((reopened.query("SELECT COUNT(*) AS n FROM chat_messages").get() as any).n).toBe(0);
 } finally { reopened.close(); rmSync(file, { force: true }); }
});
test("console command requires destructive confirmation", async () => {
 let calls = 0;
 const client = { sendCommand: async () => { calls++; } };
 const unconfirmed = { uuid: "fake-server", confirmDestructive: false, client } as any;
 expect((await runTool("send_command", { command: "stop" }, unconfirmed)).content).toBe(
  "BLOCKED: destructive operation requires task.confirmDestructive=true from the operator."
 );
 expect(calls).toBe(0);
 const confirmed = { uuid: "fake-server", confirmDestructive: true, client } as any;
 expect((await runTool("send_command", { command: "stop" }, confirmed)).content).toBe("sent: stop");
 expect(calls).toBe(1);
});
test("malformed tool arguments are rejected without dispatch", async () => {
 let requests = 0; let received: string | undefined;
 const provider = {chat: async () => ++requests === 1 ? {role:"assistant",content:null,tool_calls:[{id:"fake-call",function:{name:"read_file",arguments:"{"}}]} : {role:"assistant",content:"done"}} as any;
 const ctx = {uuid:"fake-server",confirmDestructive:false,client:{readFile:async (_uuid: string, path: string) => {received=path;}}} as any;
 const { newMessages } = await runToolLoop(provider, ctx, [{role:"user",content:"fake"}]);
 expect(received).toBeUndefined(); // the tool was never invoked
 const toolMsg = newMessages.find((m) => m.role === "tool") as { ok?: boolean; content?: string; tool_call_id?: string };
 expect(toolMsg.ok).toBe(false);
 expect(toolMsg.content).toContain("malformed");
 expect(toolMsg.tool_call_id).toBe("fake-call");
});
test("tool transcript survives a later provider failure", async () => {
 const db = initDb(":memory:"); const root=mkdtempSync(join(tmpdir(),"coalesce-baseline-"));
 let executed=0; let requests=0;
 try {
  const docsDir=join(root,"docs"); mkdirSync(docsDir);
   upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" });;
  const s=createSession(db,"fake-server");
  const provider={chat:async () => {
   if (++requests===1) return {role:"assistant",content:null,tool_calls:[{id:"fake-call",function:{name:"read_file",arguments:JSON.stringify({path:"server.properties"})}}]};
   throw new Error("mock provider failure");
  }} as any;
  const ctx={uuid:"fake-server",confirmDestructive:false,client:{readFile:async () => {executed++; return "fake contents";}},ws:{root,docsDir,filesDir:join(root,"files"),setupFile:join(root,"absent.json")}} as any;
  await expect(runSessionTurn({db,provider,ctx,sessionId:s.id},"fixture")).rejects.toThrow("mock provider failure");
  expect(executed).toBe(1);
  expect(listMessages(db,s.id).map(m=>m.role)).toEqual(["user","assistant","tool"]);
 } finally {db.close();rmSync(root,{recursive:true,force:true});}
});

test("same-session turns are serialized with conflict rejection", async () => {
 const db=initDb(":memory:"); const root=mkdtempSync(join(tmpdir(),"coalesce-concurrency-"));
 let release!: () => void;
 const barrier=new Promise<void>(resolve => {release=resolve;});
 try {
  const docsDir=join(root,"docs");mkdirSync(docsDir);
   upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" });;
  const session=createSession(db,"fake-server");
  const provider={chat:async () => {await barrier;return {role:"assistant",content:"fixture reply"};}} as any;
  const ctx={uuid:"fake-server",ws:{root,docsDir,filesDir:join(root,"files"),setupFile:join(root,"absent.json")}} as any;
  const deps={db,provider,ctx,sessionId:session.id};
  const first=runSessionTurn(deps,"first");
  await expect(runSessionTurn(deps,"second")).rejects.toThrow("active turn");
  release();
  await first;
 } finally {db.close();rmSync(root,{recursive:true,force:true});}
});

test("cached writes cannot escape the files dir via symlink", async () => {
 const root=mkdtempSync(join(tmpdir(),"coalesce-path-"));
 try {
  const filesDir=join(root,"files");const outside=join(root,"outside");
  mkdirSync(filesDir);mkdirSync(outside);
  symlinkSync(outside,join(filesDir,"redirect"),process.platform==="win32"?"junction":"dir");
  const ws={root,filesDir,docsDir:join(root,"docs"),setupFile:join(root,"setup.json")};
  const fakeClient={readFile:async () => "fake remote contents"} as any;
  const written=await fetchFiles(fakeClient,"fake-server",ws,["redirect/probe.txt"]);
  expect(written).toHaveLength(0); // skipped by the containment guard
  expect(existsSync(join(outside,"probe.txt"))).toBe(false);
 } finally {rmSync(root,{recursive:true,force:true});}
});
