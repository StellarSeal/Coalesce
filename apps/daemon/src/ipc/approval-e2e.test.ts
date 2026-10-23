import { expect, test } from "bun:test";
import { initDb } from "../db/index";
import { startIpcServer } from "./server";
import { requestInteractiveApproval, resetPendingApprovals } from "../agent/approval";
import { runTool } from "../agent/tools";

const startServer = (token = "test-token") => {
  const db = initDb(":memory:");
  db.query(
    "INSERT INTO servers (name, panel_url, uuid, credentials_ref) VALUES ('Test Server', 'http://panel', 'srv-e2e-1', 'ref')"
  ).run();
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "srv-e2e-1", ipcPort: 0, logLevel: "error", ipcToken: token, devNoAuth: false },
    { db, shutdown: () => {} }
  );
  return { server, db, base: `http://localhost:${server.port}`, token };
};

test("approvals IPC endpoints require authentication", async () => {
  const { server, db, base } = startServer();
  try {
    expect((await fetch(`${base}/approvals/pending`)).status).toBe(401);
    expect((await fetch(`${base}/approvals`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${base}/approvals/dummy/grant`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${base}/approvals/dummy/deny`, { method: "POST" })).status).toBe(401);
  } finally {
    server.stop();
    db.close();
  }
});

test("approval pre-grant, interactive grant, tamper rejection, and one-use enforcement end-to-end", async () => {
  resetPendingApprovals();
  const { server, db, base, token } = startServer();
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    // 1. Pending list is initially empty
    const listRes = await fetch(`${base}/approvals/pending`, { headers: auth });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ data: [] });

    // 2. Pre-grant approval via POST /approvals
    const runId = "run-e2e-1";
    const postRes = await fetch(`${base}/approvals`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        serverUuid: "srv-e2e-1",
        runId,
        tool: "write_file",
        args: { path: "server.properties", content: "motd=Coalesce" },
      }),
    });
    expect(postRes.status).toBe(201);
    const postData = (await postRes.json()) as { data: { id: string } };
    expect(postData.data.id).toBeDefined();

    // 3. Execution via runTool consumes the approval
    let written = "";
    const client = {
      writeFile: async (_uuid: string, path: string, content: string) => {
        written = `${path}:${content}`;
      },
    };
    const ctx = {
      db,
      uuid: "srv-e2e-1",
      runId,
      requireExactApproval: true,
      interactiveApproval: false,
      client,
    } as any;

    const runRes = await runTool("write_file", { path: "server.properties", content: "motd=Coalesce" }, ctx);
    expect(runRes.ok).toBe(true);
    expect(written).toBe("server.properties:motd=Coalesce");

    // 4. Replay is rejected (strictly one-use)
    written = "";
    const replayRes = await runTool("write_file", { path: "server.properties", content: "motd=Coalesce" }, ctx);
    expect(replayRes.ok).toBe(false);
    expect(replayRes.content).toContain("requires exact operator approval");
    expect(written).toBe("");

    // 5. Interactive approval request via IPC grant
    const interactivePromise = requestInteractiveApproval(
      "srv-e2e-1",
      runId,
      "power",
      { signal: "restart" },
      5000
    );

    // Visible in pending list
    const pendingRes = await fetch(`${base}/approvals/pending`, { headers: auth });
    const pendingData = (await pendingRes.json()) as { data: Array<{ id: string; tool: string }> };
    expect(pendingData.data.length).toBe(1);
    expect(pendingData.data[0].tool).toBe("power");
    const approvalId = pendingData.data[0].id;

    // 6. Grant with mismatched arguments is rejected
    const badGrantRes = await fetch(`${base}/approvals/${approvalId}/grant`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        tool: "send_command", // wrong tool
      }),
    });
    expect(badGrantRes.status).toBe(400);
    const badGrantData = (await badGrantRes.json()) as { error: string };
    expect(badGrantData.error).toContain("tool name mismatch");

    // 7. Grant with matching arguments succeeds
    const goodGrantRes = await fetch(`${base}/approvals/${approvalId}/grant`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        serverUuid: "srv-e2e-1",
        runId,
        tool: "power",
        args: { signal: "restart" },
      }),
    });
    expect(goodGrantRes.status).toBe(200);
    expect(await interactivePromise).toBe(true);

    // 8. Subsequent grant fails because it is already consumed
    const replayGrantRes = await fetch(`${base}/approvals/${approvalId}/grant`, {
      method: "POST",
      headers: auth,
    });
    expect(replayGrantRes.status).toBe(400);

    // 9. Interactive deny flow
    const denyPromise = requestInteractiveApproval(
      "srv-e2e-1",
      runId,
      "power",
      { signal: "kill" },
      5000
    );
    const pendingList2 = (await (await fetch(`${base}/approvals/pending`, { headers: auth })).json()) as {
      data: Array<{ id: string }>;
    };
    expect(pendingList2.data.length).toBe(1);
    const denyId = pendingList2.data[0].id;

    const denyRes = await fetch(`${base}/approvals/${denyId}/deny`, {
      method: "POST",
      headers: auth,
    });
    expect(denyRes.status).toBe(200);
    expect(await denyPromise).toBe(false);
  } finally {
    resetPendingApprovals();
    server.stop();
    db.close();
  }
});
