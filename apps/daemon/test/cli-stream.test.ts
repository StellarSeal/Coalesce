import { expect, test } from "bun:test";
import { parseCliStream, killTree, runCliAgent, type CliStreamEvent } from "../src/agent/detect";

const ndjson = (events: unknown[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      const enc = new TextEncoder();
      for (const e of events) c.enqueue(enc.encode(JSON.stringify(e) + "\n"));
      c.close();
    },
  });

const assistant = (content: unknown[]) => ({ type: "message", message: { role: "assistant", content } });
const text = (t: string) => ({ type: "text", text: t });
const toolReq = (id: string) => ({ type: "toolRequest", id, toolCall: { value: { name: "coalesce__files_read", path: "/x" } } });
const toolRes = (id: string) => ({ type: "toolResponse", id, toolResult: { status: "success" } });

test("pre-tool narration streams as thought paragraphs; reply is the trailing segment", async () => {
  const events: { kind: string; text?: string }[] = [];
  const stream = ndjson([
    { type: "info" }, // banner noise
    assistant([text("Let me look at the file.")]),
    assistant([toolReq("c1")]),
    assistant([toolRes("c1")]),
    assistant([text("The value is ")]),
    assistant([text("42.")]),
  ]);
  const reply = await parseCliStream(stream, "goose", (ev) => events.push(ev as never));
  expect(reply).toBe("The value is 42.");
  // The pre-tool segment streams live as text, then is reclassified as one
  // thought when the tool starts; the reply streams after the tool result.
  const thoughtIdx = events.findIndex((e) => e.kind === "thought");
  const toolIdx = events.findIndex((e) => e.kind === "tool");
  expect(thoughtIdx).toBeGreaterThan(-1);
  expect(toolIdx).toBe(thoughtIdx + 1);
  expect(events.filter((e) => e.kind === "thought")).toHaveLength(1);
  expect(events[thoughtIdx].text).toBe("Let me look at the file.");
  // Reply segments never carry the flushed narration; the last is the reply.
  const texts = events.filter((e) => e.kind === "text").map((e) => e.text);
  expect(texts.at(-1)).toBe(reply);
  expect(texts.some((t) => t?.includes("Let me look"))).toBe(true); // streamed live first
  expect(texts.slice(texts.findIndex((t) => t === "The value is ")).every((t) => !t?.includes("Let me look"))).toBe(true);
  expect(events.filter((e) => e.kind === "thought").map((e) => e.text)).toEqual(["Let me look at the file."]);
});

test("toolless turns emit no thoughts and stream the whole text", async () => {
  const events: { kind: string }[] = [];
  const reply = await parseCliStream(ndjson([assistant([text("plain reply")])]), "goose", (ev) =>
    events.push(ev as never)
  );
  expect(reply).toBe("plain reply");
  expect(events.length).toBeGreaterThan(0);
  expect(events.every((e) => e.kind === "text")).toBe(true);
});

test("killTree reaps a child tree, not just the root (orphan sidecars hang pipes)", async () => {
  // child spawns a grandchild that would outlive it (10s sleep), then both are
  // killed through the root pid alone.
  const child = Bun.spawn([process.execPath, "-e", `
    const { spawn } = require("node:child_process");
    const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
    console.log(String(grand.pid));
    setTimeout(() => {}, 10000);
  `], { stdout: "pipe", stderr: "ignore" });
  const reader = child.stdout.getReader();
  let buf = "";
  while (!buf.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value, { stream: true });
  }
  reader.releaseLock();
  const grandPid = Number(buf.trim());
  expect(Number.isInteger(grandPid)).toBe(true);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  expect(alive(grandPid)).toBe(true);
  killTree(child.pid);
  await child.exited;
  // The grandchild may take a moment to receive the tree kill.
  for (let i = 0; i < 20 && alive(grandPid); i++) await new Promise((r) => setTimeout(r, 100));
  expect(alive(grandPid)).toBe(false);
});

test("runCliAgent refuses an unknown CLI instead of spawning", async () => {
  await expect(runCliAgent("nope", "hi")).rejects.toThrow("unknown agent cli");
});
