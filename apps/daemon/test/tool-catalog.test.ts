import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOLS, toolCatalog, destructiveToolNames } from "../src/agent/tools";
import { MCP_TOOLS, parseMcpRegistry, renderCatalog } from "../src/agent/mcp-catalog";
import { buildCliContextPrefix, absentNativeTools } from "../src/agent/policy";
import { turnBoundary, windowsShortPath } from "../src/agent/boundary";

describe("native tool catalog", () => {
  test("lists every registered tool exactly once", () => {
    const catalog = toolCatalog();
    for (const t of TOOLS) {
      const name = String(t.schema.function.name);
      expect(catalog.split(`- ${name}`).length - 1).toBe(1);
    }
  });

  test("marks destructive tools as needing approval", () => {
    const catalog = toolCatalog();
    for (const name of destructiveToolNames()) {
      const line = catalog.split("\n").find((l) => l.startsWith(`- ${name}`))!;
      expect(line).toContain("[needs operator approval]");
    }
  });

  test("does not mark a read-only tool as destructive", () => {
    expect(destructiveToolNames()).not.toContain("read_logs");
    const line = toolCatalog().split("\n").find((l) => l.startsWith("- read_logs"))!;
    expect(line).not.toContain("approval");
  });
});

describe("MCP tool catalog", () => {
  const src = readFileSync(join(import.meta.dir, "../src/mcp/server.ts"), "utf8");

  test("the embedded list matches the server source (anti-drift)", () => {
    // The daemon ships compiled, so the list cannot be read at runtime. This
    // test is what keeps the copy honest — without it a new MCP tool would be
    // invisible to every CLI prompt.
    expect(parseMcpRegistry(src)).toEqual(MCP_TOOLS);
  });

  test("the parser sees every registration in the source", () => {
    // Guards the parser itself: a form it cannot read would silently shrink
    // both sides of the comparison above.
    const declared = [...src.matchAll(/^tool\(/gm)].length;
    expect(parseMcpRegistry(src).length).toBe(declared);
    expect(MCP_TOOLS.length).toBe(declared);
  });

  test("carries names and descriptions through", () => {
    const power = MCP_TOOLS.find((t) => t.name === "power");
    expect(power).toBeDefined();
    expect(power!.description.length).toBeGreaterThan(10);
  });

  test("marks guard()-gated tools destructive", () => {
    expect(MCP_TOOLS.find((t) => t.name === "power")!.destructive).toBe(true);
    expect(MCP_TOOLS.find((t) => t.name === "list_servers")!.destructive).toBe(false);
  });

  test("renders a block that names gated tools", () => {
    const block = renderCatalog();
    expect(block).toContain("power");
    expect(block).toContain("needs operator approval");
  });
});

describe("CLI context prefix", () => {
  const prefix = buildCliContextPrefix("uuid-123", { description: "Test server" });

  test("states the bound target and the reachable MCP tools", () => {
    expect(prefix).toContain("Bound server (Pterodactyl UUID): uuid-123");
    expect(prefix).toContain("Coalesce MCP tools reachable from this session:");
  });

  test("tells the CLI to use Coalesce's own record instead of ignoring it", () => {
    // The old wording ("local bookkeeping") read as "not your business", which
    // actively discouraged a CLI from reading memories or docs.
    expect(prefix).toContain("operating record for this server");
    expect(prefix).not.toContain("local bookkeeping");
  });
});

describe("CLI execution boundary", () => {
  const input = { panelUrl: "http://panel.test/", credentialsRef: "ptero/panel.test/client", dbPath: "C:/db/coalesce.db", runId: "run-1", serverUuid: "uuid-1" };

  test("goose is isolated to a named MCP-only extension without the panel key", () => {
    const b = turnBoundary("goose", { ...input, mcpExe: "C:/bin/coalesce-mcp.exe" });
    expect(b.gated).toBe(true);
    expect(b.mechanism).toBe("extension-isolation");
    expect(b.argv).toEqual(["--no-profile", "--with-extension", "coalesce:C:/bin/coalesce-mcp.exe"]);
    expect(b.env.COALESCE_CRED_REF).toBe("ptero/panel.test/client");
    expect(b.env.COALESCE_PANEL_URL).toBe("http://panel.test");
    expect(b.env.COALESCE_RUN_ID).toBe("run-1");
    expect(JSON.stringify(b)).not.toMatch(/PTERO_KEY|ptlc_/);
    expect(b.disclosure).not.toContain("no per-tool approval prompt");
  });

  test("goose without a usable MCP exe is refused, never run ungated", () => {
    const cases = [
      { ...input, mcpExe: null },
      { ...input, mcpExe: "C:/Program Files/x/coalesce-mcp.exe", shortPath: () => null },
      { ...input, mcpExe: "C:/Program Files/x/coalesce-mcp.exe", shortPath: () => "C:/Program Files/x/coalesce-mcp.exe" },
      { ...input, mcpExe: "C:/bin/coalesce-mcp.exe", credentialsRef: "" },
    ];
    for (const c of cases) {
      const b = turnBoundary("goose", c);
      expect(b.gated).toBe(false);
      expect(b.refused).toBeTruthy();
      expect(b.argv).toEqual([]);
      expect(b.env).toEqual({});
    }
  });

  test("goose uses the short alias for a spaced install path", () => {
    const b = turnBoundary("goose", { ...input, mcpExe: "C:/Program Files/Coalesce/coalesce-mcp.exe", shortPath: () => "C:/PROGRA~1/Coalesce/coalesce-mcp.exe" });
    expect(b.gated).toBe(true);
    expect(b.refused).toBeUndefined();
    expect(b.argv).toEqual(["--no-profile", "--with-extension", "coalesce:C:/PROGRA~1/Coalesce/coalesce-mcp.exe"]);
  });

  test("windowsShortPath resolves a real spaced path on Windows", () => {
    const alias = windowsShortPath(process.platform === "win32" ? process.env.ProgramFiles ?? "C:\\Program Files" : "/tmp");
    if (process.platform !== "win32") expect(alias).toBeNull();
    else if (alias !== null) expect(alias).not.toMatch(/\s/); // null only when 8.3 names are disabled
  });

  test("opencode denies host shell, edit and external directories per run", () => {
    const b = turnBoundary("opencode", input);
    expect(b.gated).toBe(true);
    expect(b.argv).not.toContain("--auto");
    expect(JSON.parse(b.env.OPENCODE_PERMISSION)).toEqual({
      bash: "deny",
      edit: "deny",
      external_directory: "deny",
      "coalesce_*": "allow",
    });
  });

  test("an unknown CLI is not presented as gated", () => {
    const b = turnBoundary("some-future-cli", input);
    expect(b.gated).toBe(false);
    expect(b.argv).toEqual([]);
    expect(b.disclosure.length).toBeGreaterThan(20);
  });

  test("claude and codex never expose COALESCE_TURN_TOKEN or credentialsRef in argv and clean up ephemeral config", () => {
    const appData = mkdtempSync(join(tmpdir(), "coalesce-boundary-"));
    const prevAppData = process.env.APPDATA;
    process.env.APPDATA = appData;
    try {
      const secretInput = {
        ...input,
        mcpExe: "C:/bin/coalesce-mcp.exe",
        ipcUrl: "http://127.0.0.1:8787",
        turnToken: "turn-secret-token-value-12345",
      };

      const claudeB = turnBoundary("claude", secretInput);
      expect(claudeB.gated).toBe(true);
      const idx = claudeB.argv.indexOf("--mcp-config");
      expect(idx).toBeGreaterThanOrEqual(0);
      const cfgFile = claudeB.argv[idx + 1]!;
      expect(existsSync(cfgFile)).toBe(true);
      expect(claudeB.argv.join(" ")).not.toContain(secretInput.turnToken);
      expect(claudeB.argv.join(" ")).not.toContain(secretInput.credentialsRef);
      expect(claudeB.argv.join(" ")).not.toContain(secretInput.ipcUrl);
      const parsedCfg = JSON.parse(readFileSync(cfgFile, "utf8")) as { mcpServers?: { coalesce?: { env?: Record<string, string> } } };
      expect(parsedCfg.mcpServers?.coalesce?.env?.COALESCE_TURN_TOKEN).toBe("${COALESCE_TURN_TOKEN}");
      expect(readFileSync(cfgFile, "utf8")).not.toContain(secretInput.turnToken);
      expect(claudeB.env.COALESCE_TURN_TOKEN).toBe(secretInput.turnToken);
      claudeB.cleanup?.();
      expect(existsSync(cfgFile)).toBe(false);

      const codexB = turnBoundary("codex", secretInput);
      expect(codexB.gated).toBe(true);
      expect(codexB.argv.join(" ")).toContain("mcp_servers.coalesce.env_vars=");
      expect(codexB.argv.join(" ")).not.toContain("mcp_servers.coalesce.env={");
      expect(codexB.argv.join(" ")).not.toContain(secretInput.turnToken);
      expect(codexB.argv.join(" ")).not.toContain(secretInput.credentialsRef);
      expect(codexB.env.COALESCE_TURN_TOKEN).toBe(secretInput.turnToken);

      for (const cliId of ["opencode", "goose", "antigravity"]) {
        const b = turnBoundary(cliId, secretInput);
        expect(b.argv.join(" ")).not.toContain(secretInput.turnToken);
        expect(b.argv.join(" ")).not.toContain(secretInput.credentialsRef);
      }
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prevAppData;
      rmSync(appData, { recursive: true, force: true });
    }
  });
});

describe("CLI prefix names tools a CLI lacks", () => {
  test("native-only tools are listed with MCP substitutes, computed from the registries", () => {
    const mcp = new Set(MCP_TOOLS.map((t) => t.name));
    const absent = absentNativeTools();
    expect(absent.length).toBeGreaterThan(0);
    for (const a of absent) {
      expect(mcp.has(a.name)).toBe(false);
      if (a.substitute) expect(mcp.has(a.substitute)).toBe(true);
    }
    expect(absent.find((a) => a.name === "write_file")?.substitute).toBe("file_write");
    const prefix = buildCliContextPrefix("uuid-1", {});
    expect(prefix).toContain("Not available to you");
    expect(prefix).toContain("write_file -> use file_write");
  });
});
