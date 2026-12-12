import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer, createSession, createRun, addMessage } from "../src/db/queries";
import { distillSession } from "../src/session/distill";
import { runSessionTurn } from "../src/session";
import { ensureWorkspace } from "../src/workspace";
import type { createProvider } from "../src/agent/provider";
import type { PterodactylClient } from "../src/api/pterodactyl";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-run-distill-"));
  const prevWs = process.env.COALESCE_WORKSPACES;
  process.env.COALESCE_WORKSPACES = join(dir, "workspaces");
  const db = initDb(join(dir, "test.db"));
  const uuid = "a1b2c3d4";
  upsertServer(db, {
    name: "Test",
    panelUrl: "https://panel.example.test",
    nodeId: 1,
    uuid,
    credentialsRef: "ptero/test/client",
  });
  const ws = ensureWorkspace(db, uuid);
  const session = createSession(db, uuid, "Multi-turn check");
  const cleanup = () => {
    db.close();
    if (prevWs === undefined) delete process.env.COALESCE_WORKSPACES;
    else process.env.COALESCE_WORKSPACES = prevWs;
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, ws, uuid, session, cleanup };
}

describe("run-scoped distillation and terminal states", () => {
  test("distillSession with runId excludes intent and mutations from earlier turns", () => {
    const { db, uuid, session, cleanup } = setup();
    try {
      const run1 = createRun(db, session.id, uuid);
      addMessage(db, session.id, "user", "Fix the broken spawn config file now", true, run1);
      addMessage(
        db,
        session.id,
        "assistant",
        JSON.stringify({
          content: "Updated spawn config.",
          tool_calls: [{ id: "tc-1", type: "function", function: { name: "write_file", arguments: "{}" } }],
        }),
        true,
        run1
      );
      addMessage(db, session.id, "tool", JSON.stringify({ tool_call_id: "tc-1", content: "wrote file", ok: true }), true, run1);

      const run2 = createRun(db, session.id, uuid);
      addMessage(db, session.id, "user", "Inspect latest server log for warnings", true, run2);
      addMessage(
        db,
        session.id,
        "assistant",
        JSON.stringify({
          content: "Checked logs.",
          tool_calls: [{ id: "tc-2", type: "function", function: { name: "read_logs", arguments: "{}" } }],
        }),
        true,
        run2
      );
      addMessage(db, session.id, "tool", JSON.stringify({ tool_call_id: "tc-2", content: "ok", ok: true }), true, run2);

      const note = distillSession({ db, sessionId: session.id, runId: run2, outcome: "succeeded" });
      expect(note).not.toBeNull();
      expect(note!.content).toContain("Inspect latest server log for warnings");
      expect(note!.content).toContain("read_logs");
      expect(note!.content).not.toContain("Fix the broken spawn config file now");
      expect(note!.content).not.toContain("write_file");
      expect(note!.changed).toBe(false);
      expect(note!.status).toBe("investigated");
    } finally {
      cleanup();
    }
  });

  test("runSessionTurn records chat_runs.state = 'interrupted' when tool iteration limit is hit", async () => {
    const { db, ws, uuid, session, cleanup } = setup();
    try {
      let n = 0;
      const provider = {
        usage: () => undefined,
        async chat() {
          n += 1;
          return {
            role: "assistant" as const,
            content: "",
            refusal: null,
            tool_calls: [
              {
                id: `tc-loop-${n}`,
                type: "function" as const,
                function: { name: "read_logs", arguments: JSON.stringify({ lines: 1 }) },
              },
            ],
          };
        },
      } as unknown as ReturnType<typeof createProvider>;
      const client = {
        readFile: async () => "log line\n",
      } as unknown as PterodactylClient;

      const res = await runSessionTurn(
        { db, provider, ctx: { client, db, uuid, ws }, sessionId: session.id },
        "Keep checking logs until you hit the iteration limit"
      );
      expect(res.reply).toContain("tool iteration limit reached");
      const run = db.query("SELECT state FROM chat_runs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1").get(session.id) as {
        state: string;
      };
      expect(run.state).toBe("interrupted");
    } finally {
      cleanup();
    }
  });
});
