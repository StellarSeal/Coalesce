// Conversation mirroring: 1 Coalesce session = 1 backend agent CLI session.
// The backend session is named after the Coalesce id, so it can always be
// found again (resume) and purged (delete) without trusting CLI output parsing.
// ponytail: goose 1.52.0 + opencode 1.18.33 only (the verified CLIs); add a
// case per CLI when another one gets verified launch flags.

import { resolveCmd } from "./detect";

export const backendName = (sessionId: string) => `coalesce-${sessionId}`;

/** Extra run args: start a named backend session, or resume the mapped one. */
export function sessionArgs(cli: string, sessionId: string, ref: string | null): string[] {
  const name = backendName(sessionId);
  if (cli === "goose") return ref ? ["-n", ref, "-r"] : ["-n", name];
  if (cli === "opencode") return ref ? ["--session", ref] : ["--title", name];
  return [];
}

async function exec(cmd: string, args: string[], timeoutMs = 20_000): Promise<{ code: number | null; out: string }> {
  const path = resolveCmd(cmd);
  if (!path) throw new Error(`${cmd} not found`);
  const proc = Bun.spawn(["cmd", "/c", path, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [out] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out };
  } finally {
    clearTimeout(timer);
  }
}

/** After a turn: the backend ref to store (goose resumes by name; opencode needs its id). */
export async function resolveRef(cli: string, sessionId: string): Promise<string | null> {
  const name = backendName(sessionId);
  if (cli === "goose") return name;
  if (cli === "opencode") {
    const r = await exec("opencode", ["session", "list", "--format", "json", "-n", "50"]);
    const list = JSON.parse(r.out || "[]") as { id: string; title?: string }[];
    return list.find((s) => s.title === name)?.id ?? null;
  }
  return null;
}

/** goose ACP `session/delete` — `goose session remove` needs a TTY ("not connected"). */
async function gooseAcpDelete(gooseId: string): Promise<void> {
  const path = resolveCmd("goose");
  if (!path) throw new Error("goose not found");
  const proc = Bun.spawn(["cmd", "/c", path, "acp"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill(), 20_000);
  try {
    const send = (id: number, method: string, params: unknown) =>
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    send(2, "session/delete", { sessionId: gooseId });
    proc.stdin.flush();
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("goose acp exited before delete reply");
      buf += dec.decode(value, { stream: true });
      for (const line of buf.split("\n")) {
        if (!line.includes('"id":2')) continue;
        const msg = JSON.parse(line) as { error?: { message?: string } };
        if (msg.error) throw new Error(`goose acp delete: ${msg.error.message ?? "error"}`);
        return;
      }
    }
  } finally {
    clearTimeout(timer);
    proc.kill();
  }
}

/** Delete the mirrored backend session. No-op when the session never ran on a CLI. */
export async function deleteBackendSession(cli: string, ref: string): Promise<void> {
  if (cli === "goose") {
    const r = await exec("goose", ["session", "list", "-f", "json"]);
    const s = (JSON.parse(r.out || "[]") as { id: string; name?: string }[]).find((x) => x.name === ref);
    if (s) await gooseAcpDelete(s.id);
    return;
  }
  if (cli === "opencode") {
    const r = await exec("opencode", ["session", "delete", ref]);
    if (r.code !== 0) throw new Error(`opencode session delete exited ${r.code}`);
  }
}

/** Does the backend still hold this session? (tests + purge verification) */
export async function backendSessionExists(cli: string, ref: string): Promise<boolean> {
  if (cli === "goose") {
    const r = await exec("goose", ["session", "list", "-f", "json"]);
    return (JSON.parse(r.out || "[]") as { name?: string }[]).some((x) => x.name === ref);
  }
  if (cli === "opencode") {
    const r = await exec("opencode", ["session", "list", "--format", "json", "-n", "200"]);
    return (JSON.parse(r.out || "[]") as { id: string }[]).some((x) => x.id === ref);
  }
  return false;
}
