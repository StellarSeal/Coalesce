import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildMcpRegistrationEnv,
  getProviderConfigPath,
  inspectProviderRegistrations,
  MCP_PROVIDERS,
  registerMcpProvider,
} from "../src/mcp/register-lib";

describe("shared MCP provider registration", () => {
  test("refuses to persist raw Pterodactyl API keys", () => {
    expect(() =>
      buildMcpRegistrationEnv({ rawKeyCheck: "ptlc_abcdefghijklmnopqrstuvwxyz123456" })
    ).toThrow();
    expect(() =>
      buildMcpRegistrationEnv({ credRef: "ptlc_abcdefghijklmnopqrstuvwxyz123456" })
    ).toThrow();
    expect(() =>
      registerMcpProvider("claude", {
        homeDir: tmpdir(),
        env: { COALESCE_PTERO_KEY: "secret" },
      })
    ).toThrow();
  });

  test("registers all 5 providers idempotently in temp dirs and supports Win/macOS Goose paths", () => {
    const home = mkdtempSync(join(tmpdir(), "coalesce-mcpreg-"));
    const appData = join(home, "AppData", "Roaming");
    try {
      const env = buildMcpRegistrationEnv({
        dbPath: "C:/data/coalesce.db",
        credRef: "ptero/panel-a/client",
      });

      for (const provider of MCP_PROVIDERS) {
        const path1 = registerMcpProvider(provider, {
          homeDir: home,
          appDataDir: appData,
          platform: "win32",
          env,
          mcpCommand: ["C:/bin/coalesce-mcp.exe"],
        });
        const path2 = registerMcpProvider(provider, {
          homeDir: home,
          appDataDir: appData,
          platform: "win32",
          env,
          mcpCommand: ["C:/bin/coalesce-mcp.exe"],
        });
        expect(path1).toBe(path2);
        const content = readFileSync(path1, "utf8");
        expect(content).toContain("coalesce");
        expect(content).not.toContain("COALESCE_PTERO_KEY");
        expect(content).not.toContain("ptlc_");
      }

      // Codex idempotency: only one [mcp_servers.coalesce] header and enabled = true
      const codexRaw = readFileSync(getProviderConfigPath("codex", { homeDir: home }), "utf8");
      expect(codexRaw.match(/\[mcp_servers\.coalesce\]/g)).toHaveLength(1);
      expect(codexRaw).toContain("enabled = true");

      // OpenCode grants coalesce_* permission
      const ocRaw = JSON.parse(readFileSync(getProviderConfigPath("opencode", { homeDir: home }), "utf8"));
      expect(ocRaw.permission?.["coalesce_*"]).toBe("allow");

      // Antigravity writes ~/.gemini/config/mcp_config.json
      const agyPath = getProviderConfigPath("antigravity", { homeDir: home });
      expect(agyPath).toContain(".gemini");
      expect(agyPath).toContain("mcp_config.json");
      const agyRaw = JSON.parse(readFileSync(agyPath, "utf8"));
      expect(agyRaw.mcpServers?.coalesce?.command).toBe("C:/bin/coalesce-mcp.exe");

      // macOS Goose path check
      const macGoose = getProviderConfigPath("goose", { homeDir: home, platform: "darwin" });
      expect(macGoose).toContain("Library");
      expect(macGoose).toContain("Application Support");
      expect(macGoose).toContain("config.yaml");

      // Inspection reports all 6 registered
      const status = inspectProviderRegistrations({
        homeDir: home,
        appDataDir: appData,
        platform: "win32",
      });
      expect(status).toHaveLength(MCP_PROVIDERS.length);
      expect(status.every((s) => s.registered)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
