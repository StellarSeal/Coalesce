import { dataDirectory, databasePath } from "../paths";
// CLI execution boundary (N2b/N2-R, operator chose Option B: keep CLI tools, gate them).
//
// A CLI agent brings host tools (shell, file edit). Coalesce's destructive gate
// covers only its own tools, so a CLI turn could act on the host machine while
// TARGET_POLICY merely *asks* it not to. This module builds a per-turn
// restriction that actually removes the host tools, verified on this machine:
//
//   goose 1.56   `--no-profile --with-extension 'coalesce:<exe>'` -> MCP-only goose
//                (no developer/shell extension). The `coalesce:` name prefix is
//                required. Panel URL / credential ref / db path ride in the child
//                env; the Pterodactyl key itself never does.
//   opencode 1.19 `OPENCODE_PERMISSION` per-run override denying bash, edit
//                (covers write) and external_directory removes those tools.
//
// A verified CLI whose gate cannot be built (MCP exe missing, unusable path) is
// refused, never run ungated and never faked as gated.

import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { MCP_TOOLS } from "./mcp-catalog";
import { PLAN_MODE_NOTICE } from "./policy";

export interface TurnBoundaryInput {
  panelUrl: string;
  credentialsRef: string;
  dbPath?: string;
  /** Override for tests; otherwise located on disk. */
  mcpExe?: string | null;
  /** Run identity forwarded to the MCP server for per-call approvals. */
  runId?: string;
  serverUuid?: string;
  /** Read-only turn: destructive Coalesce tools are refused for this turn. */
  planMode?: boolean;
  /** Per-turn approval IPC endpoint forwarded to the MCP sidecar. */
  ipcUrl?: string;
  /** Per-turn ephemeral approval grant token (never the IPC bearer token). */
  turnToken?: string;
  /** Override for tests; otherwise the Windows 8.3 short path. */
  shortPath?: (path: string) => string | null;
}

export interface TurnBoundary {
  /** True only when host tools were really removed for this turn. */
  gated: boolean;
  /** Set when the turn must not run at all: a verified CLI whose gate cannot be built. */
  refused?: string;
  mechanism: "extension-isolation" | "permission-deny" | "none";
  /** Argv placed after the CLI's stdin/model flags. */
  argv: string[];
  /** Env added to the child process (never carries the panel key). */
  env: Record<string, string>;
  /** Statement shipped to the model so it plans around the boundary. */
  disclosure: string;
  /** Optional cleanup hook removing temporary per-turn config files after child exit. */
  cleanup?: () => void;
}

const UNGATED =
  "Host shell and file tools are NOT restricted in this configuration. Before any destructive step (write, delete, restart, kill, console command), describe it and stop for operator confirmation. Never operate on the host machine.";

const GOOSE_GATED =
  "This turn runs with Coalesce tools only: there is no host shell or host file access. Destructive Coalesce tools may be blocked pending operator approval; describe the change and stop for confirmation if one is blocked.";

const OPENCODE_GATED =
  "Host shell and file-edit tools are disabled for this turn. Use the Coalesce tools for all server work. Destructive Coalesce tools may be blocked pending operator approval; describe the change and stop for confirmation if one is blocked.";

export const OPENCODE_DENY = { bash: "deny", edit: "deny", external_directory: "deny" } as const;

/** OpenCode names MCP tools coalesce_<tool>; per-run deny removes them (verified 2026-10-29). */
const opencodePlanDeny = (): Record<string, string> =>
  Object.fromEntries(MCP_TOOLS.filter((t) => t.destructive).map((t) => [`coalesce_${t.name}`, "deny"]));

export function defaultDbPath(): string {
  return databasePath();
}

/** Prefer the installed MCP sidecar so stale development overrides cannot bypass updates. */
export function findMcpExe(): string | null {
  const triple = process.platform === "darwin" ? "coalesce-mcp-aarch64-apple-darwin" : "coalesce-mcp-x86_64-pc-windows-msvc.exe";
  const candidates = [
    join(dirname(process.execPath), process.platform === "win32" ? "coalesce-mcp.exe" : "coalesce-mcp"),
    process.env.COALESCE_MCP_EXE,
    join(dirname(process.execPath), triple),
    join(import.meta.dir, "..", "..", "..", "desktop", "src-tauri", "binaries", triple),
  ];
  return candidates.find((p): p is string => !!p && existsSync(p)) ?? null;
}

const ungated = (planMode?: boolean): TurnBoundary => ({
  gated: false,
  mechanism: "none",
  argv: [],
  env: {},
  // Plan mode cannot be enforced here, so say it is advisory.
  disclosure: UNGATED + (planMode ? "\n" + PLAN_MODE_NOTICE + " (Advisory only: this CLI cannot be restricted.)" : ""),
});

const refused = (reason: string): TurnBoundary => ({ gated: false, refused: reason, mechanism: "none", argv: [], env: {}, disclosure: "" });

/** Windows 8.3 alias (`C:\PROGRA~1\...`) for a path; null off Windows or when unavailable. */
export function windowsShortPath(path: string): string | null {
  if (process.platform !== "win32") return null;
  try {
    const k32 = dlopen("kernel32.dll", {
      GetShortPathNameW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
    });
    try {
      const src = Buffer.from(path + "\0", "utf16le");
      const cap = 32768;
      const out = Buffer.alloc(cap * 2);
      const n = k32.symbols.GetShortPathNameW(ptr(src), ptr(out), cap) as number;
      return n > 0 && n < cap ? out.toString("utf16le", 0, n * 2) : null;
    } finally {
      k32.close();
    }
  } catch {
    return null;
  }
}

/** goose splits --with-extension on whitespace, so the exe path must contain none. */
function gooseSafeExe(exe: string, shortPath: (p: string) => string | null): string | null {
  if (!/\s/.test(exe)) return exe;
  const alias = shortPath(exe);
  return alias && !/\s/.test(alias) ? alias : null;
}

function tomlEscape(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function runConfigDir(): string {
  return join(dataDirectory(), "run");
}

/** Sweep orphaned ephemeral per-turn MCP config files left by crashed CLI runs. */
export function sweepStaleRunConfigs(maxAgeMs = 60 * 60 * 1000, dir = runConfigDir()): number {
  if (!existsSync(dir)) return 0;
  let removed = 0;
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/^mcp-.*\.json$/i.test(entry.name)) continue;
      const full = join(dir, entry.name);
      try {
        if (lstatSync(full).isSymbolicLink()) continue;
        if (statSync(full).mtimeMs < cutoff) {
          rmSync(full, { force: true });
          removed++;
        }
      } catch {
        // ignore transient file locks
      }
    }
  } catch {
    // ignore
  }
  return removed;
}

/** The only turn variables an ACP agent should pass to its MCP sidecar. */
export const MCP_ENV_KEYS = new Set([
  "COALESCE_PANEL_URL", "COALESCE_CRED_REF", "COALESCE_DB_PATH", "COALESCE_RUN_ID",
  "COALESCE_SERVER_UUID", "COALESCE_PLAN_MODE", "COALESCE_IPC_URL", "COALESCE_TURN_TOKEN",
]);

function buildMcpEnv(input: TurnBoundaryInput): Record<string, string> {
  const env: Record<string, string> = {};
  if (input.panelUrl && input.credentialsRef) {
    env.COALESCE_PANEL_URL = input.panelUrl.replace(/\/+$/, "");
    env.COALESCE_CRED_REF = input.credentialsRef;
    env.COALESCE_DB_PATH = input.dbPath ?? defaultDbPath();
  }
  if (input.runId) env.COALESCE_RUN_ID = input.runId;
  if (input.serverUuid) env.COALESCE_SERVER_UUID = input.serverUuid;
  if (input.planMode) env.COALESCE_PLAN_MODE = "1";
  if (input.ipcUrl) env.COALESCE_IPC_URL = input.ipcUrl;
  if (input.turnToken) env.COALESCE_TURN_TOKEN = input.turnToken;
  return env;
}

/** Per-turn boundary. Unknown CLIs come back ungated; a verified CLI whose gate cannot be built is refused. */
export function turnBoundary(cli: string, input: TurnBoundaryInput): TurnBoundary {
  const plan = input.planMode ? "\n" + PLAN_MODE_NOTICE : "";
  if (cli === "opencode") {
    const permission: Record<string, string> = {
      ...OPENCODE_DENY,
      "coalesce_*": "allow",
      ...(input.planMode ? opencodePlanDeny() : {}),
    };
    const mcpEnv = buildMcpEnv(input);
    const env: Record<string, string> = {
      ...mcpEnv,
      OPENCODE_PERMISSION: JSON.stringify(permission),
    };
    const found = input.mcpExe === undefined ? findMcpExe() : input.mcpExe;
    if (found && input.panelUrl && input.credentialsRef) {
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        mcp: {
          coalesce: {
            type: "local",
            command: [found],
            environment: mcpEnv,
            enabled: true,
          },
        },
        permission,
      });
    }
    return {
      gated: true,
      mechanism: "permission-deny",
      argv: [],
      env,
      disclosure: OPENCODE_GATED + plan,
    };
  }
  if (cli === "goose") {
    const found = input.mcpExe === undefined ? findMcpExe() : input.mcpExe;
    if (!found) return refused("Coalesce MCP sidecar not found; goose cannot be restricted, so the turn was not run. Reinstall Coalesce.");
    const exe = gooseSafeExe(found, input.shortPath ?? windowsShortPath);
    if (!exe) return refused(`Coalesce MCP sidecar path contains spaces and has no short alias (${found}); goose cannot be restricted, so the turn was not run. Install Coalesce to a path without spaces.`);
    if (!input.panelUrl || !input.credentialsRef) return refused("Server profile has no panel URL or credential reference; goose cannot be restricted, so the turn was not run.");
    const env = buildMcpEnv(input);
    return {
      gated: true,
      mechanism: "extension-isolation",
      argv: ["--no-profile", "--with-extension", `coalesce:${exe}`],
      env,
      disclosure: GOOSE_GATED + plan,
    };
  }
  if (cli === "codex") {
    const mcpEnv = buildMcpEnv(input);
    const found = input.mcpExe === undefined ? findMcpExe() : input.mcpExe;
    const argv = ["--sandbox", "read-only", "--skip-git-repo-check"];
    if (found && input.panelUrl && input.credentialsRef) {
      const envVarsToml = Object.keys(mcpEnv)
        .map((k) => `"${tomlEscape(k)}"`)
        .join(",");
      argv.push(
        "-c",
        `mcp_servers.coalesce.command="${tomlEscape(found)}"`,
        "-c",
        "mcp_servers.coalesce.args=[]",
        "-c",
        "mcp_servers.coalesce.enabled=true",
        "-c",
        `mcp_servers.coalesce.env_vars=[${envVarsToml}]`,
        "-c",
        'approval_policy="never"'
      );
    }
    return {
      gated: true,
      mechanism: "permission-deny",
      argv,
      env: mcpEnv,
      disclosure:
        "Codex runs with a read-only host sandbox. Use Coalesce MCP tools for all server work. Destructive Coalesce tools may be blocked pending operator approval." +
        plan,
    };
  }
  if (cli === "claude") {
    const found = input.mcpExe === undefined ? findMcpExe() : input.mcpExe;
    if (!found) {
      return refused("Coalesce MCP sidecar not found; claude cannot be restricted, so the turn was not run. Reinstall Coalesce.");
    }
    if (!input.panelUrl || !input.credentialsRef) {
      return refused("Server profile has no panel URL or credential reference; claude cannot be restricted, so the turn was not run.");
    }
    const mcpEnv = buildMcpEnv(input);
    const cfgDir = runConfigDir();
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const configPath = join(cfgDir, `mcp-${crypto.randomUUID()}.json`);
    const mcpConfigJson = JSON.stringify({
      mcpServers: {
        coalesce: {
          command: found,
          args: [],
          // Claude expands the reference in the child environment. Never write
          // a live approval grant to disk, even in a temporary configuration.
          env: mcpEnv.COALESCE_TURN_TOKEN
            ? { ...mcpEnv, COALESCE_TURN_TOKEN: "${COALESCE_TURN_TOKEN}" }
            : mcpEnv,
        },
      },
    });
    writeFileSync(configPath, mcpConfigJson, { encoding: "utf8", mode: 0o600 });
    const allowedTools = input.planMode
      ? MCP_TOOLS.filter((t) => !t.destructive)
          .map((t) => `mcp__coalesce__${t.name}`)
          .join(",")
      : "mcp__coalesce__*";
    const argv = [
      "--disallowedTools",
      "Bash,Edit,Write,NotebookEdit",
      "--allowedTools",
      allowedTools,
      "--strict-mcp-config",
      "--mcp-config",
      configPath,
      ...(input.planMode ? ["--permission-mode", "plan"] : []),
    ];
    return {
      gated: true,
      mechanism: "permission-deny",
      argv,
      env: mcpEnv,
      cleanup: () => {
        try {
          rmSync(configPath, { force: true });
        } catch {
          // ignore cleanup failures
        }
      },
      disclosure:
        "Host shell and file-edit tools are disabled for this turn. Use the Coalesce MCP tools for all server work. Destructive Coalesce tools may be blocked pending operator approval." +
        plan,
    };
  }
  if (cli === "antigravity") {
    const mcpEnv = buildMcpEnv(input);
    return {
      gated: true,
      mechanism: "permission-deny",
      argv: input.planMode ? ["--sandbox", "--mode", "plan"] : ["--sandbox"],
      env: mcpEnv,
      disclosure:
        "Antigravity runs with sandbox restrictions enabled. Use Coalesce tools for all server work. Destructive Coalesce tools may be blocked pending operator approval." +
        plan,
    };
  }
  return ungated(input.planMode);
}
