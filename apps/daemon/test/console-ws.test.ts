import { expect, spyOn, test } from "bun:test";
import { ConsoleStream } from "../src/api/console-ws";
import { PterodactylClient } from "../src/api/pterodactyl";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(mode: "delay" | "reject" | "close" | "silent" = "delay") {
  const frames: string[] = [];
  let connections = 0;
  let auths = 0;
  let disconnect = () => {};
  const server = Bun.serve({
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("upgrade required", { status: 400 });
    },
    websocket: {
      open(ws) { connections++; disconnect = () => ws.close(); },
      message(ws, raw) {
        const frame = JSON.parse(String(raw));
        frames.push(frame.event);
        if (frame.event === "auth") {
          auths++;
          if (mode === "close") ws.close();
          else if (mode === "reject") ws.send(JSON.stringify({ event: "jwt error", args: ["secret diagnostic"] }));
          else if (mode === "delay") setTimeout(() => ws.send(JSON.stringify({ event: "auth success" })), 30);
        } else if (frame.event === "send logs") {
          ws.send(JSON.stringify({ event: "console output", args: ["test log"] }));
          ws.send(JSON.stringify({ event: "stats", args: ['{"cpu_absolute":1}'] }));
        } else if (frame.event === "send command") {
          ws.send(JSON.stringify({ event: "token expiring" }));
          ws.send(JSON.stringify({ event: "token expiring" }));
        }
      },
    },
  });
  const client = new PterodactylClient("http://localhost", "test-key");
  spyOn(client, "getWebsocketToken").mockImplementation(async () => ({
    token: "test-token", socket: `ws://127.0.0.1:${server.port}`,
  }));
  const lines: string[] = [];
  const stats: unknown[] = [];
  const stream = new ConsoleStream(client, "test", { onLine: (line) => lines.push(line), onStats: (s) => stats.push(s) });
  return { stream, frames, lines, stats, disconnect: () => disconnect(), connections: () => connections, auths: () => auths, clean() { stream.stop(); server.stop(true); } };
}

test("start waits for authentication; logs, stats and single-flight reauth work", async () => {
  const f = fixture();
  try {
    let ready = false;
    const pending = f.stream.start();
    expect(f.stream.start()).toBe(pending);
    const start = pending.then(() => { ready = true; });
    await sleep(10);
    expect(ready).toBe(false);
    expect(() => f.stream.requestLogs()).toThrow("not authenticated");
    await start;
    f.stream.requestLogs();
    await sleep(20);
    expect(f.frames).toEqual(["auth", "send logs"]);
    expect(f.lines).toEqual(["test log"]);
    expect(f.stats).toEqual([{ cpu_absolute: 1 }]);
    f.stream.sendCommand("local-test-only");
    await sleep(15);
    expect(() => f.stream.sendCommand("not sent")).toThrow("not authenticated");
    await expect(f.stream.start()).rejects.toThrow("refreshing");
    await sleep(50);
    expect(f.auths()).toBe(2);
    f.stream.requestLogs();
  } finally { f.clean(); }
});

for (const mode of ["reject", "close"] as const) {
  test(`initial ${mode} rejects without orphan reconnect`, async () => {
    const f = fixture(mode);
    try {
      await expect(f.stream.start()).rejects.toThrow(mode === "reject" ? "authentication rejected" : "closed before authentication");
      await sleep(5_100);
      expect(f.connections()).toBe(1);
      expect(f.frames).toEqual(["auth"]);
    } finally { f.clean(); }
  }, 7_000);
}

test("authentication timeout rejects and stop prevents restart", async () => {
  const f = fixture("silent");
  try {
    await expect(f.stream.start()).rejects.toThrow("authentication timed out");
    f.stream.stop();
    await expect(f.stream.start()).rejects.toThrow("stopped");
  } finally { f.clean(); }
}, 12_000);

test("reconnect authenticates before replay; stop cancels the next retry", async () => {
  const f = fixture();
  try {
    await f.stream.start();
    f.disconnect();
    await sleep(30);
    expect(() => f.stream.sendCommand("not sent")).toThrow("not authenticated");
    await sleep(5_150);
    expect(f.connections()).toBe(2);
    expect(f.frames).toEqual(["auth", "auth", "send logs"]);
    f.disconnect();
    await sleep(30);
    f.stream.stop();
    await sleep(5_100);
    expect(f.connections()).toBe(2);
  } finally { f.clean(); }
}, 12_000);

test("stop cancels an outstanding handshake", async () => {
  const f = fixture("silent");
  try {
    const start = f.stream.start();
    await sleep(20);
    f.stream.stop();
    await expect(start).rejects.toThrow("stopped");
    expect(() => f.stream.requestLogs()).toThrow("not authenticated");
  } finally { f.clean(); }
});
