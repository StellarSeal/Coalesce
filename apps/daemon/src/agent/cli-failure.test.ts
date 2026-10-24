import { expect, test } from "bun:test";
import { runCliAgent } from "./detect";

const stream = (text: string) => new Response(text).body!;
for (const operation of ["write", "end"]) {
  test(`stdin ${operation} failure kills and waits for the child`, async () => {
    const spawn = Bun.spawn;
    const which = Bun.which;
    Bun.which = ((cmd: string) => cmd) as typeof Bun.which;
    let killed = false;
    let waited = false;
    let exit!: (code: number) => void;
    const exited = new Promise<number>((r) => { exit = r; }).then((code) => { waited = true; return code; });
    Bun.spawn = (() => ({
      stdout: stream(""), stderr: stream(""), exited,
      stdin: {
        write() { if (operation === "write") throw Error("broken pipe"); },
        end() { if (operation === "end") throw Error("broken pipe"); },
      },
      kill() { killed = true; exit(1); },
    })) as unknown as typeof Bun.spawn;
    try {
      await expect(runCliAgent("goose", "test")).rejects.toThrow("broken pipe");
      expect(killed).toBe(true);
      expect(waited).toBe(true);
    } finally { Bun.spawn = spawn; Bun.which = which; }
  });
}

const reply = JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "partial" }] } }) + "\n";

for (const cli of ["goose", "opencode"]) {
  test(`${cli}: nonzero exit rejects even when stdout/stderr contain text`, async () => {
    const spawn = Bun.spawn;
    const which = Bun.which;
    Bun.which = ((cmd: string) => cmd) as typeof Bun.which;
    Bun.spawn = (() => ({
      stdout: stream(cli === "goose" ? reply : "partial"), stderr: stream("private diagnostics"),
      exited: Promise.resolve(1), stdin: { write() {}, end() {} }, kill() {},
    })) as unknown as typeof Bun.spawn;
    try {
      await expect(runCliAgent(cli, "test")).rejects.toThrow("exited 1");
    } finally { Bun.spawn = spawn; Bun.which = which; }
  });
}

test("CLI timeout fails the turn even if the killed process exits zero", async () => {
  const spawn = Bun.spawn;
  const which = Bun.which;
  Bun.which = ((cmd: string) => cmd) as typeof Bun.which;
  let exited!: (code: number) => void;
  let close!: () => void;
  Bun.spawn = (() => ({
    stdout: new ReadableStream<Uint8Array>({ start(c) { close = () => c.close(); } }),
    stderr: stream(""), exited: new Promise<number>((r) => { exited = r; }),
    stdin: { write() {}, end() {} }, kill() { close(); exited(0); },
  })) as unknown as typeof Bun.spawn;
  try {
    await expect(runCliAgent("goose", "test", undefined, 5)).rejects.toThrow("timed out");
  } finally { Bun.spawn = spawn; Bun.which = which; }
});

test("CLI streaming error never becomes a successful assistant reply", async () => {
  const spawn = Bun.spawn;
  const which = Bun.which;
  Bun.which = ((cmd: string) => cmd) as typeof Bun.which;
  Bun.spawn = (() => ({
    stdout: stream('{"type":"error","error":"private diagnostics"}\n'), stderr: stream(""),
    exited: Promise.resolve(0), stdin: { write() {}, end() {} }, kill() {},
  })) as unknown as typeof Bun.spawn;
  try {
    await expect(runCliAgent("goose", "test")).rejects.toThrow("reported a failed turn");
  } finally { Bun.spawn = spawn; Bun.which = which; }
});

test("success without assistant text does not persist CLI banner or stderr", async () => {
  const spawn = Bun.spawn;
  const which = Bun.which;
  Bun.which = ((cmd: string) => cmd) as typeof Bun.which;
  Bun.spawn = (() => ({
    stdout: stream('banner\n{"type":"complete"}\n'), stderr: stream("private diagnostics"),
    exited: Promise.resolve(0), stdin: { write() {}, end() {} }, kill() {},
  })) as unknown as typeof Bun.spawn;
  try {
    expect(await runCliAgent("goose", "test")).toBe("");
  } finally { Bun.spawn = spawn; Bun.which = which; }
});
