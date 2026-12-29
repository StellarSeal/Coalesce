import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliStreamEvent } from "../src/agent/detect";
import { turnBoundary } from "../src/agent/boundary";
import { buildClaudeArgs, createClaudeHarnessAdapter, parseClaudeStreamLine } from "../src/harness/claude-adapter";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

describe("Claude Code harness adapter", () => {
  test("turnBoundary('claude') isolates host tools, embeds strict MCP config without raw key, and refuses when MCP missing", () => {
    const refused = turnBoundary("claude", {
      panelUrl: "https://panel.test",
      credentialsRef: "ptero/p1/client",
      mcpExe: null,
    });
    expect(refused.gated).toBe(false);
    expect(refused.refused).toBeTruthy();
    expect(refused.argv).toEqual([]);

    const bNormal = turnBoundary("claude", {
      panelUrl: "https://panel.test/",
      credentialsRef: "ptero/p1/client",
      dbPath: "C:/db/coalesce.db",
      mcpExe: "C:/bin/coalesce-mcp.exe",
      runId: "run-9",
      serverUuid: "srv-9",
      ipcUrl: "http://127.0.0.1:8787",
      turnToken: "tok-normal",
      planMode: false,
    });
    cleanups.push(() => bNormal.cleanup?.());
    expect(bNormal.gated).toBe(true);
    const normalAllowIdx = bNormal.argv.indexOf("--allowedTools");
    expect(normalAllowIdx).toBeGreaterThan(-1);
    expect(bNormal.argv[normalAllowIdx + 1]).toBe("mcp__coalesce__*");
    expect(bNormal.env.COALESCE_IPC_URL).toBe("http://127.0.0.1:8787");
    expect(bNormal.env.COALESCE_TURN_TOKEN).toBe("tok-normal");

    const b = turnBoundary("claude", {
      panelUrl: "https://panel.test/",
      credentialsRef: "ptero/p1/client",
      dbPath: "C:/db/coalesce.db",
      mcpExe: "C:/bin/coalesce-mcp.exe",
      runId: "run-9",
      serverUuid: "srv-9",
      ipcUrl: "http://127.0.0.1:8787",
      turnToken: "tok-plan",
      planMode: true,
    });
    expect(b.gated).toBe(true);
    expect(b.argv).toContain("--disallowedTools");
    expect(b.argv).toContain("Bash,Edit,Write,NotebookEdit");
    expect(b.argv).toContain("--allowedTools");
    const planAllow = b.argv[b.argv.indexOf("--allowedTools") + 1];
    expect(planAllow).toContain("mcp__coalesce__file_read");
    expect(planAllow).not.toContain("mcp__coalesce__file_write");
    expect(b.argv).toContain("--strict-mcp-config");
    expect(b.argv).toContain("--permission-mode");
    expect(b.argv).toContain("plan");
    expect(JSON.stringify(b)).not.toMatch(/ptlc_|PTERO_KEY/);
    const cfgIdx = b.argv.indexOf("--mcp-config") + 1;
    const cfgPath = b.argv[cfgIdx];
    cleanups.push(() => b.cleanup?.());
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    expect(cfg.mcpServers.coalesce.command).toBe("C:/bin/coalesce-mcp.exe");
    expect(cfg.mcpServers.coalesce.env.COALESCE_PANEL_URL).toBe("https://panel.test");
    expect(cfg.mcpServers.coalesce.env.COALESCE_PLAN_MODE).toBe("1");
    expect(cfg.mcpServers.coalesce.env.COALESCE_IPC_URL).toBe("http://127.0.0.1:8787");
    expect(cfg.mcpServers.coalesce.env.COALESCE_TURN_TOKEN).toBe("${COALESCE_TURN_TOKEN}");
    expect(readFileSync(cfgPath, "utf8")).not.toContain("tok-plan");
    expect(b.env.COALESCE_TURN_TOKEN).toBe("tok-plan");
  });

  test("parseClaudeStreamLine extracts thoughts, tool calls/results, text, sessionId, and resultText", () => {
    const p1 = parseClaudeStreamLine(
      JSON.stringify({
        type: "assistant",
        session_id: "cl-sess-1",
        message: {
          content: [
            { type: "thinking", thinking: "Inspecting logs" },
            { type: "tool_use", id: "tu-1", name: "mcp__coalesce__file_read", input: { path: "logs/latest.log" } },
            { type: "text", text: "Reading now..." },
          ],
        },
      })
    );
    expect(p1.sessionId).toBe("cl-sess-1");
    expect(p1.events).toHaveLength(3);
    expect(p1.events[0]).toEqual({ kind: "thought", text: "Inspecting logs" });
    expect(p1.events[1]).toMatchObject({ kind: "tool", name: "mcp__coalesce__file_read", callId: "tu-1" });
    expect(p1.events[2]).toEqual({ kind: "text", text: "Reading now..." });

    const p2 = parseClaudeStreamLine(
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false }] },
      })
    );
    expect(p2.events).toEqual([{ kind: "tool_result", name: "tool", ok: true, callId: "tu-1" }]);

    const p3 = parseClaudeStreamLine(JSON.stringify({ type: "result", session_id: "cl-sess-1", result: "Final answer" }));
    expect(p3.resultText).toBe("Final answer");
    expect(parseClaudeStreamLine("not json").events).toEqual([]);
  });

  test("buildClaudeArgs includes model and resume flags", () => {
    expect(buildClaudeArgs({ prompt: "hi", model: "sonnet", sessionRef: "cl-1" })).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "sonnet",
      "--resume",
      "cl-1",
    ]);
  });

  test("runTurn streams NDJSON events and resolves final reply and sessionRef", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-claude-"));
    const script = join(dir, "mock-claude.ts");
    writeFileSync(
      script,
      `
      const lines = [
        { type: "system", session_id: "cl-mock-7" },
        { type: "assistant", session_id: "cl-mock-7", message: { content: [
          { type: "thinking", thinking: "Checking TPS" },
          { type: "tool_use", id: "tu-9", name: "file_read", input: { path: "server.properties" } },
        ]}},
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-9", is_error: false }] }},
        { type: "assistant", message: { content: [{ type: "text", text: "All healthy." }] }},
        { type: "result", session_id: "cl-mock-7", result: "All healthy." },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
      `,
      "utf8"
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Wrap script invocation via a tiny adapter that passes ["run", script] ahead of buildClaudeArgs.
    const origExec = process.execPath;
    const bat = join(dir, "mock-claude.cmd");
    if (process.platform === "win32") {
      writeFileSync(bat, `@echo off\r\n"${origExec}" run "${script}"\r\n`, "utf8");
    }
    const adapter = createClaudeHarnessAdapter({
      resolveExecutable: () => (process.platform === "win32" ? bat : script),
    });
    const events: CliStreamEvent[] = [];
    const res = await adapter.runTurn!({
      prompt: "Check TPS",
      cwd: dir,
      onEvent: (ev) => events.push(ev),
    });
    expect(res.reply).toBe("All healthy.");
    expect(res.sessionRef).toBe("cl-mock-7");
    expect(events.some((e) => e.kind === "thought" && e.text === "Checking TPS")).toBe(true);
    expect(events.some((e) => e.kind === "tool_result" && e.name === "file_read" && e.ok === true)).toBe(true);
  });
});
