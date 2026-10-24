// I5 gate (.agents/docs/frozen-latency-plan.md): discovery probes run async
// and concurrently (bounded by the CLI list), results keep definition order,
// a hung probe is killed at its deadline (version null, installed stays true),
// the aggregate is cached for the process lifetime, and the event loop stays
// responsive while probes run. Offline fakes - no installed CLIs needed.

import { test, expect } from "bun:test";
import { detectAgents, listAgentModels, AGENT_CLIS, runCliAgent, type CliStreamEvent } from "./detect";

const realSpawn = Bun.spawn;
const realWhich = Bun.which;
const realSetTimeout = globalThis.setTimeout;

// Fallback resolution (resolveCmd) probes real install locations via
// existsSync - isolate ProgramFiles/APPDATA so tests stay hermetic.
const realEnv: Record<string, string | undefined> = { ...process.env };
const isolateEnv = () => {
  process.env.ProgramFiles = "C:\\coalesce-test-nothing";
  process.env.APPDATA = "C:\\coalesce-test-nothing";
};
const restoreEnv = () => {
  for (const [k, v] of Object.entries(realEnv)) process.env[k] = v;
};

function streamOf(text: string, delayMs = 0): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(c) {
      if (delayMs > 0) await new Promise((r) => realSetTimeout(r, delayMs));
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });
}

test("detect probes concurrently, in order; timeout/failed probes keep installed", async () => {
  let active = 0;
  let peak = 0;
  let spawns = 0;
  const slow = new Set(["codex"]); // killed at its (shortened) deadline
  const fail = new Set(["crush"]); // exits nonzero
  (Bun as { which: typeof Bun.which }).which = ((c: string) =>
    c === "goose" ? null : c) as typeof Bun.which;
  (Bun as { spawn: typeof Bun.spawn }).spawn = ((cmd: string[]) => {
    spawns++;
    active++;
    peak = Math.max(peak, active);
    const cli = cmd[cmd.length - 2];
    if (slow.has(cli)) {
      let closeOut!: () => void;
      let exit!: (code: number) => void;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { closeOut = () => c.close(); } });
      return {
        stdout,
        stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
        exited: new Promise<number>((r) => { exit = r; }),
        kill: () => {
          active--;
          closeOut();
          exit(1);
        },
      } as never;
    }
    const code = fail.has(cli) ? 1 : 0;
    return {
      stdout: streamOf(`${cli} 9.9.9\nextra line\n`),
      stderr: streamOf(""),
      exited: new Promise<number>((r) => realSetTimeout(() => { active--; r(code); }, 5)),
      kill: () => {},
    } as never;
  }) as unknown as typeof Bun.spawn;
  // Fire the production 3s probe deadline almost immediately.
  (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) =>
    realSetTimeout(fn, Math.min(ms ?? 0, 5))) as typeof setTimeout;
  try {
    isolateEnv();
    const agents = await detectAgents();
    expect(peak).toBe(4); // all resolvable CLIs probed at once (goose skipped)
    expect(spawns).toBe(4);
    expect(agents.map((a) => a.id)).toEqual(AGENT_CLIS.map((a) => a.id)); // definition order
    expect(agents.map((a) => a.version)).toEqual([
      "opencode 9.9.9", // first stdout line only
      "claude 9.9.9",
      null, // codex: probe killed at the deadline
      null, // crush: nonzero exit
      null, // goose: not installed
    ]);
    expect(agents.map((a) => a.installed)).toEqual([true, true, true, true, false]);
    expect(agents[4].path).toBe(null);
  } finally {
    restoreEnv();
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = realSetTimeout;
    (Bun as { spawn: typeof Bun.spawn }).spawn = realSpawn;
    (Bun as { which: typeof Bun.which }).which = realWhich;
  }
});

test("the successful aggregate is cached for the process lifetime", async () => {
  let spawns = 0;
  (Bun as { spawn: typeof Bun.spawn }).spawn = ((cmd: string[]) => {
    spawns++;
    return {
      stdout: streamOf("x 1.0\n"),
      stderr: streamOf(""),
      exited: Promise.resolve(0),
      kill: () => {},
    } as never;
  }) as unknown as typeof Bun.spawn;
  try {
    const first = await detectAgents();
    const again = await detectAgents();
    await Promise.all([detectAgents(), detectAgents()]);
    expect(spawns).toBe(0); // cached - no respawn, even concurrently
    expect(again).toBe(first); // same aggregate promise
  } finally {
    (Bun as { spawn: typeof Bun.spawn }).spawn = realSpawn;
  }
});

test("model listing falls back across candidates; unknown id rejects", async () => {
  let call = 0;
  (Bun as { which: typeof Bun.which }).which = ((c: string) => c) as typeof Bun.which; // bare names - no real-path fallback
  (Bun as { spawn: typeof Bun.spawn }).spawn = ((cmd: string[]) => {
    call++;
    const cli = cmd[2]; // ["cmd", "/c", <cli>, ...args]
    if (cli === "crush") {
      // single candidate that hangs: killed at the (shortened) deadline -> []
      let closeOut!: () => void;
      let exit!: (code: number) => void;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { closeOut = () => c.close(); } });
      return {
        stdout,
        stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
        exited: new Promise<number>((r) => { exit = r; }),
        kill: () => {
          closeOut();
          exit(1);
        },
      } as never;
    }
    const code = call === 1 ? 1 : 0; // first candidate fails, second wins
    return {
      stdout: streamOf(code === 0 ? "model-a\nmodel-b\n" : ""),
      stderr: streamOf(""),
      exited: Promise.resolve(code),
      kill: () => {},
    } as never;
  }) as unknown as typeof Bun.spawn;
  (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) =>
    realSetTimeout(fn, Math.min(ms ?? 0, 20))) as typeof setTimeout;
  try {
    expect(await listAgentModels("claude")).toEqual(["model-a", "model-b"]); // candidate 2 after 1 failed
    await expect(listAgentModels("nope")).rejects.toThrow("unknown agent cli");
    expect(await listAgentModels("crush")).toEqual([]); // hung candidate killed, no lines
  } finally {
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = realSetTimeout;
    (Bun as { spawn: typeof Bun.spawn }).spawn = realSpawn;
    (Bun as { which: typeof Bun.which }).which = realWhich;
  }
});

test("the event loop stays responsive while a probe runs", async () => {
  (Bun as { spawn: typeof Bun.spawn }).spawn = ((cmd: string[]) => ({
    stdout: streamOf("m\n", 150),
    stderr: streamOf(""),
    exited: new Promise<number>((r) => realSetTimeout(() => r(0), 150)),
    kill: () => {},
  }) as unknown as ReturnType<typeof Bun.spawn>) as never;
  try {
    let listing: string[] | undefined;
    const p = listAgentModels("opencode").then((m) => {
      listing = m;
    });
    let timerFired = false;
    await new Promise((r) => realSetTimeout(() => { timerFired = true; r(null); }, 50));
    expect(timerFired).toBe(true); // a 50ms timer ran while the probe was pending
    expect(listing).toBeUndefined(); // probe not done yet
    await p;
    expect(listing).toEqual(["m"]);
  } finally {
    (Bun as { spawn: typeof Bun.spawn }).spawn = realSpawn;
  }
});

test("goose stream-json turn emits live tool/text events and a clean reply", async () => {
  (Bun as { which: typeof Bun.which }).which = ((c: string) => c) as typeof Bun.which;
  const ndjson =
    [
      "__( O)>  banner noise line", // non-JSON banner: skipped
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolRequest", id: "t1", toolCall: { status: "success", value: { name: "Coalesce.getResources", server: "abc" } } }] },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "toolResponse", id: "t1", toolResult: { status: "success", value: { resultType: "ok" } } }] },
      }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Ser" }] } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ver online." }] } }),
      JSON.stringify({ type: "complete", total_tokens: 1 }),
    ].join("\n") + "\n";
  (Bun as { spawn: typeof Bun.spawn }).spawn = (() => ({
    stdout: streamOf(ndjson),
    stderr: streamOf(""),
    stdin: { write() {}, end() {} },
    exited: Promise.resolve(0),
    kill: () => {},
  })) as unknown as typeof Bun.spawn;
  try {
    const events: CliStreamEvent[] = [];
    const reply = await runCliAgent("goose", "p", undefined, undefined, (ev) => events.push(ev));
    // first delta emits immediately (lastEmit starts at 0), the second coalesces
    // into the final flush — same 150ms budget as the native loop.
    expect(events.map((e) => e.kind)).toEqual(["tool", "tool_result", "text", "text"]);
    expect(events[0]).toMatchObject({ kind: "tool", name: "Coalesce.getResources", callId: "t1" });
    expect(events[1]).toMatchObject({ kind: "tool_result", name: "Coalesce.getResources", ok: true, callId: "t1" });
    expect(events[2]).toMatchObject({ kind: "text", text: "Ser" });
    expect(events[3]).toMatchObject({ kind: "text", text: "Server online." });
    expect(reply).toBe("Server online."); // accumulated text only — no banner, no tool lines
  } finally {
    (Bun as { spawn: typeof Bun.spawn }).spawn = realSpawn;
    (Bun as { which: typeof Bun.which }).which = realWhich;
  }
});
