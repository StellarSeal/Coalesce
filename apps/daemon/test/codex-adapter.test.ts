import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliStreamEvent } from "../src/agent/detect";
import { turnBoundary } from "../src/agent/boundary";
import { buildCodexArgs, createCodexHarnessAdapter, parseCodexJsonLine } from "../src/harness/codex-adapter";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

describe("Codex CLI harness adapter", () => {
  test("turnBoundary('codex') configures read-only sandbox and MCP overrides without leaking raw panel key", () => {
    const b = turnBoundary("codex", {
      panelUrl: "https://panel.test/",
      credentialsRef: "ptero/p1/client",
      dbPath: "C:/db/coalesce.db",
      mcpExe: "C:/bin/coalesce-mcp.exe",
      runId: "r-codex",
      serverUuid: "u-codex",
      ipcUrl: "http://127.0.0.1:8787",
      turnToken: "tok-codex",
      planMode: true,
    });
    expect(b.gated).toBe(true);
    expect(b.argv.slice(0, 3)).toEqual(["--sandbox", "read-only", "--skip-git-repo-check"]);
    expect(b.argv).toContain('mcp_servers.coalesce.command="C:/bin/coalesce-mcp.exe"');
    expect(b.argv).toContain("mcp_servers.coalesce.enabled=true");
    expect(b.argv).toContain('approval_policy="never"');
    expect(b.env.COALESCE_PANEL_URL).toBe("https://panel.test");
    expect(b.env.COALESCE_PLAN_MODE).toBe("1");
    expect(b.env.COALESCE_TURN_TOKEN).toBe("tok-codex");
    expect(JSON.stringify(b)).not.toMatch(/ptlc_|PTERO_KEY/);

    const newArgs = buildCodexArgs({ prompt: "hi", model: "gpt-5", extraArgs: b.argv });
    expect(newArgs).toContain("-c");
    expect(newArgs).toContain("mcp_servers.coalesce.enabled=true");
    const resumeArgs = buildCodexArgs({ prompt: "follow-up", sessionRef: "thr-1", model: "gpt-5", extraArgs: b.argv });
    expect(resumeArgs).toContain("-c");
    expect(resumeArgs).toContain("mcp_servers.coalesce.enabled=true");
    expect(resumeArgs).not.toContain("--sandbox");
  });

  test("buildCodexArgs handles new vs resume sessions", () => {
    expect(buildCodexArgs({ prompt: "hi", model: "gpt-5" })).toEqual([
      "exec",
      "--json",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-m",
      "gpt-5",
      "-",
    ]);
    expect(buildCodexArgs({ prompt: "follow-up", sessionRef: "thread-99", model: "gpt-5" })).toEqual([
      "exec",
      "resume",
      "thread-99",
      "--json",
      "--skip-git-repo-check",
      "-m",
      "gpt-5",
      "-",
    ]);
  });

  test("parseCodexJsonLine extracts threadId, reasoning, mcp_tool_call, and agent_message", () => {
    expect(parseCodexJsonLine(JSON.stringify({ type: "thread.started", thread_id: "thr-1" })).threadId).toBe("thr-1");
    expect(
      parseCodexJsonLine(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "Checking" } })).events
    ).toEqual([{ kind: "thought", text: "Checking" }]);
    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: "item.started",
          item: { type: "mcp_tool_call", id: "m1", tool: "file_read", arguments: { path: "a.yml" } },
        })
      ).events[0]
    ).toMatchObject({ kind: "tool", name: "file_read", callId: "m1" });
    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: "item.completed",
          item: { type: "mcp_tool_call", id: "m1", tool: "file_read", status: "completed" },
        })
      ).events[0]
    ).toEqual({ kind: "tool_result", name: "file_read", ok: true, callId: "m1" });

    const done = parseCodexJsonLine(
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Server is online." } })
    );
    expect(done.finalText).toBe("Server is online.");
    expect(parseCodexJsonLine("not json").events).toEqual([]);
  });

  test("runTurn streams JSONL events and resolves reply and threadId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-codex-"));
    const script = join(dir, "mock-codex.ts");
    writeFileSync(
      script,
      `
      const lines = [
        { type: "thread.started", thread_id: "thr-mock-5" },
        { type: "item.completed", item: { type: "reasoning", text: "Reviewing logs" } },
        { type: "item.started", item: { type: "mcp_tool_call", id: "c1", tool: "file_read", arguments: { path: "latest.log" } } },
        { type: "item.completed", item: { type: "mcp_tool_call", id: "c1", tool: "file_read", status: "completed" } },
        { type: "item.completed", item: { type: "agent_message", text: "No errors found." } },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
      `,
      "utf8"
    );
    const origExec = process.execPath;
    const bat = join(dir, "mock-codex.cmd");
    if (process.platform === "win32") {
      writeFileSync(bat, `@echo off\r\n"${origExec}" run "${script}"\r\n`, "utf8");
    }
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const adapter = createCodexHarnessAdapter({
      resolveExecutable: () => (process.platform === "win32" ? bat : script),
    });
    const events: CliStreamEvent[] = [];
    const res = await adapter.runTurn!({
      prompt: "Review latest.log",
      cwd: dir,
      onEvent: (ev) => events.push(ev),
    });
    expect(res.reply).toBe("No errors found.");
    expect(res.sessionRef).toBe("thr-mock-5");
    expect(events.some((e) => e.kind === "thought" && e.text === "Reviewing logs")).toBe(true);
    expect(events.some((e) => e.kind === "tool_result" && e.name === "file_read" && e.ok === true)).toBe(true);
  });
});
