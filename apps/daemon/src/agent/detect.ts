// Local agent CLI detection + headless dispatch.
// The heavy lifting (LLM keys, tool loops) lives inside each CLI — Coalesce
// orchestrates and mirrors. Pterodactyl access flows through the coalesce
// MCP server (see .agents/docs/mcp-setup.md), so no duplicate provider setup.

import type { AgentCliInfo } from "@coalesce/shared";

export interface AgentCliDef {
  id: string;
  name: string;
  cmd: string;
  /** Headless one-shot argv for a prompt. */
  runArgs: (prompt: string) => string[];
}

export const AGENT_CLIS: AgentCliDef[] = [
  { id: "opencode", name: "OpenCode", cmd: "opencode", runArgs: (p) => ["run", p] },
  { id: "claude", name: "Claude Code", cmd: "claude", runArgs: (p) => ["-p", p, "--output-format", "text"] },
  { id: "codex", name: "Codex", cmd: "codex", runArgs: (p) => ["exec", p] },
  // ponytail: `crush run` flags drift across versions — verify against local build on first use.
  { id: "crush", name: "Crush", cmd: "crush", runArgs: (p) => ["run", p] },
  { id: "goose", name: "Goose", cmd: "goose", runArgs: (p) => ["run", "--text", p] },
];

/** Probe PATH for each known agent CLI. Sync — called from IPC routes. */
export function detectAgents(): AgentCliInfo[] {
  return AGENT_CLIS.map((a) => {
    const path = Bun.which(a.cmd) ?? null;
    let version: string | null = null;
    if (path) {
      // cmd /c shim: npm installs ship .cmd wrappers that Bun.spawn can't exec directly.
      const v = Bun.spawnSync(["cmd", "/c", a.cmd, "--version"], { stdout: "pipe", stderr: "ignore" });
      version = v.exitCode === 0 ? v.stdout.toString().trim().split("\n")[0] || null : null;
    }
    return { id: a.id, name: a.name, installed: path !== null, version, path };
  });
}

/**
 * Headless one-shot run through the selected CLI.
 * ponytail: single-shot per turn; add --session/--continue continuity when
 * multi-turn CLI state is needed. Prompts with embedded quotes may need stdin
 * mode if cmd.exe mangles them.
 */
export async function runCliAgent(id: string, prompt: string, timeoutMs = 600_000): Promise<string> {
  const def = AGENT_CLIS.find((a) => a.id === id);
  if (!def) throw new Error(`unknown agent cli: ${id}`);
  const proc = Bun.spawn(["cmd", "/c", def.cmd, ...def.runArgs(prompt)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    const text = out.trim() || err.trim();
    if (code !== 0 && !text) throw new Error(`${def.name} exited ${code} with no output`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}
