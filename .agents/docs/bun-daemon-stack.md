# Bun + TS Agent Daemon on Windows — Implementation Brief

Source: research delegate 20261021_13 (completed 2026-10-21, verified against live docs). Needed for: Increments 1 & 3.

## 1. bun:sqlite (current API)

Verified against https://bun.com/docs/api/sqlite

- `new Database(path)` → `db.query(sql)` returns **cached** `Statement` (LRU, `Database.MAX_QUERY_CACHE_SIZE` default 20; SQL >64 KB not cached). `db.prepare(sql)` returns a **fresh, uncached** `Statement` — use for dynamic/one-off SQL. Both compile only the *first* statement; multi-statement strings need `db.run(sql)`.
- Statement methods: `.all()` → array of row objects; `.get()` → first row **or `null`** (not `undefined`); `.run()` → `{ changes, lastInsertRowid }` (triggers/FK cascades not counted); `.values()` → iterator; `.finalize()` to free early.
- Transactions: `const tx = db.transaction(fn); tx(...)` — atomic, wrap your queries in `fn`. Same `Statement` re-run inside an iterator loop throws on next row → use `db.prepare()` inside loops.
- WAL: enable at startup, recommended by Bun docs; `synchronous = NORMAL` for faster commits (power loss can lose last commits, never corrupts). Truncate-checkpoint before close to clean `-wal`/`-shm` sidecars.

```ts
import { Database } from "bun:sqlite";
const db = new Database("agent.db", { create: true });
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
const insert = db.prepare("INSERT INTO tasks(title) VALUES(?)"); // fresh stmt
const byId  = db.query("SELECT * FROM tasks WHERE id = ?");     // cached stmt
insert.run("hello");                       // { changes: 1, lastInsertRowid: 1 }
const row = byId.get(1);                   // row object | null
const tx = db.transaction((n: number) => { for (let i = 0; i < n; i++) insert.run("t" + i); });
tx(10);
db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); db.close();
```

## 2. LLM SDK on Bun/Windows

- **OpenAI SDK (`openai`)** — README lists **"Bun 1.0 or later"** as supported runtime. Fetch-based, no native deps. ✅ recommended.
- **Anthropic SDK (`@anthropic-ai/sdk`)** — README likewise lists **"Bun 1.0 or later"**. ✅ equally clean; pick per model vendor.
- **Vercel AI SDK (`ai`, now v7)** — tool loop built-in (`generateText` + `tools` + `stopWhen: isStep(n)`), but `engines.node: ">=22"` and it's a heavier abstraction. Fine on Bun; only worth it for multi-provider swapping.

Recommendation: **OpenAI SDK** (or Anthropic if Claude-only) with a hand-rolled loop — fewest deps, full control, works with any OpenAI-compatible `baseURL`.

```ts
import OpenAI from "openai";
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const tools = [{
  type: "function" as const,
  function: { name: "get_time", description: "Current ISO time",
    parameters: { type: "object", properties: {} } },
}];
const impl: Record<string, (args: any) => string> = { get_time: () => new Date().toISOString() };

const messages: any[] = [
  { role: "system", content: "You are a desktop agent daemon. Use tools when needed." },
  { role: "user", content: "What time is it?" },
];
while (true) {
  const res = await client.chat.completions.create({ model: "gpt-4o", messages, tools });
  const msg = res.choices[0].message;
  messages.push(msg);
  if (!msg.tool_calls?.length) break;                       // final answer in msg.content
  for (const tc of msg.tool_calls) {
    messages.push({ role: "tool", tool_call_id: tc.id,
      content: impl[tc.function.name](JSON.parse(tc.function.arguments)) });
  }
}
```

Anthropic equivalent: `anthropic.messages.create({..., tools})`, loop while `res.stop_reason === "tool_use"`, push `tool_result` blocks (`tool_use_id: block.id`).

## 3. Bun.serve — HTTP routes + WebSocket in one server

Verified: https://bun.com/docs/api/http + https://bun.com/docs/api/websockets

- `routes` object (Bun ≥1.2) for path matching incl. `:param`; `fetch(req)` is the fallback for unmatched routes. `server.upgrade(req)` is **HTTP/1.1-only** (don't set `http1: false`). One `websocket` handler object per server: `open/message/close/drain/ping/pong/error`, first arg `ServerWebSocket`.
- Gotcha: default `idleTimeout` = **10 s** — long-lived IPC connections need `idleTimeout: 0` (or ≤255).
- `server.reload({ routes, fetch, websocket, error })` hot-updates handlers; `server.stop()` for shutdown.

```ts
const server = Bun.serve({
  port: 8787,
  idleTimeout: 0,
  routes: {
    "/health": () => Response.json({ ok: true }),
    "/tasks/:id": req => Response.json({ id: req.params.id }),
  },
  async fetch(req, server) {
    if (new URL(req.url).pathname === "/ipc") {
      if (server.upgrade(req, { data: { authed: true } })) return; // 101 sent
      return new Response("upgrade failed", { status: 400 });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    message(ws, msg) { ws.send(`echo:${msg}`); },   // ws.data.authed available
    close(ws) { /* cleanup */ },
  },
});
```

## 4. Windows Credential Manager from Bun

Options assessed:

| Option | Verdict |
|---|---|
| `keytar` | ❌ repo **archived** (atom/node-keytar, last 7.9.0); N-API prebuilds likely load on Bun but unmaintained — avoid |
| `cmdkey` CLI | ⚠️ can *write* (`/generic /user /pass`) but **cannot read passwords back** — write-only |
| PowerShell `CredentialManager` module (PSGallery 2.0, Dave Garnar, pure C# DLL wrapping CredRead/CredWrite, zero deps) | ✅ **recommended** — no native npm deps, works via `powershell.exe` (5.1, always present) from `Bun.spawn` |
| DPAPI (`@primno/dpapi` 2.0.1, maintained, prebuilt N-API) | ✅ viable *alternative* — but that's file-based DPAPI encryption, not Credential Manager |

```ts
// read (module: Install-Module CredentialManager -Scope CurrentUser)
const r = Bun.spawnSync(["powershell", "-NoProfile", "-Command",
  "(Get-StoredCredential -Target 'Coalesce/LLM').GetNetworkCredential().Password"]);
const apiKey = r.stdout.toString().trim();
// write once (installer/setup step):
//   New-StoredCredential -Target 'Coalesce/LLM' -UserName daemon -Password $secret -Persist LocalMachine
```

`ponytail:` plaintext secret transits stdout of a child process — fine for local single-user daemon; upgrade to `--asCredentialObject` piping or DPAPI-encrypted file if multi-user.

## 5. Graceful shutdown (Windows)

Windows reality: **no OS SIGTERM** — `taskkill` (no `/F`) and `process.kill` from Tauri are unreliable/hard-kill for console daemons. `process.on("SIGINT")` **does** fire on Ctrl+C in Bun on Windows. Bun's `process` is "mostly implemented" per Node-compat docs; don't rely on exotic signals.

Pattern: SIGINT for console use + explicit IPC shutdown for the Tauri parent (the reliable path):

```ts
const shutdown = async () => {
  server.stop();                       // stop accepting; drop conns
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);        // Ctrl+C (works on Windows)
// routes: { "/shutdown": { POST: () => (void shutdown(), new Response(null, {status:202})) } }
```

Tauri side calls `POST /shutdown` (or sends WS `{"type":"shutdown"}`), waits, then hard-kills on timeout.

## 6. Doc URLs

- bun:sqlite: https://bun.com/docs/api/sqlite
- Bun.serve (routes/fetch/idleTimeout/reload): https://bun.com/docs/api/http
- Bun WebSockets (upgrade, handlers, pub/sub): https://bun.com/docs/api/websockets
- Bun process global: https://bun.com/docs/api/process · Node compat matrix: https://bun.com/docs/runtime/nodejs-apis
- OpenAI SDK (Bun 1.0+ listed): https://github.com/openai/openai-node · tool calling: https://platform.openai.com/docs/guides/function-calling
- Anthropic SDK (Bun 1.0+ listed): https://github.com/anthropics/anthropic-sdk-typescript · tool use: https://docs.claude.com/en/docs/agents-and-tools/tool-use/overview
- Vercel AI SDK tools: https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling
- CredentialManager PS module: https://www.powershellgallery.com/packages/CredentialManager/
- keytar (archived): https://github.com/atom/node-keytar
- @primno/dpapi: https://github.com/primno/dpapi
- cmdkey: https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/cmdkey

**Key corrections vs. common assumptions:** `.get()` returns `null` (not `undefined`) on no rows; `db.query()` caches statements (use `prepare()` in loops/dynamic SQL); `server.upgrade()` HTTP/1.1-only; default `idleTimeout` 10 s will kill idle IPC sockets; keytar archived — use PowerShell CredentialManager module.
