import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { createSession, getAgentLink, listMessages, setAgentLink, setSetting, upsertServer } from "../src/db/queries";
import { loadConfig } from "../src/config";
import { startIpcServer } from "../src/ipc/server";
import { backendName } from "../src/agent/cli-session";
import type { CliStreamEvent } from "../src/agent/detect";

test("a stale backend link restarts the backend conversation instead of 409", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-resend-"));
  process.env.COALESCE_WORKSPACES = join(dir, "ws");
  process.env.COALESCE_DEV_NO_AUTH = "1";
  const db = initDb(join(dir, "test.db"));
  let server: ReturnType<typeof startIpcServer> | null = null;
  try {
    upsertServer(db, { name: "test", panelUrl: "https://example.invalid", uuid: "test-uuid", credentialsRef: "unused" });
    const session = createSession(db, "test-uuid", "New chat");
    // A linked backend session that the backend no longer holds (failed first
    // turn, manual purge): the old route bricked this chat with a 409.
    setAgentLink(db, session.id, "goose", "coalesce-stale-gone", null);
    setSetting(db, "agent.cli", "goose");

    const seen: { prompt: string; args: string[] }[] = [];
    const cli = {
      resolveRef: async () => null,
      deleteBackendSession: async () => {},
      backendSessionExists: async () => false,
      runCliAgent: async (
        _cli: string,
        prompt: string,
        _model?: string,
        _timeout?: number,
        onEvent?: (ev: CliStreamEvent) => void,
        args: string[] = []
      ) => {
        seen.push({ prompt, args });
        onEvent?.({ kind: "thought", text: "checking the server first" });
        return "fresh backend reply";
      },
    };
    const config = loadConfig({ ...process.env, COALESCE_IPC_PORT: "19876" } as Record<string, string>);
    server = startIpcServer(config, { db, shutdown: () => {}, cli });

    const res = await fetch(`http://127.0.0.1:${config.ipcPort}/sessions/${session.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "status please" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data?: { reply?: string } };
    expect(body.data?.reply).toBe("fresh backend reply");

    // The dead link is dropped: fresh-start flags, not the stale resume ref.
    expect(getAgentLink(db, session.id)?.ref).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0].args).toContain("-n");
    expect(seen[0].args).toContain(backendName(session.id));
    expect(seen[0].prompt).toContain("[Task]");
    // The Coalesce transcript is canonical and survives the backend loss.
    const rows = listMessages(db, session.id);
    expect(rows.filter((m) => m.role === "user").map((m) => m.content)).toContain("status please");
    expect(rows.filter((m) => m.role === "assistant").map((m) => m.content)).toContain("fresh backend reply");
  } finally {
    await server?.stop(true);
    db.close();
    delete process.env.COALESCE_WORKSPACES;
    delete process.env.COALESCE_DEV_NO_AUTH;
    rmSync(dir, { recursive: true, force: true });
  }
});
