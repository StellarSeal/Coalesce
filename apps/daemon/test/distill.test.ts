import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb, type Db } from "../src/db";
import { upsertServer, createSession, addMessage, listMessages } from "../src/db/queries";
import { decryptField } from "../src/security/envelope";
import { distillNote, distillSession, redact, collectToolCalls } from "../src/session/distill";
import type { ChatMessage } from "@coalesce/shared";

// Windows will not delete a directory whose SQLite file is still open, so every
// handle has to be closed before cleanup.
const open: { db: Db; dir: string }[] = [];
function freshDb(): Db {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-distill-"));
  const db = initDb(join(dir, "test.db"));
  open.push({ db, dir });
  return db;
}
afterEach(() => {
  for (const { db, dir } of open.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Exactly the envelope packAssistant writes for an assistant turn. */
const envelope = (toolCalls: { name: string }[], text: string | null = null) => ({
  text,
  tool_calls: toolCalls.map((c, i) => ({ id: `c${i}`, type: "function", function: { name: c.name, arguments: "{}" } })),
});

const row = (role: "user" | "assistant" | "tool", content: string): ChatMessage => ({
  id: 0,
  sessionId: "s",
  role,
  content,
  agentVisible: true,
  createdAt: "2026-10-29T00:00:00Z",
});

const toolResult = (ok: boolean, id = "c0") => JSON.stringify({ tool_call_id: id, content: "x", ok });

describe("redact", () => {
  test("masks bearer tokens, key=value secrets, and panel keys", () => {
    const text = [
      "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456'",
      "api_key=supersecretvalue",
      "password: hunter2hunter2",
      "ptlc_ABCDEFGHIJKLMNOPQRSTUVWX",
    ].join("\n");
    const out = redact(text);
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(out).not.toContain("supersecretvalue");
    expect(out).not.toContain("hunter2hunter2");
    expect(out).not.toContain("ptlc_ABCDEFGHIJKLMNOPQRSTUVWX");
    expect(out).toContain("[redacted]");
  });

  test("leaves ordinary operational prose intact", () => {
    const text = "Restarted the server and reloaded LuckPerms; the crash loop stopped.";
    expect(redact(text)).toBe(text);
  });
});

describe("collectToolCalls", () => {
  test("pairs each assistant call with its following result", () => {
    const messages = [
      row("user", "fix the crash loop"),
      row("assistant", JSON.stringify(envelope([{ name: "read_logs" }, { name: "write_file" }]))),
      row("tool", toolResult(true, "c0")),
      row("tool", toolResult(false, "c1")),
    ];
    expect(collectToolCalls(messages)).toEqual([
      { name: "read_logs", ok: true },
      { name: "write_file", ok: false },
    ]);
  });

  test("plain assistant prose is not mistaken for a tool call", () => {
    const messages = [row("assistant", "Here is what I found."), row("tool", toolResult(true))];
    expect(collectToolCalls(messages)).toEqual([]);
  });

  test("a malformed result envelope counts as success, not failure", () => {
    const messages = [row("assistant", JSON.stringify(envelope([{ name: "read_logs" }]))), row("tool", "raw text")];
    expect(collectToolCalls(messages)).toEqual([{ name: "read_logs", ok: true }]);
  });
});

describe("distillNote", () => {
  test("records the operator intent and the change that was applied", () => {
    const messages = [
      row("user", "The server keeps crashing after the LuckPerms reload"),
      row("assistant", JSON.stringify(envelope([{ name: "read_logs" }, { name: "write_file" }]))),
      row("tool", toolResult(true, "c0")),
      row("tool", toolResult(true, "c1")),
    ];
    const note = distillNote(messages, "succeeded");
    expect(note).not.toBeNull();
    expect(note!.changed).toBe(true);
    expect(note!.content).toContain("LuckPerms reload");
    expect(note!.content).toContain("Server changes applied (unverified: nothing was read after the change): write_file");
    expect(note!.content).toContain("Inspected with: read_logs");
  });

  test("a change followed by a read is not labelled unverified", () => {
    const messages = [
      row("user", "please update the motd config file"),
      row("assistant", JSON.stringify(envelope([{ name: "write_file" }]))),
      row("tool", toolResult(true)),
      row("assistant", JSON.stringify(envelope([{ name: "read_file" }]))),
      row("tool", toolResult(true)),
    ];
    const note = distillNote(messages, "succeeded");
    expect(note!.content).toContain("Server changes applied: write_file");
    expect(note!.content).not.toContain("unverified");
  });

  test("an attempted but unconfirmed change says so explicitly", () => {
    // The dangerous failure mode: a later session reads this as "already fixed".
    const messages = [
      row("user", "please update the motd config file"),
      row("assistant", JSON.stringify(envelope([{ name: "write_file" }]))),
      row("tool", toolResult(false)),
    ];
    const note = distillNote(messages, "succeeded");
    expect(note).not.toBeNull();
    expect(note!.changed).toBe(false);
    expect(note!.content).toContain("No change was confirmed as applied.");
    expect(note!.content).toContain("Calls that failed: write_file");
  });

  test("a pure question with no tool use is not worth remembering", () => {
    const messages = [row("user", "what is the server tick rate?"), row("assistant", "It is 20.")];
    expect(distillNote(messages, "succeeded")).toBeNull();
  });

  test("an investigation keeps its findings even with no change", () => {
    const messages = [
      row("user", "why is the TPS low on this server?"),
      row("assistant", JSON.stringify(envelope([{ name: "read_logs" }]))),
      row("tool", toolResult(true)),
    ];
    const note = distillNote(messages, "succeeded");
    expect(note!.changed).toBe(false);
    expect(note!.content).toContain("Inspected with: read_logs");
  });

  test("a trivial instruction is skipped", () => {
    const messages = [
      row("user", "hi"),
      row("assistant", JSON.stringify(envelope([{ name: "read_logs" }]))),
      row("tool", toolResult(true)),
    ];
    expect(distillNote(messages, "succeeded")).toBeNull();
  });

  test("skips the injected compaction summary when picking intent", () => {
    const messages = [
      row("user", "# Conversation Summary\n\nlots of old context"),
      row("user", "now fix the plugin version mismatch"),
      row("assistant", JSON.stringify(envelope([{ name: "write_file" }]))),
      row("tool", toolResult(true)),
    ];
    expect(distillNote(messages, "succeeded")!.content).toContain("plugin version mismatch");
  });

  test("redacts a secret that appeared in the operator's request", () => {
    const messages = [
      row("user", "the api_key=supersecretvalue is rejected by the panel"),
      row("assistant", JSON.stringify(envelope([{ name: "read_logs" }]))),
      row("tool", toolResult(true)),
    ];
    const note = distillNote(messages, "succeeded");
    expect(note!.content).not.toContain("supersecretvalue");
  });
});

describe("distillSession persistence", () => {
  test("writes a memory and an execution log for a real turn", () => {
    const db = freshDb();
    upsertServer(db, { name: "MC", panelUrl: "https://p.example", uuid: "uuid-1", credentialsRef: "k" });
    const session = createSession(db, "uuid-1", "Crash loop");
    addMessage(db, session.id, "user", "The server keeps crash looping on startup");
    addMessage(db, session.id, "assistant", JSON.stringify(envelope([{ name: "read_logs" }, { name: "write_file" }])));
    addMessage(db, session.id, "tool", toolResult(true, "c0"));
    addMessage(db, session.id, "tool", toolResult(true, "c1"));

    const note = distillSession({ db, sessionId: session.id, outcome: "succeeded" });
    expect(note).not.toBeNull();

    const memories = db.query("SELECT kind, content FROM server_memories").all() as { kind: string; content: string }[];
    expect(memories).toHaveLength(1);
    expect(memories[0].kind).toBe("session");
    expect(memories[0].content.startsWith("enc:v1:")).toBe(true);
    expect(decryptField(memories[0].content, "server_memories.content")).toContain("crash looping");

    const logs = db.query("SELECT task, status FROM execution_logs").all() as { task: string; status: string }[];
    expect(logs).toHaveLength(1);
    expect(logs[0].task.startsWith("enc:v1:")).toBe(true);
    expect(decryptField(logs[0].task, "execution_logs.task")).toBe("chat: Crash loop");
    expect(logs[0].status).toBe("success");
  });

  test("writes nothing for a turn with nothing to remember", () => {
    const db = freshDb();
    upsertServer(db, { name: "MC", panelUrl: "https://p.example", uuid: "uuid-2", credentialsRef: "k" });
    const session = createSession(db, "uuid-2", "Chit chat");
    addMessage(db, session.id, "user", "hello there friend");
    addMessage(db, session.id, "assistant", "Hi!");

    expect(distillSession({ db, sessionId: session.id, outcome: "succeeded" })).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM server_memories").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM execution_logs").get()).toEqual({ n: 0 });
  });

  test("a stopped turn still distils the work that was done", () => {
    const db = freshDb();
    upsertServer(db, { name: "MC", panelUrl: "https://p.example", uuid: "uuid-3", credentialsRef: "k" });
    const session = createSession(db, "uuid-3", "Interrupted fix");
    addMessage(db, session.id, "user", "apply the new paper config and reload");
    addMessage(db, session.id, "assistant", JSON.stringify(envelope([{ name: "write_file" }])));
    addMessage(db, session.id, "tool", toolResult(true));
    // Stop pressed before the reply: the applied write is still worth keeping.
    addMessage(db, session.id, "assistant", JSON.stringify({ text: "(stopped by operator)", tool_calls: [] }));

    const note = distillSession({ db, sessionId: session.id, outcome: "interrupted" });
    expect(note).not.toBeNull();
    expect(note!.content).toContain("Outcome: interrupted");
    expect(note!.content).toContain("write_file");
  });

  test("compacted (invisible) history is not used to build the note", () => {
    const db = freshDb();
    upsertServer(db, { name: "MC", panelUrl: "https://p.example", uuid: "uuid-4", credentialsRef: "k" });
    const session = createSession(db, "uuid-4", "After compact");
    const old = addMessage(db, session.id, "user", "an old request that was compacted away");
    db.query("UPDATE chat_messages SET agent_visible = 0 WHERE id = ?").run(old.id);
    addMessage(db, session.id, "user", "a fresh request about the whitelist file");
    addMessage(db, session.id, "assistant", JSON.stringify(envelope([{ name: "read_file" }])));
    addMessage(db, session.id, "tool", toolResult(true));

    const note = distillSession({ db, sessionId: session.id, outcome: "succeeded" });
    expect(note!.content).toContain("whitelist file");
    expect(note!.content).not.toContain("compacted away");
    // Sanity: the durable rows are still there, just not visible.
    expect(listMessages(db, session.id).length).toBe(4);
  });

  test("a missing session is a no-op, not a crash", () => {
    const db = freshDb();
    expect(distillSession({ db, sessionId: "does-not-exist", outcome: "succeeded" })).toBeNull();
  });
});
