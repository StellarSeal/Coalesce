#!/usr/bin/env bun
import { databasePath } from "../paths";
// Register the Coalesce MCP server with agentic providers: OpenCode, Crush, goose.
//
// Usage: bun run src/mcp/register.ts [opencode|crush|goose|all] [--project]
//   --project  OpenCode config goes to repo root instead of user-global path.
//
// Formats verified 2026-10-21 (see .agents/docs/mcp-setup.md):
//   OpenCode: opencode.json → mcp.<name> { type: local, command: string[], environment, enabled }
//   Crush:    crushrc (bash) → `mcp add <name> --type stdio --command bun --args ... --env K V`
//   goose:    %APPDATA%\Block\goose\config\config.yaml → extensions.<name> { type: stdio, cmd, args, envs }

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const NAME = "coalesce";
const serverPath = join(import.meta.dir, "server.ts").replace(/\\/g, "/");
const repoRoot = resolve(import.meta.dir, "../../../..").replace(/\\/g, "/");

/** Compiled MCP sidecar (installed apps): prefer over bun+source when present. */
const triple = process.platform === "darwin" ? "coalesce-mcp-aarch64-apple-darwin" : "coalesce-mcp-x86_64-pc-windows-msvc.exe";
const mcpExe = [
  join(dirname(process.execPath), process.platform === "win32" ? "coalesce-mcp.exe" : "coalesce-mcp"),
  // beside the daemon/app exe (installed layout)
  join(import.meta.dir, "..", "..", "..", "..", "..", "src-tauri", "binaries", triple),
  // dev build output (repo layout)
  join(repoRoot, "apps", "desktop", "src-tauri", "binaries", triple),
].find((p) => existsSync(p));

/** Command array for the CLI config: compiled exe or bun+source fallback. */
const mcpCommand: string[] = mcpExe
  ? [mcpExe.replace(/\\/g, "/")]
  : ["bun", "run", serverPath];

function buildEnv(): Record<string, string> {
  const e: Record<string, string> = {};
  const panel = process.env.COALESCE_PANEL_URL;
  if (!panel) throw new Error("COALESCE_PANEL_URL required");
  e.COALESCE_PANEL_URL = panel.replace(/\/+$/, "");
  if (process.env.COALESCE_PTERO_KEY) e.COALESCE_PTERO_KEY = process.env.COALESCE_PTERO_KEY;
  else if (process.env.COALESCE_CRED_REF) e.COALESCE_CRED_REF = process.env.COALESCE_CRED_REF;
  else throw new Error("COALESCE_PTERO_KEY or COALESCE_CRED_REF required");
  if (process.env.COALESCE_MCP_ALLOW_DESTRUCTIVE === "1") {
    e.COALESCE_MCP_ALLOW_DESTRUCTIVE = "1";
  }
  // Absolute db path — provider spawn cwd is unpredictable.
  // Installed apps anchor under %APPDATA%\coalesce (same as the daemon); dev
  // falls back to the repo root.
  e.COALESCE_DB_PATH = databasePath();
  return e;
}

function registerOpencode(env: Record<string, string>, project: boolean): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const file = project
    ? join(process.cwd(), "opencode.json")
    : join(home, ".config", "opencode", "opencode.json");
  let cfg: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      cfg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      throw new Error(
        `${file} is JSONC/unparseable — merge the mcp block manually (see .agents/docs/mcp-setup.md)`
      );
    }
  }
  const mcp = (cfg.mcp ?? {}) as Record<string, unknown>;
  mcp[NAME] = { type: "local", command: mcpCommand, environment: env, enabled: true };
  cfg.mcp = mcp;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  return file;
}

function registerCrush(env: Record<string, string>): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const file = join(home, ".config", "crush", "crushrc");
  const envFlags = Object.entries(env).map(([k, v]) => `--env ${k} ${v}`).join(" ");
  const line = `mcp add ${NAME} --type stdio --command ${mcpCommand[0]} ${mcpCommand.slice(1).map((a) => `--args ${a}`).join(" ")} ${envFlags}`;
  let content = existsSync(file) ? readFileSync(file, "utf8") : "";
  content = content
    .split("\n")
    .filter((l) => !/^\s*mcp add coalesce\b/.test(l)) // idempotent re-register
    .join("\n")
    .trimEnd();
  content = (content ? content + "\n" : "") + line + "\n";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function registerGoose(env: Record<string, string>): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
  const file = join(appData, "Block", "goose", "config", "config.yaml");
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    doc = (parseYaml(readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>;
  }
  const ext = (doc.extensions ?? {}) as Record<string, unknown>;
  ext[NAME] = {
    name: NAME,
    display_name: "Coalesce",
    type: "stdio",
    enabled: true,
    cmd: mcpCommand[0],
    args: mcpCommand.slice(1),
    envs: env,
    timeout: 300,
  };
  doc.extensions = ext;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, stringifyYaml(doc));
  return file;
}

const argv = process.argv.slice(2);
const project = argv.includes("--project");
const provider = (argv.find((a) => !a.startsWith("--")) ?? "all").toLowerCase();
if (!["all", "opencode", "crush", "goose"].includes(provider)) {
  throw new Error(`unknown provider: ${provider} (opencode | crush | goose | all)`);
}

const env = buildEnv();
const written: string[] = [];
if (provider === "all" || provider === "opencode") written.push(`opencode → ${registerOpencode(env, project)}`);
if (provider === "all" || provider === "crush") written.push(`crush → ${registerCrush(env)}`);
if (provider === "all" || provider === "goose") written.push(`goose → ${registerGoose(env)}`);
console.log(written.join("\n"));
