import { expect, test } from "bun:test";
import { initDb } from "../db";
import {
  canonicalizeArgs,
  recordApproval,
  consumeApproval,
  requestInteractiveApproval,
  grantPendingApproval,
  denyPendingApproval,
  listPendingApprovals,
  resetPendingApprovals,
} from "./approval";
import { runTool } from "./tools";

test("canonicalizeArgs produces identical strings regardless of object key order", () => {
  const obj1 = { b: 2, a: 1, c: { y: "hello", x: [3, 2, 1] } };
  const obj2 = { a: 1, c: { x: [3, 2, 1], y: "hello" }, b: 2 };
  expect(canonicalizeArgs(obj1)).toBe(canonicalizeArgs(obj2));
  expect(canonicalizeArgs(obj1)).toBe('{"a":1,"b":2,"c":{"x":[3,2,1],"y":"hello"}}');
});

test("exact approval matches server, run, tool, and canonical arguments, and is strictly one-use", () => {
  const db = initDb(":memory:");
  try {
    const serverUuid = "test-server-1";
    const runId = "test-run-1";
    const tool = "write_file";
    const args = { path: "server.properties", content: "motd=Test Server" };

    // Record server in servers table first (FK enforcement)
    db.query(
      "INSERT INTO servers (name, panel_url, uuid, credentials_ref) VALUES ('test', 'http://panel', ?, 'ref')"
    ).run(serverUuid);

    const approvalId = recordApproval(db, serverUuid, runId, tool, args);
    expect(approvalId).toBeDefined();

    // 1. Exact match consumes successfully
    const firstConsume = consumeApproval(db, serverUuid, runId, tool, {
      content: "motd=Test Server",
      path: "server.properties",
    });
    expect(firstConsume).toBe(true);

    // 2. Replay with the same parameters fails (one-use)
    const replayConsume = consumeApproval(db, serverUuid, runId, tool, args);
    expect(replayConsume).toBe(false);

    // 3. Changed arguments fail
    recordApproval(db, serverUuid, runId, tool, args);
    const changedArgsConsume = consumeApproval(db, serverUuid, runId, tool, {
      path: "server.properties",
      content: "motd=Hacked Server",
    });
    expect(changedArgsConsume).toBe(false);

    // 4. Changed serverUuid fails
    const changedServerConsume = consumeApproval(db, "other-server", runId, tool, args);
    expect(changedServerConsume).toBe(false);

    // 5. Changed runId fails
    const changedRunConsume = consumeApproval(db, serverUuid, "other-run", tool, args);
    expect(changedRunConsume).toBe(false);
  } finally {
    db.close();
  }
});

test("interactive approval grants and denies resolve as expected", async () => {
  resetPendingApprovals();
  const serverUuid = "srv-interactive";
  const runId = "run-interactive";
  const tool = "send_command";
  const args = { command: "reload confirm" };

  // 1. Grant flow with matching parameters
  const reqPromise = requestInteractiveApproval(serverUuid, runId, tool, args, 2000);
  const pendingList = listPendingApprovals();
  expect(pendingList.length).toBe(1);
  const pendingId = pendingList[0].id;

  // Invalid ID fails
  const invalidRes = grantPendingApproval("non-existent-id");
  expect(invalidRes.ok).toBe(false);

  // Mismatch fails
  const mismatchRes = grantPendingApproval(pendingId, undefined, {
    tool: "power", // wrong tool
  });
  expect(mismatchRes.ok).toBe(false);
  expect(mismatchRes.reason).toBe("tool name mismatch");

  // Valid grant succeeds
  const validRes = grantPendingApproval(pendingId, undefined, {
    serverUuid,
    runId,
    tool,
    args,
  });
  expect(validRes.ok).toBe(true);
  const grantResult = await reqPromise;
  expect(grantResult).toBe(true);
  expect(listPendingApprovals().length).toBe(0);

  // 2. Deny flow
  const denyPromise = requestInteractiveApproval(serverUuid, runId, tool, args, 2000);
  const pendingList2 = listPendingApprovals();
  expect(pendingList2.length).toBe(1);
  const denyId = pendingList2[0].id;

  const denied = denyPendingApproval(denyId);
  expect(denied).toBe(true);
  const denyResult = await denyPromise;
  expect(denyResult).toBe(false);
  expect(listPendingApprovals().length).toBe(0);

  // 3. Timeout flow
  const timeoutPromise = requestInteractiveApproval(serverUuid, runId, tool, args, 50);
  const timeoutResult = await timeoutPromise;
  expect(timeoutResult).toBe(false);
  expect(listPendingApprovals().length).toBe(0);

  resetPendingApprovals();
});

test("runTool enforces exact approval for destructive actions", async () => {
  const db = initDb(":memory:");
  try {
    const serverUuid = "srv-tools";
    const runId = "run-tools-1";
    db.query(
      "INSERT INTO servers (name, panel_url, uuid, credentials_ref) VALUES ('test', 'http://panel', ?, 'ref')"
    ).run(serverUuid);

    let commandSent = "";
    const client = {
      sendCommand: async (_uuid: string, cmd: string) => {
        commandSent = cmd;
      },
    };

    const ctx = {
      db,
      uuid: serverUuid,
      runId,
      requireExactApproval: true,
      interactiveApproval: false, // non-interactive test
      confirmDestructive: false,
      client,
    } as any;

    // 1. Without approval -> BLOCKED
    const res1 = await runTool("send_command", { command: "stop" }, ctx);
    expect(res1.ok).toBe(false);
    expect(res1.content).toContain("requires exact operator approval");
    expect(commandSent).toBe("");

    // 2. Pre-approve the exact call -> executes
    recordApproval(db, serverUuid, runId, "send_command", { command: "stop" });
    const res2 = await runTool("send_command", { command: "stop" }, ctx);
    expect(res2.ok).toBe(true);
    expect(res2.content).toBe("sent: stop");
    expect(commandSent).toBe("stop");

    // 3. Replay without new approval -> BLOCKED
    commandSent = "";
    const res3 = await runTool("send_command", { command: "stop" }, ctx);
    expect(res3.ok).toBe(false);
    expect(res3.content).toContain("requires exact operator approval");
    expect(commandSent).toBe("");

    // 4. Pre-approve with different args -> executing other args BLOCKED
    recordApproval(db, serverUuid, runId, "send_command", { command: "say approved" });
    const res4 = await runTool("send_command", { command: "say malicious" }, ctx);
    expect(res4.ok).toBe(false);
    expect(res4.content).toContain("requires exact operator approval");
  } finally {
    db.close();
  }
});
