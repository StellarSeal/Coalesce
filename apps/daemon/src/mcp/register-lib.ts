// Shared, testable MCP registration primitives for external harnesses.
// Supports: claude, codex, opencode, goose (Windows/macOS/Linux), crush.
// Security rule: NEVER write raw ptlc_/ptla_ keys into external provider configs.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { databasePath } from "../paths";

export type McpProvider = "claude" | "codex" | "opencode" | "goose" | "crush" | "antigravity";

export const MCP_PROVIDERS: McpProvider[] = ["claude", "codex", "opencode", "goose", "crush", "antigravity"];

const SERVER_NAME = "coalesce";

export interface RegisterPathsOptions {
  homeDir?: string;
  appDataDir?: string;
  platform?: NodeJS.Platform;
  cwd?: string;
  project?: boolean;
}

export interface RegisterOptions extends RegisterPathsOptions {
  mcpCommand?: string[];
  env: Record<string, string>;
}

export interface ProviderRegistrationStatus {
  provider: McpProvider;
  configPath: string;
  exists: boolean;
  registered: boolean;
}

/** Resolve the default compiled MCP sidecar or bun+source fallback command. */
export function resolveDefaultMcpCommand(): string[] {
  const serverPath = join(import.meta.dir, "server.ts").replace(/\\/g, "/");
  const repoRoot = resolve(import.meta.dir, "../../../..").replace(/\\/g, "/");
  const triple =
    process.platform === "darwin"
      ? "coalesce-mcp-aarch64-apple-darwin"
      : "coalesce-mcp-x86_64-pc-windows-msvc.exe";
  const mcpExe = [
    join(dirname(process.execPath), process.platform === "win32" ? "coalesce-mcp.exe" : "coalesce-mcp"),
    join(import.meta.dir, "..", "..", "..", "..", "..", "src-tauri", "binaries", triple),
    join(repoRoot, "apps", "desktop", "src-tauri", "binaries", triple),
  ].find((p) => existsSync(p));
  return mcpExe ? [mcpExe.replace(/\\/g, "/")] : ["bun", "run", serverPath];
}

/** Build a secret-free MCP env block referencing the local DB (and optional scoped panel/credRef). */
export function buildMcpRegistrationEnv(input: {
  dbPath?: string;
  panelUrl?: string;
  credRef?: string;
  allowDestructive?: boolean;
  rawKeyCheck?: string;
} = {}): Record<string, string> {
  if (input.rawKeyCheck && /ptl[ac]_/i.test(input.rawKeyCheck)) {
    throw new Error("refusing to write raw Pterodactyl API key into external MCP config; use credRef or DB-backed multi-panel mode");
  }
  const env: Record<string, string> = {
    COALESCE_DB_PATH: input.dbPath ?? databasePath(),
  };
  if (input.panelUrl?.trim()) {
    env.COALESCE_PANEL_URL = input.panelUrl.trim().replace(/\/+$/, "");
  }
  if (input.credRef?.trim()) {
    if (/ptl[ac]_/i.test(input.credRef)) {
      throw new Error("credRef must be a credential store reference, not a raw Pterodactyl API key");
    }
    env.COALESCE_CRED_REF = input.credRef.trim();
  }
  if (input.allowDestructive === true) {
    env.COALESCE_MCP_ALLOW_DESTRUCTIVE = "1";
  }
  for (const [k, v] of Object.entries(env)) {
    if (k === "COALESCE_PTERO_KEY" || /ptl[ac]_[A-Za-z0-9]{16,}/i.test(v)) {
      throw new Error("refusing to persist raw API key in external MCP config");
    }
  }
  return env;
}

function resolveHome(opts: RegisterPathsOptions): string {
  return opts.homeDir ?? process.env.USERPROFILE ?? process.env.HOME ?? "";
}

export function getProviderConfigPath(provider: McpProvider, opts: RegisterPathsOptions = {}): string {
  const home = resolveHome(opts);
  const platform = opts.platform ?? process.platform;
  const cwd = opts.cwd ?? process.cwd();
  switch (provider) {
    case "claude":
      return opts.project ? join(cwd, ".mcp.json") : join(home, ".claude.json");
    case "codex":
      return join(home, ".codex", "config.toml");
    case "opencode":
      return opts.project
        ? join(cwd, "opencode.json")
        : join(home, ".config", "opencode", "opencode.json");
    case "crush":
      return join(home, ".config", "crush", "crushrc");
    case "antigravity":
      return join(home, ".gemini", "config", "mcp_config.json");
    case "goose": {
      if (platform === "win32") {
        const appData = opts.appDataDir ?? process.env.APPDATA ?? join(home, "AppData", "Roaming");
        return join(appData, "Block", "goose", "config", "config.yaml");
      }
      if (platform === "darwin") {
        return join(home, "Library", "Application Support", "Block", "goose", "config", "config.yaml");
      }
      return join(home, ".config", "goose", "config.yaml");
    }
  }
}

function assertNoPlaintextKeys(env: Record<string, string>): void {
  if ("COALESCE_PTERO_KEY" in env) {
    throw new Error("refusing to write COALESCE_PTERO_KEY into external MCP config");
  }
  for (const val of Object.values(env)) {
    if (/ptl[ac]_[A-Za-z0-9]{16,}/i.test(val)) {
      throw new Error("refusing to write raw Pterodactyl token into external MCP config");
    }
  }
}

function readJsonObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`${file} is not valid JSON — merge the coalesce MCP entry manually`);
  }
}

function registerClaude(opts: RegisterOptions): string {
  const file = getProviderConfigPath("claude", opts);
  const cmd = opts.mcpCommand ?? resolveDefaultMcpCommand();
  const cfg = readJsonObject(file);
  const mcpServers = (cfg.mcpServers ?? {}) as Record<string, unknown>;
  mcpServers[SERVER_NAME] = {
    command: cmd[0],
    args: cmd.slice(1),
    env: opts.env,
  };
  cfg.mcpServers = mcpServers;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return file;
}

function tomlEscape(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function registerCodex(opts: RegisterOptions): string {
  const file = getProviderConfigPath("codex", opts);
  const cmd = opts.mcpCommand ?? resolveDefaultMcpCommand();
  const argsToml = cmd.slice(1).map((a) => `"${tomlEscape(a)}"`).join(", ");
  const envEntries = Object.entries(opts.env)
    .map(([k, v]) => `${k} = "${tomlEscape(v)}"`)
    .join("\n");
  const block = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = "${tomlEscape(cmd[0])}"`,
    `args = [${argsToml}]`,
    `enabled = true`,
    "",
    `[mcp_servers.${SERVER_NAME}.env]`,
    envEntries,
  ].join("\n");

  let content = existsSync(file) ? readFileSync(file, "utf8") : "";
  // Remove any previous [mcp_servers.coalesce] and [mcp_servers.coalesce.env] sections cleanly.
  content = content
    .replace(/\r?\n?\[mcp_servers\.coalesce(?:\.env)?\][\s\S]*?(?=\r?\n\[|$)/g, "")
    .trimEnd();
  content = (content ? content + "\n\n" : "") + block + "\n";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
  return file;
}

function registerOpencode(opts: RegisterOptions): string {
  const file = getProviderConfigPath("opencode", opts);
  const cmd = opts.mcpCommand ?? resolveDefaultMcpCommand();
  const cfg = readJsonObject(file);
  const mcp = (cfg.mcp ?? {}) as Record<string, unknown>;
  mcp[SERVER_NAME] = { type: "local", command: cmd, environment: opts.env, enabled: true };
  cfg.mcp = mcp;
  const permission = (cfg.permission ?? {}) as Record<string, unknown>;
  permission["coalesce_*"] = "allow";
  cfg.permission = permission;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return file;
}

function registerCrush(opts: RegisterOptions): string {
  const file = getProviderConfigPath("crush", opts);
  const cmd = opts.mcpCommand ?? resolveDefaultMcpCommand();
  const envFlags = Object.entries(opts.env).map(([k, v]) => `--env ${k} ${v}`).join(" ");
  const line = `mcp add ${SERVER_NAME} --type stdio --command ${cmd[0]} ${cmd
    .slice(1)
    .map((a) => `--args ${a}`)
    .join(" ")} ${envFlags}`.replace(/\s{2,}/g, " ");
  let content = existsSync(file) ? readFileSync(file, "utf8") : "";
  content = content
    .split(/\r?\n/)
    .filter((l) => !/^\s*mcp add coalesce\b/.test(l))
    .join("\n")
    .trimEnd();
  content = (content ? content + "\n" : "") + line + "\n";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
  return file;
}

function registerGoose(opts: RegisterOptions): string {
  const file = getProviderConfigPath("goose", opts);
  const cmd = opts.mcpCommand ?? resolveDefaultMcpCommand();
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    doc = (parseYaml(readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>;
  }
  const ext = (doc.extensions ?? {}) as Record<string, unknown>;
  ext[SERVER_NAME] = {
    name: SERVER_NAME,
    display_name: "Coalesce",
    type: "stdio",
    enabled: true,
    cmd: cmd[0],
    args: cmd.slice(1),
    envs: opts.env,
    timeout: 300,
  };
  doc.extensions = ext;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, stringifyYaml(doc), "utf8");
  return file;
}

function registerAntigravity(opts: RegisterOptions): string {
  const file = getProviderConfigPath("antigravity", opts);
  const cmd = opts.mcpCommand ?? resolveDefaultMcpCommand();
  const cfg = readJsonObject(file);
  const mcpServers = (cfg.mcpServers ?? {}) as Record<string, unknown>;
  mcpServers[SERVER_NAME] = {
    command: cmd[0],
    args: cmd.slice(1),
    env: opts.env,
  };
  cfg.mcpServers = mcpServers;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return file;
}

export function registerMcpProvider(provider: McpProvider, opts: RegisterOptions): string {
  assertNoPlaintextKeys(opts.env);
  switch (provider) {
    case "claude":
      return registerClaude(opts);
    case "codex":
      return registerCodex(opts);
    case "opencode":
      return registerOpencode(opts);
    case "crush":
      return registerCrush(opts);
    case "goose":
      return registerGoose(opts);
    case "antigravity":
      return registerAntigravity(opts);
  }
}

export function inspectProviderRegistrations(opts: RegisterPathsOptions = {}): ProviderRegistrationStatus[] {
  return MCP_PROVIDERS.map((provider) => {
    const configPath = getProviderConfigPath(provider, opts);
    const exists = existsSync(configPath);
    let registered = false;
    if (exists) {
      try {
        const raw = readFileSync(configPath, "utf8");
        switch (provider) {
          case "claude": {
            const cfg = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
            registered = Boolean(cfg.mcpServers?.[SERVER_NAME]);
            break;
          }
          case "opencode": {
            const cfg = JSON.parse(raw) as { mcp?: Record<string, unknown> };
            registered = Boolean(cfg.mcp?.[SERVER_NAME]);
            break;
          }
          case "codex":
            registered = /\[mcp_servers\.coalesce\]/.test(raw);
            break;
          case "crush":
            registered = /^\s*mcp add coalesce\b/m.test(raw);
            break;
          case "goose": {
            const doc = (parseYaml(raw) ?? {}) as { extensions?: Record<string, unknown> };
            registered = Boolean(doc.extensions?.[SERVER_NAME]);
            break;
          }
          case "antigravity": {
            const cfg = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
            registered = Boolean(cfg.mcpServers?.[SERVER_NAME]);
            break;
          }
        }
      } catch {
        registered = false;
      }
    }
    return { provider, configPath, exists, registered };
  });
}
