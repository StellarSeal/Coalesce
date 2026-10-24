// Conversation mirroring: 1 Coalesce session = 1 backend CLI session.
// Live round-trip (real goose, real LLM) runs only with COALESCE_LIVE_CLI=1 and
// ALWAYS purges its backend session in `finally`, pass or fail.

import { test, expect } from "bun:test";
import { sessionArgs, backendName, resolveRef, deleteBackendSession, backendSessionExists } from "./cli-session";
import { runCliAgent, resolveCmd } from "./detect";

test("sessionArgs: start named, then resume the stored ref", () => {
  expect(sessionArgs("goose", "abc", null)).toEqual(["-n", "coalesce-abc"]);
  expect(sessionArgs("goose", "abc", "coalesce-abc")).toEqual(["-n", "coalesce-abc", "-r"]);
  expect(sessionArgs("opencode", "abc", null)).toEqual(["--title", "coalesce-abc"]);
  expect(sessionArgs("opencode", "abc", "ses_1")).toEqual(["--session", "ses_1"]);
  expect(sessionArgs("claude", "abc", null)).toEqual([]); // unverified CLIs: no flags
});

const realSpawn = Bun.spawn;
const realWhich = Bun.which;
const realSetTimeout = globalThis.setTimeout;
const encoder = new TextEncoder();
const streamOf = (text: string) => new ReadableStream<Uint8Array>({
  start(c) { c.enqueue(encoder.encode(text)); c.close(); },
});

async function mocked(spawn: (...args: any[]) => any, check: () => Promise<void>, timeout = false) {
  Bun.which = (() => "mock-cli") as typeof Bun.which;
  Bun.spawn = spawn as typeof Bun.spawn;
  if (timeout) globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 1)) as typeof setTimeout;
  try { await check(); }
  finally {
    Bun.spawn = realSpawn;
    Bun.which = realWhich;
    globalThis.setTimeout = realSetTimeout;
  }
}

function listing(out: string, code = 0) {
  return { stdout: streamOf(out), stderr: streamOf(""), exited: Promise.resolve(code), kill() {} };
}

function acp(onWrite: (msg: any, emit: (...chunks: string[]) => void) => void) {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let exit!: (code: number) => void;
  let killed = false;
  let cancelled = false;
  const stdout = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    cancel() { cancelled = true; },
  });
  return {
    stdout,
    exited: new Promise<number>((resolve) => { exit = resolve; }),
    stdin: {
      write(data: string) {
        onWrite(JSON.parse(data), (...chunks) => chunks.forEach((s) => controller.enqueue(encoder.encode(s))));
      },
      flush() {},
    },
    kill() { killed = true; exit(0); },
    assertClean() {
      expect(killed).toBe(true);
      expect(cancelled).toBe(true);
      expect(stdout.locked).toBe(false);
    },
  };
}

const gooseList = JSON.stringify([{ id: "goose-id", name: "coalesce-abc" }]);

test("goose ACP waits for fragmented initialize, parses spaced IDs and notifications", async () => {
  const methods: string[] = [];
  let initialized = false;
  const child = acp((msg, emit) => {
    methods.push(msg.method);
    if (msg.method === "initialize") {
      emit(' \n{"jsonrpc":"2.0","method":"notice"}\n', '{"jsonrpc":"2.0", "id" : 1, "result":');
      // No delete until the complete initialize line arrives.
      queueMicrotask(() => {
        expect(methods).toEqual(["initialize"]);
        initialized = true;
        emit('{"protocolVersion":1}}\n');
      });
    } else {
      expect(initialized).toBe(true);
      expect(msg.params).toEqual({ sessionId: "goose-id" });
      emit('{"jsonrpc":"2.0", "id" : ', '2, "result":{}}', '\n');
    }
  });
  await mocked((argv) => argv.at(-1) === "acp" ? child : listing(gooseList), async () => {
    await deleteBackendSession("goose", "coalesce-abc");
    expect(methods).toEqual(["initialize", "session/delete"]);
    child.assertClean();
  });
});

test("goose ACP initialize error never sends delete", async () => {
  const methods: string[] = [];
  const child = acp((msg, emit) => {
    methods.push(msg.method);
    emit('{"jsonrpc":"2.0", "id":1,"error":{"code":-1,"message":"init failed"}}\n');
  });
  await mocked((argv) => argv.at(-1) === "acp" ? child : listing(gooseList), async () => {
    await expect(deleteBackendSession("goose", "coalesce-abc")).rejects.toThrow("init failed");
    expect(methods).toEqual(["initialize"]);
    child.assertClean();
  });
});

test("goose ACP rejects malformed protocol replies", async () => {
  for (const reply of [
    '{"jsonrpc":"2.0","id":99,"result":{}}\n',
    '{"jsonrpc":"2.0","id":1}\n',
    '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":2}}\n',
    '{"id":1,"result":{"protocolVersion":1}}\n',
  ]) {
    const child = acp((_, emit) => emit(reply));
    await mocked((argv) => argv.at(-1) === "acp" ? child : listing(gooseList), async () => {
      await expect(deleteBackendSession("goose", "coalesce-abc")).rejects.toThrow("goose acp");
      child.assertClean();
    });
  }
});

test("goose ACP incomplete final line times out, kills, waits, releases reader", async () => {
  const methods: string[] = [];
  const child = acp((msg, emit) => {
    methods.push(msg.method);
    emit('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}');
  });
  await mocked((argv) => argv.at(-1) === "acp" ? child : listing(gooseList), async () => {
    await expect(deleteBackendSession("goose", "coalesce-abc")).rejects.toThrow("timed out");
    expect(methods).toEqual(["initialize"]);
    child.assertClean();
  }, true);
});

test("nonzero empty listings fail closed for every lookup and delete", async () => {
  await mocked(() => listing("", 1), async () => {
    for (const cli of ["goose", "opencode"]) {
      await expect(resolveRef(cli, "abc")).rejects.toThrow("exited 1");
      await expect(backendSessionExists(cli, "coalesce-abc")).rejects.toThrow("exited 1");
      await expect(deleteBackendSession(cli, "coalesce-abc")).rejects.toThrow("exited 1");
    }
  });
});

test("invalid listing payloads fail closed", async () => {
  for (const out of ["", "{}", "null", "[null]", '[{"id":"x"}]', '[{"id":1,"name":"x","title":"x"}]']) {
    await mocked(() => listing(out), async () => {
      for (const cli of ["goose", "opencode"]) {
        await expect(resolveRef(cli, "abc")).rejects.toThrow();
        await expect(deleteBackendSession(cli, "missing")).rejects.toThrow();
      }
    });
  }
});

test("listing timeout rejects even when killed process exits zero", async () => {
  let finish!: (code: number) => void;
  let killed = false;
  let waited = false;
  const exited = new Promise<number>((resolve) => { finish = resolve; }).then((code) => { waited = true; return code; });
  await mocked(() => ({
    stdout: streamOf("[]"), stderr: streamOf(""), exited,
    kill() { killed = true; finish(0); },
  }), async () => {
    await expect(resolveRef("goose", "abc")).rejects.toThrow("timed out");
    expect(killed).toBe(true);
    expect(waited).toBe(true);
  }, true);
});

test("OpenCode lookup and existence use untruncated listings beyond 200", async () => {
  const sessions = Array.from({ length: 251 }, (_, i) => ({ id: "ses_" + i, title: "coalesce-" + i }));
  await mocked((argv) => {
    expect(argv.slice(3)).toEqual(["session", "list", "--format", "json"]);
    return listing(JSON.stringify(sessions));
  }, async () => {
    expect(await resolveRef("opencode", "250")).toBe("ses_250");
    expect(await backendSessionExists("opencode", "ses_250")).toBe(true);
  });
});

test("goose resolveRef verifies the actual name", async () => {
  await mocked(() => listing(gooseList), async () => {
    expect(await resolveRef("goose", "abc")).toBe("coalesce-abc");
    expect(await resolveRef("goose", "missing")).toBeNull();
  });
});

test("successful absence is null; deletion is idempotent for both CLIs", async () => {
  await mocked((argv) => {
    expect(argv[4]).toBe("list"); // never spawn delete/ACP for absent sessions
    return listing("[]");
  }, async () => {
    for (const cli of ["goose", "opencode"]) {
      expect(await resolveRef(cli, "missing")).toBeNull();
      expect(await backendSessionExists(cli, "missing")).toBe(false);
      await deleteBackendSession(cli, "missing");
    }
  });
});

test("OpenCode delete errors propagate", async () => {
  await mocked((argv) => argv[4] === "list"
    ? listing('[{"id":"ses_1","title":"coalesce-abc"}]') : listing("", 2), async () => {
    await expect(deleteBackendSession("opencode", "ses_1")).rejects.toThrow("exited 2");
  });
});

test("unsupported CLI never silently succeeds", async () => {
  await mocked(() => { throw new Error("must not spawn"); }, async () => {
    await expect(deleteBackendSession("claude", "abc")).rejects.toThrow("unsupported CLI");
    await expect(resolveRef("claude", "abc")).rejects.toThrow("unsupported CLI");
    await expect(backendSessionExists("claude", "abc")).rejects.toThrow("unsupported CLI");
  });
});

const live = process.env.COALESCE_LIVE_CLI === "1" && resolveCmd("goose") !== null;

test.skipIf(!live)(
  "goose live: two turns share one backend session; delete purges it",
  async () => {
    const id = `test-${crypto.randomUUID()}`;
    let ref: string | null = null;
    try {
      await runCliAgent("goose", "Remember the word KIWI. Reply only: OK", undefined, 180_000, undefined, sessionArgs("goose", id, null));
      ref = await resolveRef("goose", id);
      expect(ref).toBe(backendName(id));
      const reply = await runCliAgent("goose", "Which word did I ask you to remember? One word.", undefined, 180_000, undefined, sessionArgs("goose", id, ref));
      expect(reply.toUpperCase()).toContain("KIWI"); // context carried = same session
    } finally {
      // Immediate purge, even when an assertion above failed.
      const r = ref ?? backendName(id);
      await deleteBackendSession("goose", r);
      expect(await backendSessionExists("goose", r)).toBe(false);
    }
  },
  420_000
);


test("goose ACP EOF, delete error and flush failure retain cleanup failure", async () => {
  for (const mode of ["eof", "delete-error", "flush-error"]) {
    let calls = 0;
    const child = acp((msg, emit) => {
      calls++;
      if (mode === "delete-error") emit(JSON.stringify(msg.id === 1
        ? { jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }
        : { jsonrpc: "2.0", id: 2, error: { code: -1, message: "delete denied" } }) + "\n");
    });
    if (mode === "eof") {
      child.stdout = streamOf("");
      child.exited = Promise.resolve(1);
    }
    if (mode === "flush-error") child.stdin.flush = () => { throw Error("flush failed"); };
    await mocked((argv) => argv.at(-1) === "acp" ? child : listing(gooseList), async () => {
      await expect(deleteBackendSession("goose", "coalesce-abc")).rejects.toThrow(
        mode === "eof" ? "exited before reply" : mode === "delete-error" ? "delete denied" : "flush failed"
      );
      expect(calls).toBe(mode === "delete-error" ? 2 : 1);
      expect(child.stdout.locked).toBe(false);
    });
  }
});
