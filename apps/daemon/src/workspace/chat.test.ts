import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureChatDirectory, openWorkspace } from "./index";
import { runCliAgent } from "../agent/detect";

test("chat folder isolates sessions; traversal and parent junction escape are refused before writes", () => {
  const root = mkdtempSync(join(tmpdir(), "coalesce-chat-"));
  try {
    const ws = openWorkspace(join(root, "workspace"));
    expect(ensureChatDirectory(ws, "first")).toBe(join(ws.root, "chats", "first"));
    expect(ensureChatDirectory(ws, "second")).not.toBe(ensureChatDirectory(ws, "first"));
    expect(() => ensureChatDirectory(ws, "../escape")).toThrow("invalid conversation id");
    const outside = join(root, "outside");
    mkdirSync(outside);
    rmSync(join(ws.root, "chats"), { recursive: true });
    symlinkSync(outside, join(ws.root, "chats"), "junction");
    expect(() => ensureChatDirectory(ws, "escape")).toThrow("escapes server workspace");
    expect(existsSync(join(outside, "escape"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI spawn receives explicit conversation cwd without changing daemon cwd", async () => {
  const spawn = Bun.spawn; const which = Bun.which; const original = process.cwd();
  Bun.which = ((cmd: string) => cmd) as typeof Bun.which;
  let cwd: string | undefined;
  Bun.spawn = ((_argv: unknown, options: { cwd?: string }) => {
    cwd = options.cwd;
    return { stdout: new Response("reply").body, stderr: new Response("").body,
      stdin: { write() {}, end() {} }, exited: Promise.resolve(0), kill() {} };
  }) as unknown as typeof Bun.spawn;
  try {
    expect(await runCliAgent("opencode", "hi", undefined, undefined, undefined, [], "server-chat-cwd")).toBe("reply");
    expect(cwd).toBe("server-chat-cwd"); expect(process.cwd()).toBe(original);
  } finally { Bun.spawn = spawn; Bun.which = which; }
});
