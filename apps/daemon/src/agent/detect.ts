// Local agent CLI detection + headless dispatch.
// The heavy lifting (LLM keys, tool loops) lives inside each CLI — Coalesce
// orchestrates and mirrors. Pterodactyl access flows through the coalesce
// MCP server (see .agents/docs/mcp-setup.md), so no duplicate provider setup.

import type { AgentCliInfo } from "@coalesce/shared";
import { existsSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { readFile, readdir } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { join } from "node:path";
import { redact } from "../security/redact";

export interface AgentCliDef {
  id: string;
  name: string;
  cmd: string;
  /** Headless one-shot argv for a prompt (prompt is always the last arg). */
  runArgs: (prompt: string) => string[];
  /** Flag pair pinning a model. */
  modelArgs?: (model: string) => string[];
  /** Where model flags go: before the whole argv, or spliced before the prompt. */
  modelPos: "pre" | "inline";
  /** Verified model-listing commands; empty when no safe listing is available. */
  listModelsCmds: string[][];
  /** Launch restrictions verified against an installed version (flags + stdin transport). */
  verified: boolean;
  /** argv with the prompt supplied over stdin: the prompt NEVER enters the command line. */
  stdinArgs?: string[];
  /** Emits NDJSON lifecycle events on stdout (goose: --output-format stream-json). */
  streamJson?: boolean;
}

/** Normalized live CLI turn events — mirrored to the agent event bus by the IPC layer. */
export type CliStreamEvent =
  | { kind: "tool"; name: string; argsPreview: string; callId: string }
  | { kind: "tool_result"; name: string; ok: boolean; callId: string }
  | { kind: "thought"; text: string }
  | { kind: "text"; text: string };

export const AGENT_CLIS: AgentCliDef[] = [
  {
    id: "opencode",
    name: "OpenCode",
    cmd: "opencode",
    runArgs: (p) => ["run", p],
    modelArgs: (m) => ["--model", m],
    modelPos: "inline",
    listModelsCmds: [["models"]],
    // verified against 1.18.33: run reads piped stdin as the message
    verified: true,
    stdinArgs: ["run"],
  },
  {
    // verified against claude 2.1.345: -p --output-format stream-json --disallowedTools --strict-mcp-config --mcp-config
    verified: true,
    id: "claude",
    name: "Claude Code",
    cmd: "claude",
    runArgs: (p) => ["-p", p, "--output-format", "text"],
    modelArgs: (m) => ["--model", m],
    modelPos: "pre",
    listModelsCmds: [],
    stdinArgs: ["-p", "--output-format", "text"],
    streamJson: true,
  },
  {
    // verified against codex-cli 0.177.3: exec --json --sandbox read-only --skip-git-repo-check -
    verified: true,
    id: "codex",
    name: "Codex",
    cmd: "codex",
    runArgs: (p) => ["exec", p],
    modelArgs: (m) => ["--model", m],
    modelPos: "inline",
    listModelsCmds: [],
    stdinArgs: ["exec", "-"],
    streamJson: true,
  },
  {
    // verified against agy 1.5.30: acp stdio server, models, --sandbox, --mode plan, -p
    verified: true,
    id: "antigravity",
    name: "Antigravity",
    cmd: "agy",
    runArgs: (p) => ["-p", p],
    modelArgs: (m) => ["--model", m],
    modelPos: "inline",
    listModelsCmds: [["models"]],
    stdinArgs: ["-p", "--output-format", "text"],
  },
  // ponytail: `crush run` / model flags drift across versions — verify against local build on first use.
  {
    // ponytail: launch flags unverified against an installed build - operational mode disabled
    verified: false,
    id: "crush",
    name: "Crush",
    cmd: "crush",
    runArgs: (p) => ["run", p],
    modelArgs: (m) => ["--model", m],
    modelPos: "inline",
    listModelsCmds: [],
  },
  {
    id: "goose",
    name: "Goose",
    cmd: "goose",
    runArgs: (p) => ["run", "--text", p],
    modelArgs: (m) => ["--model", m],
    modelPos: "inline",
    listModelsCmds: [],
    // verified against 1.52.0: run -i - reads instructions from stdin
    verified: true,
    stdinArgs: ["run", "-i", "-"],
    // verified against 1.52.0: --output-format stream-json emits NDJSON events
    streamJson: true,
  },
];

/**
 * Resolve a CLI to a runnable absolute path: PATH first, then known Windows
 * install locations. The desktop app inherits the registry PATH (Explorer
 * launch), which misses installs that only a shell profile sees - Goose's
 * installer never registers its bin dir, and npm shims live in %APPDATA%\npm.
 * ponytail: minimal location list - extend when a real install reports missing.
 */
/**
 * Bounded read of recent agent CLI log files (up to trailing 64KB) to surface
 * background stream errors (e.g. HTTP 402/403/503) that the CLI only logged to disk.
 */
export function readRecentCliLog(cli: string): string {
  const home = homedir();
  const candidates = [
    join(home, ".local", "share", cli, "log", `${cli}.log`),
    ...(process.platform === "win32" && process.env.APPDATA ? [join(process.env.APPDATA, cli, "logs", "main.log")] : []),
  ];
  for (const logFile of candidates) {
    try {
      if (existsSync(logFile)) {
        const stat = statSync(logFile);
        const start = Math.max(0, stat.size - 65536);
        const buf = Buffer.alloc(stat.size - start);
        const fd = openSync(logFile, "r");
        try {
          readSync(fd, buf, 0, buf.length, start);
          return buf.toString("utf-8");
        } finally {
          closeSync(fd);
        }
      }
    } catch {
      // ignore read error
    }
  }
  return "";
}

/**
 * Extract a clean, safe diagnostic line from CLI stderr, stdout, or recent log entries
 * (stripping ANSI codes, unescaping inner JSON strings, parsing error payloads,
 * redacting credentials, and truncating).
 */
export function extractCliError(stderr: string, stdout?: string): string {
  const raw = (stderr.trim() || stdout?.trim() || "")
    .replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\r\n/g, "\n");
  if (!raw) return "";

  // Normalize escaped quotes from log entries / inner JSON strings
  const normalized = raw.replaceAll('\\"', '"');

  // 1. JSON payload with message / error fields
  const jsonMatch = normalized.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const msg =
        parsed?.data?.message ||
        parsed?.error?.message ||
        parsed?.message ||
        (typeof parsed?.error === "string" ? parsed.error : null);
      if (typeof msg === "string" && msg.trim()) {
        return redact(msg.trim().slice(0, 300));
      }
    } catch {
      // not JSON, fallback to line scanning
    }
  }

  // 2. Nested JSON error message string (e.g. `{"error":{"message":"..."}}`)
  const nested = normalized.match(/\{"error":\{"message":"([^"]+)"/)
    || normalized.match(/"message":"([^"]+)"/);
  if (nested && nested[1]) {
    return redact(nested[1].slice(0, 300));
  }

  // 3. Line scan, skipping stack traces and progress markers
  const lines = normalized
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("at ") && !l.startsWith("> "));

  const errLine =
    lines.slice().reverse().find((l) => /^error:?\s+/i.test(l)) ||
    lines.slice().reverse().find((l) => /level=error/i.test(l) || /"stream error"/i.test(l)) ||
    lines.slice().reverse().find((l) => /error/i.test(l)) ||
    lines.slice().reverse().find((l) => !l.startsWith("timestamp=")) ||
    lines[lines.length - 1] ||
    "";

  const errVal = errLine.match(/error(?:\.error)?="([^"]+)"/) || errLine.match(/message="([^"]+)"/);
  const candidate = errVal ? errVal[1] : errLine;

  const cleaned = candidate
    .replace(/^error:?\s+/i, "")
    .replace(/^.*level=error\s*/i, "")
    .trim();
  return redact((cleaned || candidate).slice(0, 300));
}

export function resolveCmd(cmd: string): string | null {
  const direct = Bun.which(cmd);
  if (direct && !(process.platform === "win32" && /\.(cmd|bat)$/i.test(direct))) return direct;
  if (process.platform === "darwin") {
    const home = process.env.HOME ?? "";
    return [join(home, ".local", "bin", cmd), join(home, ".opencode", "bin", cmd),
      join(home, ".bun", "bin", cmd), join(home, ".cargo", "bin", cmd),
      join("/opt/homebrew/bin", cmd), join("/usr/local/bin", cmd)]
      .find((p) => Bun.which(p)) ?? null;
  }
  if (process.platform !== "win32") return null;
  // Prefer direct Windows .exe over .cmd shims (avoids cmd.exe wrapping and pipe orphan on kill)
  const npmDir = process.env.APPDATA ? join(process.env.APPDATA, "npm") : "";
  const directExe = [
    join(npmDir, "node_modules", `${cmd}-ai`, "bin", `${cmd}.exe`),
    join(npmDir, "node_modules", cmd, "bin", `${cmd}.exe`),
  ].find((p) => existsSync(p));
  if (directExe) return directExe;
  if (direct) return direct;
  // Real-world install layouts (Goose): installer dir names vary by channel
  // ("Goose", "Goose-win32-x64") and the per-user bin lands in %LOCALAPPDATA%\Goose\bin.
  const cands = [
    ...(cmd === "agy" ? [join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe")] : []),
    join(homedir(), ".local", "bin", `${cmd}.exe`),
    join(process.env.LOCALAPPDATA ?? "", "Programs", "OpenAI", "Codex", "bin", `${cmd}.exe`),
    join(homedir(), ".bun", "bin", `${cmd}.exe`),
    join(homedir(), ".bun", "bin", `${cmd}.cmd`),
    join(homedir(), ".cargo", "bin", `${cmd}.exe`),
    join(process.env.APPDATA ?? "", "npm", `${cmd}.exe`),
    join(process.env.ProgramFiles ?? "", "Goose", "dist-windows", "resources", "bin", `${cmd}.exe`),
    join(process.env.ProgramFiles ?? "", "Goose-win32-x64", "dist-windows", "resources", "bin", `${cmd}.exe`),
    join(process.env.LOCALAPPDATA ?? "", "Goose", "bin", `${cmd}.exe`),
    join(process.env.APPDATA ?? "", "npm", `${cmd}.cmd`),
  ];
  return cands.find((p) => existsSync(p)) ?? null;
}

/**
 * Bounded async child probe (I5): drain both pipes concurrently while the
 * child runs, kill at the deadline. A timeout reports code null - callers
 * decide what that means. The old spawnSync blocked the event loop ~0.5-1s
 * per CLI and stalled every concurrent request with it.
 */
export async function probe(cmd: string[], timeoutMs: number, cwd?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // cmd /c shim: npm installs ship .cmd wrappers Bun.spawn can't exec directly.
  const argv = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd[0]) ? ["cmd", "/c", ...cmd] : cmd;
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", cwd, env: scrubCoalesceEnv() });
  let timedOut = false;
  // Kill the tree, not just the root: a shim's grandchild keeps our pipes open.
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc.pid);
  }, timeoutMs);
  let grace: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
      ([out, err, code]) => ({ code: timedOut ? null : code, stdout: out, stderr: err }),
    );
    // Never wait past the deadline, even if an unkillable descendant holds the pipes.
    const giveUp = new Promise<{ code: null; stdout: string; stderr: string }>((resolve) => {
      grace = setTimeout(() => resolve({ code: null, stdout: "", stderr: "probe timed out" }), timeoutMs + 1_000);
    });
    return await Promise.race([read, giveUp]);
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
  }
}

let detectCache: Promise<AgentCliInfo[]> | undefined;

/**
 * Probe PATH for each known agent CLI concurrently, one round trip.
 * ponytail: the successful aggregate is cached for the app lifetime - installed
 * CLI changes need a restart; add an explicit refresh only when requested.
 */
export function detectAgents(): Promise<AgentCliInfo[]> {
  detectCache ??= (async () => {
    const results = new Array<AgentCliInfo>(AGENT_CLIS.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(2, AGENT_CLIS.length) }, async () => {
      while (cursor < AGENT_CLIS.length) {
        const idx = cursor++;
        const a = AGENT_CLIS[idx];
        // Yield a macrotask so concurrent IPC requests stay responsive while resolving/probing CLIs.
        await new Promise<void>((r) => setTimeout(r, 0));
        const path = resolveCmd(a.cmd);
        let version: string | null = null;
        if (path) {
          // A missing/failed/timed-out probe is version null - NOT installed false
          // (the binary resolved; only the version string is unknown).
          const r = await probe([path, "--version"], 3_000);
          version = r.code === 0 ? r.stdout.trim().split("\n")[0] || null : null;
        }
        results[idx] = { id: a.id, name: a.name, installed: path !== null, version, path, verified: a.verified === true };
      }
    });
    await Promise.all(workers);
    return results;
  })();
  void detectCache.catch(() => {
    detectCache = undefined; // unexpected aggregate failure: retry on next call
  });
  return detectCache;
}

/**
 * Force a fresh probe (Rescan Host button): drop the aggregate cache so a
 * CLI installed while the app is open becomes selectable without a restart.
 * Startup already re-probes - the cache is per daemon process, and the
 * daemon's lifetime is tied to the app's.
 */
export function refreshAgents(): Promise<AgentCliInfo[]> {
  detectCache = undefined;
  return detectAgents();
}

/** Return model IDs only; never treat diagnostics or help as a model catalog. */
export async function listAgentModels(id: string): Promise<string[]> {
  const def = AGENT_CLIS.find((a) => a.id === id);
  if (!def) throw new Error(`unknown agent cli: ${id}`);
  const resolved = resolveCmd(def.cmd);
  if (!resolved) return [];
  const models = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+~-]*$/.test(value)) models.add(value);
  };
  if (id === "claude" || id === "codex") {
    // Public catalog fallback, not proof of account access; sources match claude-ai-models.
    const url = id === "claude"
      ? "https://docs.anthropic.com/en/docs/about-claude/models"
      : "https://raw.githubusercontent.com/openai/openai-python/main/src/openai/types/shared/chat_model.py";
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error("Catalog request failed");
      const text = await response.text();
      const pattern = id === "claude"
        ? /\bclaude-(?:opus|sonnet|haiku)-[a-z0-9._-]+/g
        : /"((?:gpt-[0-9][a-z0-9._-]*|o[0-9][-a-z0-9]*|chatgpt-[a-z0-9-]+|codex-[a-z0-9-]+))"/g;
      for (const match of text.matchAll(pattern)) add(match[1] ?? match[0]);
      if (!models.size) throw new Error("Empty model catalog");
      return [...models].sort();
    } catch {
      throw new Error(`${def.name} public model catalog unavailable; account access is not verified`);
    }
  }
  if (id === "goose") {
    // `info` (not --verbose) reveals paths only, and respects GOOSE_PATH_ROOT.
    const info = await probe([resolved, "info"], 10_000);
    const configPath = info.stdout.match(/^Config yaml:\s*(.+?)\s*$/m)?.[1];
    if (info.code !== 0 || !configPath) throw new Error("Goose configuration path unavailable");
    const { dirname } = await import("node:path");
    const dir = dirname(configPath);
    // Do not propagate parser errors: they can contain credentials from config snippets.
    try {
      const config = parseYaml(await readFile(configPath, "utf8"));
      add(process.env.GOOSE_MODEL);
      add(config?.GOOSE_MODEL); // legacy flat config
      for (const provider of Object.values(config?.providers ?? {}) as any[]) {
        if (provider?.enabled !== false && provider?.configured !== false) add(provider?.model);
      }
      const customDir = join(dir, "custom_providers");
      const files = await readdir(customDir).catch((e) => {
        if (e.code === "ENOENT") return [];
        throw e;
      });
      for (const file of files.filter((f) => f.endsWith(".json"))) {
        const provider = JSON.parse(await readFile(join(customDir, file), "utf8"));
        if (!Array.isArray(provider.models)) throw new Error("Invalid model catalog");
        for (const model of provider.models) add(model?.name);
      }
    } catch {
      throw new Error("Unable to read Goose configured models");
    }
    return [...models];
  }
  if (id === "antigravity") {
    const result = await probe([resolved, "models"], 10_000);
    if (result.code !== 0) throw new Error(result.code === null ? "Antigravity model listing timed out" : "Antigravity model listing failed; check agy authentication");
    const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && line !== "Fetching available models...");
    if (lines.some((line) => !/^[A-Za-z0-9][A-Za-z0-9._:/@+~-]*\t\S.*$/.test(line))) {
      throw new Error("Antigravity returned an unsupported model listing");
    }
    return [...new Set(lines.map((line) => line.split("\t")[0]))];
  }
  if (id === "opencode") {
    const result = await probe([resolved, "models"], 10_000);
    if (result.code !== 0) {
      // Match a known diagnostic without exposing arbitrary CLI stderr/config secrets.
      if ((result.stdout + result.stderr).includes("V2 permissions are not supported by OpenCode V1")) {
        throw new Error('OpenCode V1 rejected V2 "permissions" in its configuration. Use compatible V1 "permission" rules or install/select a compatible OpenCode version. Configuration was not changed.');
      }
      throw new Error(result.code === null ? "OpenCode model listing timed out" : "OpenCode model listing failed; check the CLI configuration");
    }
    const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.some((line) => !/^[A-Za-z0-9._-]+\/[A-Za-z0-9][A-Za-z0-9._:/@+~-]*$/.test(line))) {
      throw new Error("OpenCode returned an unsupported model listing");
    }
    return [...new Set(lines)];
  }
  // Crush's piped `models` output includes unconfigured catalog providers and
  // drops the configured marker. Its executable crushrc cannot be safely parsed
  // as static config. Do not return the global catalog as configured models.
  throw new Error(`${def.name} does not expose a verified configured-model listing`);
}

/** Headless CLI turn; caller supplies the conversation resume flags. */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Kill a process and its children: goose's MCP sidecars inherit our pipe
 * handles, and a surviving sidecar holds stdout open, hanging the turn.
 * Windows uses taskkill /T; unix walks pgrep -P children-first. */
export function killTree(pid: number): void {
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(pid)], { stdout: "ignore", stderr: "ignore" });
    return;
  }
  killTreeUnix(pid, 0);
}

/** Children before parents: a leaf can reparent to init mid-kill; killing
 * bottom-up means the root's death cannot orphan anything still listed.
 * ponytail: pgrep -P walk with a depth cap; a job object is the ceiling if
 * process groups ever need surviving parents. */
function killTreeUnix(pid: number, depth: number): void {
  if (depth > 8) return;
  let kids = "";
  try {
    const res = Bun.spawnSync(["pgrep", "-P", String(pid)], { stdout: "pipe", stderr: "ignore" });
    kids = new TextDecoder().decode(res.stdout);
  } catch {
    // pgrep missing or failed — fall through to the root kill
  }
  for (const k of kids.split(/\s+/).filter(Boolean)) killTreeUnix(Number(k), depth + 1);
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

/** Reap sidecar children that outlived their (already-exited) parent: their
 * PPID still names the dead root, so they are findable by that dead id.
 * ponytail: name-unfiltered kill of that pid's children; a job object is the
 * ceiling if sidecars ever need surviving parents. */
function killOrphanChildren(pid: number): void {
  if (process.platform !== "win32") return;
  Bun.spawnSync(
    ["powershell", "-NoProfile", "-Command",
      `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
    { stdout: "ignore", stderr: "ignore" },
  );
}

/** Scrub Coalesce credentials and unsafe override flags from child CLI env. */
const TURN_ONLY_COALESCE = /^COALESCE_(CRED_REF|TURN_TOKEN)$/i;
const RAW_SECRET_COALESCE = /^(COALESCE_(LLM_API_KEY|PTERO_KEY|IPC_TOKEN|JWT_SECRET|DATA_KEY|MCP_ALLOW_DESTRUCTIVE|DEV_NO_AUTH))$/i;
export function scrubCoalesceEnv(sourceEnv: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (TURN_ONLY_COALESCE.test(k) || RAW_SECRET_COALESCE.test(k) || v === undefined) continue;
    env[k] = v;
  }
  return env;
}

/**
 * Scrub sensitive Coalesce host env first, then layer explicit per-turn vars
 * (such as opaque COALESCE_CRED_REF and turn-scoped tokens) while still
 * refusing raw secret keys.
 */
export function buildChildEnv(
  turnEnv?: Record<string, string>,
  baseEnv: Record<string, string | undefined> = process.env
): Record<string, string> {
  const env = scrubCoalesceEnv(baseEnv);
  if (!turnEnv) return env;
  for (const [k, v] of Object.entries(turnEnv)) {
    if (RAW_SECRET_COALESCE.test(k) || v === undefined) continue;
    env[k] = v;
  }
  return env;
}

export async function runCliAgent(
  id: string,
  prompt: string,
  model?: string,
  timeoutMs = 600_000,
  onEvent?: (ev: CliStreamEvent) => void,
  /** Backend session continuity flags (see cli-session.ts), appended last. */
  extraArgs: string[] = [],
  /** Server conversation folder, never the daemon/development working directory. */
  cwd?: string,
  /** Per-turn env added after credential scrubbing (boundary settings; never the panel key). */
  extraEnv: Record<string, string> = {},
  /** Operator Stop: kills the CLI process tree and rejects with "stopped by operator". */
  signal?: AbortSignal
): Promise<string> {
  const def = AGENT_CLIS.find((a) => a.id === id);
  if (!def) throw new Error(`unknown agent cli: ${id}`);
  if (!def.verified) {
    throw new Error(
      `${def.name} has no verified launch restrictions (flags/stdin transport unconfirmed against an installed build) - operational mode disabled`
    );
  }
  // Prompt travels via stdin - it NEVER enters the cmd.exe command string,
  // so embedded quotes/metacharacters cannot alter the launch line.
  const resolved = resolveCmd(def.cmd);
  if (!resolved) throw new Error(`${def.name} not found on PATH or in known install locations`);
  const base = def.stdinArgs ?? [];
  const args =
    model && def.modelArgs
      ? def.stdinArgs
        ? // stdin mode: flags go AFTER the stdin marker — `-i -` must stay
          // adjacent (a flag right after `-i` steals its value slot and clap
          // rejects the whole launch: "a value is required for '--instructions'").
          [...base, ...def.modelArgs(model)]
        : def.modelPos === "pre"
          ? [...def.modelArgs(model), ...base]
          : [...base.slice(0, -1), ...def.modelArgs(model), base[base.length - 1]]
      : [...base]; // copy: pushing onto def.stdinArgs leaked flags across turns
  if (def.streamJson) args.push("--output-format", "stream-json");
  args.push(...extraArgs);
  // .exe spawns directly: cmd /c mangles a spaced exe path combined with a spaced arg
  // ('C:\Program' is not recognized). Only .cmd/.bat shims need the shell.
  const argv = /\.(cmd|bat)$/i.test(resolved) ? ["cmd", "/c", resolved, ...args] : [resolved, ...args];
  const proc = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "pipe",
    env: buildChildEnv(extraEnv),
    cwd,
  });
  let timedOut = false;
  let stopped = false;
  const onAbort = () => { stopped = true; killTree(proc.pid); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  let lastPulse = Date.now();
  const pulse = () => { lastPulse = Date.now(); };
  // Idle watchdog, not a wall-clock budget: long turns keep pulsing on text
  // deltas and tool events, while a silently-hung backend is killed outright.
  const idleTimer = setInterval(() => {
    if (Date.now() - lastPulse > timeoutMs) {
      timedOut = true;
      killTree(proc.pid);
    }
  }, 1000);
  try {
    // Guard stdin errors too: a broken pipe must kill/wait before the session unlocks.
    if (proc.stdin && typeof proc.stdin.write === "function") {
      await proc.stdin.write(prompt);
      await proc.stdin.end();
    }
    // Drain diagnostics, but never persist them as an assistant reply or expose secrets.
    const errP = new Response(proc.stderr).text();
    const outP = def.streamJson
      ? parseCliStream(proc.stdout as ReadableStream<Uint8Array>, def.name, onEvent ? (ev) => { pulse(); onEvent(ev); } : undefined)
      : new Response(proc.stdout).text();
    // Process exit first, then a short grace for stream EOF: a sidecar spawned
    // by the CLI inherits the pipe handles, and an orphaned one holds stdout
    // open forever after the CLI itself already finished cleanly.
    const code = await proc.exited;
    let out: string | null = null;
    let err = "";
    await Promise.race([
      Promise.all([outP, errP]).then(([o, e]) => {
        out = o;
        err = e;
      }),
      sleep(2000),
    ]);
    if (out === null) {
      // Cancel the readers to EOF — parseCliStream still yields what streamed.
      try { await (proc.stdout as ReadableStream<Uint8Array>).cancel(); } catch { /* already closed */ }
      try { await (proc.stderr as ReadableStream<Uint8Array>).cancel(); } catch { /* already closed */ }
      killOrphanChildren(proc.pid);
      out = await outP.catch(() => "");
      err = await errP.catch(() => "");
    }
    if (stopped) throw new Error("stopped by operator");
    let detail = extractCliError(err, out);
    if (!detail) {
      const logTail = readRecentCliLog(def.cmd);
      if (logTail) detail = extractCliError(logTail);
    }
    if (timedOut && (code !== 0 || !out.trim())) {
      throw new Error(detail ? `${def.name} timed out: ${detail}` : `${def.name} timed out`);
    }
    // A bad exit with streamed text keeps the text: real content beats an
    // error row that also deletes the reply the operator watched stream.
    if (code !== 0 && !out.trim()) {
      throw new Error(detail ? `${def.name} exited ${code}: ${detail}` : `${def.name} exited ${code}`);
    }
    return out.trim();
  } catch (e) {
    // Cleanup must not replace the actual failure (the timeout may already have killed it).
    killTree(proc.pid);
    await proc.exited.catch(() => {});
    throw e;
  } finally {
    clearInterval(idleTimer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * NDJSON lifecycle stream (goose stream-json): each stdout line is one event —
 * toolRequest / toolResponse / assistant text deltas / complete. Non-JSON noise
 * (the ASCII banner) is skipped. Text deltas are coalesced at 150ms (same budget
 * as the native loop). Text streamed before each tool call is flushed as a
 * `thought` event; the returned reply is only the trailing segment, so the
 * persisted assistant message is clean — no banner, no tool transcript.
 * ponytail: schema pinned against goose 1.52.0; re-verify on major bumps.
 */
export async function parseCliStream(
  stdout: ReadableStream<Uint8Array>,
  name: string,
  onEvent: ((ev: CliStreamEvent) => void) | undefined
): Promise<string> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let text = "";
  let lastEmit = 0;
  const toolNames = new Map<string, string>();
  const emitText = (force = false) => {
    if (!text || !onEvent) return;
    if (force || Date.now() - lastEmit >= 150) {
      lastEmit = Date.now();
      onEvent({ kind: "text", text });
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue; // banner / progress noise
        let ev: { type?: string; message?: { role?: string; content?: { type?: string; id?: string; text?: string; toolCall?: { value?: { name?: string } }; toolResult?: { status?: string } }[] } };
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type === "error") throw new Error(`${name} reported a failed turn`);
        if (ev.type !== "message" || !Array.isArray(ev.message?.content)) continue;
        for (const c of ev.message.content) {
          if (c.type === "toolRequest" && c.id && c.toolCall?.value) {
            // Pre-tool narration is a thought paragraph, not reply text: flush
            // it as its own event; the reply is only the trailing segment.
            if (text.trim()) {
              onEvent?.({ kind: "thought", text: text.trim() });
              text = "";
            }
            const tool = String(c.toolCall.value.name ?? "tool");
            toolNames.set(String(c.id), tool);
            onEvent?.({
              kind: "tool",
              name: tool,
              argsPreview: JSON.stringify(c.toolCall.value).slice(0, 200),
              callId: String(c.id),
            });
          } else if (c.type === "toolResponse" && c.id) {
            onEvent?.({
              kind: "tool_result",
              name: toolNames.get(String(c.id)) ?? "tool",
              ok: c.toolResult?.status === "success",
              callId: String(c.id),
            });
          } else if (
            c.type === "text" &&
            typeof c.text === "string" &&
            ev.message.role === "assistant"
          ) {
            text += c.text;
            emitText();
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  emitText(true);
  return text.trim();
}
