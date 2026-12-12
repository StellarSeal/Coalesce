// Conversation mirroring: 1 Coalesce session = 1 backend agent CLI session.
// ponytail: goose 1.52.0 + opencode 1.18.33 only; verify other CLIs before adding.
import { resolveCmd, extractCliError, readRecentCliLog, killTree } from "./detect";

export const backendName = (sessionId: string) => `coalesce-${sessionId}`;

/** Extra run args: start a named backend session, or resume the mapped one. */
export function sessionArgs(cli: string, sessionId: string, ref: string | null): string[] {
  const name = backendName(sessionId);
  if (cli === "goose") return ref ? ["-n", ref, "-r"] : ["-n", name];
  if (cli === "opencode") return ref ? ["--session", ref] : ["--title", name];
  return [];
}

async function exec(cmd: string, args: string[], cwd?: string, timeoutMs = 20_000): Promise<string> {
  const path = resolveCmd(cmd);
  if (!path) throw new Error(cmd + " not found");
  const argv = process.platform === "win32" && /\.(cmd|bat)$/i.test(path) ? ["cmd", "/c", path, ...args] : [path, ...args];
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", cwd });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  try {
    return await Promise.race([
      (async () => {
        // Drain stderr without exposing provider/config diagnostics (may contain secrets).
        const [out, err, code] = await Promise.all([
          new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
        ]);
        if (code !== 0) {
          let detail = extractCliError(err, out);
          if (!detail) {
            const logTail = readRecentCliLog(cmd);
            if (logTail) detail = extractCliError(logTail);
          }
          throw new Error(detail ? `${cmd} exited ${code}: ${detail}` : `${cmd} exited ${code}`);
        }
        finished = true;
        return out;
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(cmd + " timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (!finished) proc.kill();
    await proc.exited;
  }
}

async function listSessions(cli: string, cwd?: string): Promise<{ id: string; name: string }[]> {
  if (cli !== "goose" && cli !== "opencode") throw new Error("unsupported CLI: " + cli);
  const out = await exec(cli, cli === "goose"
    ? ["session", "list", "-f", "json"] : ["session", "list", "--format", "json"], cwd);
  const list: unknown = JSON.parse(out);
  const field = cli === "goose" ? "name" : "title";
  if (!Array.isArray(list) || list.some((s) => !s || typeof s !== "object"
    || typeof s.id !== "string" || !s.id.trim() || typeof s[field] !== "string" || !s[field].trim())) {
    throw new Error(cli + " invalid session list");
  }
  return list.map((s) => ({ id: s.id, name: s[field] }));
}

/** Resolve only sessions confirmed by a successful, complete listing. */
export async function resolveRef(cli: string, sessionId: string, cwd?: string): Promise<string | null> {
  const session = (await listSessions(cli, cwd)).find((s) => s.name === backendName(sessionId));
  return session ? (cli === "goose" ? session.name : session.id) : null;
}

/** goose session remove requires a TTY; ACP supports headless deletion. */
async function gooseAcpDelete(gooseId: string, cwd?: string): Promise<void> {
  const path = resolveCmd("goose");
  if (!path) throw new Error("goose not found");
  // Spawn .exe directly on Windows so spaced paths aren't mangled by cmd /c; only wrap shims.
  const argv = process.platform === "win32" && /\.(cmd|bat)$/i.test(path) ? ["cmd", "/c", path, "acp"] : [path, "acp"];
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "ignore", cwd });
  const reader = proc.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        const send = async (id: number, method: string, params: unknown) => {
          proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
          await proc.stdin.flush();
        };
        await send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
        const dec = new TextDecoder();
        let buf = "";
        let expected = 1;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) throw new Error("goose acp exited before reply");
          buf += dec.decode(value, { stream: true });
          let end: number;
          while ((end = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, end).trim();
            buf = buf.slice(end + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
              throw new Error("goose acp invalid reply");
            }
            if (!("id" in msg) && typeof msg.method === "string") continue;
            if (msg.id !== expected) throw new Error("goose acp unexpected reply id");
            if ("error" in msg) throw new Error("goose acp: " + (msg.error?.message ?? "protocol error"));
            if (!msg.result || typeof msg.result !== "object" || Array.isArray(msg.result)) {
              throw new Error("goose acp invalid result");
            }
            if (expected === 2) return;
            if (msg.result.protocolVersion !== 1) throw new Error("goose acp invalid initialize result");
            expected = 2;
            await send(2, "session/delete", { sessionId: gooseId });
          }
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("goose acp timed out")), 20_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    killTree(proc.pid);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
      await proc.exited;
    }
  }
}

/** Delete a mirrored session; a confirmed absence is already purged. */
export async function deleteBackendSession(cli: string, ref: string, cwd?: string): Promise<void> {
  const session = (await listSessions(cli, cwd)).find((s) => cli === "goose" ? s.name === ref : s.id === ref);
  if (!session) return;
  if (cli === "goose") await gooseAcpDelete(session.id, cwd);
  else await exec(cli, ["session", "delete", session.id], cwd);
}

/** Does the backend still hold this session? */
export async function backendSessionExists(cli: string, ref: string, cwd?: string): Promise<boolean> {
  return (await listSessions(cli, cwd)).some((s) => cli === "goose" ? s.name === ref : s.id === ref);
}
