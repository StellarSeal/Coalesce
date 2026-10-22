// WS resume: a reconnecting client sends its watermark (last seen seq) on the
// auth frame and receives the buffered events it missed; the attach ack carries
// the daemon process epoch so the client can detect a restarted daemon.

import { test, expect } from "bun:test";
import { initDb } from "../db/index";
import { startIpcServer } from "./server";
import { emitAgentEvent, onAgentEvent } from "../agent/events";

const start = (ipcToken: string) => {
  const db = initDb(":memory:");
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "", ipcPort: 0, logLevel: "error", ipcToken, devNoAuth: false },
    { db, shutdown: () => {} }
  );
  return { server, db };
};

test("agent ws replays buffered events past a watermark, ack carries epoch", async () => {
  const { server, db } = start("secret-token");
  try {
    // Module seq is shared across test files — record absolute seqs, don't assume.
    const seqs: number[] = [];
    const un = onAgentEvent((e) => seqs.push(e.seq));
    emitAgentEvent({ type: "agent:status", taskId: "r", status: "1" });
    emitAgentEvent({ type: "agent:status", taskId: "r", status: "2" });
    emitAgentEvent({ type: "agent:status", taskId: "r", status: "3" });
    un();
    const [s1, s2, s3] = seqs;

    const ws = new WebSocket(`ws://localhost:${server.port}/agent`);
    const frames: Record<string, unknown>[] = [];
    const opened = new Promise<void>((r) => {
      ws.onopen = () => r();
    });
    ws.onmessage = (ev) => {
      frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    await opened;
    ws.send(JSON.stringify({ type: "auth", token: "secret-token", lastSeq: s1 }));

    const waitFor = (pred: () => boolean) =>
      new Promise<void>((r) => {
        const t = setInterval(() => {
          if (pred()) {
            clearInterval(t);
            r();
          }
        }, 10);
      });
    await waitFor(() => frames.some((f) => f.seq === s3)); // replay arrived

    // Live emission after attach flows through the same socket.
    emitAgentEvent({ type: "agent:status", taskId: "r", status: "4" });
    await waitFor(() => frames.some((f) => f.seq === s3 + 1));
    ws.close();

    const ack = frames[0];
    expect(ack.seq).toBeUndefined();
    expect(typeof ack.epoch).toBe("number");
    const delivered = frames.map((f) => f.seq).filter((s) => typeof s === "number");
    expect(delivered).toEqual([s2, s3, s3 + 1]); // s1 behind watermark → not replayed
  } finally {
    server.stop();
    db.close();
  }
});

test("wrong-token socket is closed before any replay is sent", async () => {
  const { server, db } = start("secret-token");
  try {
    const seqs: number[] = [];
    const un = onAgentEvent((e) => seqs.push(e.seq));
    emitAgentEvent({ type: "agent:status", taskId: "r", status: "1" });
    un();

    const ws = new WebSocket(`ws://localhost:${server.port}/agent`);
    const frames: unknown[] = [];
    const closed = new Promise<boolean>((r) => {
      ws.onclose = () => r(true);
    });
    ws.onmessage = (ev) => frames.push(JSON.parse(String(ev.data)));
    await new Promise<void>((r) => {
      ws.onopen = () => r();
    });
    ws.send(JSON.stringify({ type: "auth", token: "wrong", lastSeq: 0 }));
    expect(await closed).toBe(true);
    expect(frames).toEqual([]); // no ack, no replayed events
  } finally {
    server.stop();
    db.close();
  }
});
