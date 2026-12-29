import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer, createSession, addMessage, listMessages } from "../src/db/queries";
import { compactSession, formatCompactionInput, historyToProviderMessages } from "../src/session";
import { ensureWorkspace } from "../src/workspace";
import type { createProvider } from "../src/agent/provider";
import type { PterodactylClient } from "../src/api/pterodactyl";

describe("compaction tail retention", () => {
  test("formatCompactionInput keeps both opening context and tail past 60k chars", () => {
    const head = "OPENING_GOAL_MARKER ";
    const middle = "M".repeat(70_000);
    const tail = " RECENT_ERROR_TAIL_MARKER";
    const bounded = formatCompactionInput(head + middle + tail);
    expect(bounded).toContain("OPENING_GOAL_MARKER");
    expect(bounded).toContain("RECENT_ERROR_TAIL_MARKER");
    expect(bounded).toContain("[... older middle messages omitted ...]");
    expect(bounded.length).toBeLessThanOrEqual(60_000);
  });

  test("auto compaction preserves recent user turn and tool-call pair verbatim", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-compact-"));
    const prevWs = process.env.COALESCE_WORKSPACES;
    process.env.COALESCE_WORKSPACES = join(dir, "workspaces");
    const db = initDb(join(dir, "test.db"));
    try {
      const uuid = "a1b2c3d4";
      upsertServer(db, {
        name: "Test",
        panelUrl: "https://panel.example.test",
        nodeId: 1,
        uuid,
        credentialsRef: "ptero/test/client",
      });
      const ws = ensureWorkspace(db, uuid);
      const session = createSession(db, uuid, "Long session");

      addMessage(db, session.id, "user", "OPENING_INTENT_MARKER investigate crash");
      addMessage(db, session.id, "assistant", "X".repeat(65_000));
      addMessage(db, session.id, "assistant", "RECENT_FINDING_MARKER before latest prompt");
      const latestUser = addMessage(db, session.id, "user", "LATEST_USER_TURN verify fix");
      const latestAsst = addMessage(
        db,
        session.id,
        "assistant",
        JSON.stringify({
          content: "",
          tool_calls: [{ id: "tc-keep", type: "function", function: { name: "read_logs", arguments: "{}" } }],
        })
      );
      const latestTool = addMessage(
        db,
        session.id,
        "tool",
        JSON.stringify({ tool_call_id: "tc-keep", content: "ok", ok: true })
      );

      let seenPrompt = "";
      const provider = {
        usage: () => undefined,
        async chat(messages: { content?: unknown }[]) {
          seenPrompt = String(messages[0]?.content ?? "");
          return { role: "assistant" as const, content: "Compacted summary. password=synthetic-credential", refusal: null };
        },
      } as unknown as ReturnType<typeof createProvider>;

      await compactSession(
        {
          db,
          provider,
          ctx: { client: {} as PterodactylClient, db, uuid, ws },
          sessionId: session.id,
        },
        false
      );

      expect(seenPrompt).toContain("OPENING_INTENT_MARKER");
      expect(seenPrompt).toContain("RECENT_FINDING_MARKER");
      expect(seenPrompt).not.toContain("LATEST_USER_TURN");

      const visibleIds = new Set(listMessages(db, session.id, true).map((m) => m.id));
      expect(visibleIds.has(latestUser.id)).toBe(true);
      expect(visibleIds.has(latestAsst.id)).toBe(true);
      expect(visibleIds.has(latestTool.id)).toBe(true);

      // Provider replay must place summary + ack BEFORE the retained turn and its tool pair.
      const replayed = historyToProviderMessages(db, session.id);
      expect(replayed.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "tool"]);
      expect(String(replayed[0].content)).toStartWith("# Conversation Summary\n\n");
      expect(String(replayed[0].content)).toContain("password=[redacted]");
      expect(String(replayed[1].content)).toStartWith("Your context was compacted.");
      expect(String(replayed[2].content)).toContain("LATEST_USER_TURN");

      // Second consecutive compaction must summarize prior summary BEFORE the retained turn.
      addMessage(db, session.id, "user", "SECOND_TURN_MARKER follow up");
      await compactSession(
        {
          db,
          provider,
          ctx: { client: {} as PterodactylClient, db, uuid, ws },
          sessionId: session.id,
        },
        false
      );
      expect(seenPrompt.indexOf("# Conversation Summary")).toBeGreaterThan(-1);
      expect(seenPrompt).not.toContain("synthetic-credential");
      expect(seenPrompt.indexOf("# Conversation Summary")).toBeLessThan(seenPrompt.indexOf("LATEST_USER_TURN"));
    } finally {
      db.close();
      if (prevWs === undefined) delete process.env.COALESCE_WORKSPACES;
      else process.env.COALESCE_WORKSPACES = prevWs;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
