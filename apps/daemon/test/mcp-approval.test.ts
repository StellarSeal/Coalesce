import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer } from "../src/db/queries";
import { denyPendingApproval, grantPendingApproval, listPendingApprovals, resetPendingApprovals } from "../src/agent/approval";
import { handleMcpApproval, issueTurnToken, revokeTurnToken } from "../src/agent/mcp-approval";

afterEach(() => resetPendingApprovals());

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mcpa-"));
  const db = initDb(join(dir, "c.db"));
  upsertServer(db, { uuid: "8e51b8e8", name: "s", panelUrl: "http://p", credentialsRef: "r" } as never);
  return { db, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const args = { uuid: "8e51b8e8-458b-4849-b09d-162e274b789a", path: "a.txt", content: "x" };
const settle = () => new Promise((r) => setTimeout(r, 5));

describe("MCP approval bridge", () => {
  test("operator grant approves exactly that call", async () => {
    const { db, done } = setup();
    const token = issueTurnToken({ serverUuid: "8e51b8e8", runId: "sess-1", planMode: false });
    const pending = handleMcpApproval(db, { token, tool: "file_write", args });
    await settle();
    const [p] = listPendingApprovals();
    expect(p.tool).toBe("file_write");
    expect(p.runId).toBe("sess-1");
    expect(grantPendingApproval(p.id).ok).toBe(true);
    expect((await pending).body.approved).toBe(true);
    done();
  });

  test("operator deny and timeout both answer not approved", async () => {
    const { db, done } = setup();
    const token = issueTurnToken({ serverUuid: "8e51b8e8", runId: "sess-1", planMode: false });
    const denied = handleMcpApproval(db, { token, tool: "file_write", args });
    await settle();
    denyPendingApproval(listPendingApprovals()[0].id);
    expect((await denied).body.approved).toBe(false);
    expect((await handleMcpApproval(db, { token, tool: "power", args: { uuid: "8e51b8e8" } }, 20)).body.approved).toBe(false);
    done();
  });

  test("unknown, revoked and malformed requests never reach the operator", async () => {
    const { db, done } = setup();
    expect((await handleMcpApproval(db, { token: "nope", tool: "file_write", args })).status).toBe(401);
    expect((await handleMcpApproval(db, null)).status).toBe(400);
    expect((await handleMcpApproval(db, { token: "t", tool: "file_write" })).status).toBe(400);
    const token = issueTurnToken({ serverUuid: "8e51b8e8", runId: "sess-1", planMode: false });
    revokeTurnToken(token);
    expect((await handleMcpApproval(db, { token, tool: "file_write", args })).status).toBe(401);
    expect(listPendingApprovals()).toEqual([]);
    done();
  });

  test("plan mode, read-only tools and other servers are refused without a prompt", async () => {
    const { db, done } = setup();
    const plan = issueTurnToken({ serverUuid: "8e51b8e8", runId: "s", planMode: true });
    expect((await handleMcpApproval(db, { token: plan, tool: "file_write", args })).status).toBe(403);
    const token = issueTurnToken({ serverUuid: "8e51b8e8", runId: "s", planMode: false });
    expect((await handleMcpApproval(db, { token, tool: "get_server", args })).status).toBe(400);
    const other = await handleMcpApproval(db, { token, tool: "file_write", args: { ...args, uuid: "786d3a9e-e0fe-491d-a6ad-a916bf5e1ce7" } });
    expect(other.status).toBe(403);
    const partial = await handleMcpApproval(db, { token, tool: "file_write", args: { ...args, uuid: "8e51b8e8-other" } }, 10);
    expect(partial.status).toBe(403);
    const noRun = issueTurnToken({ serverUuid: "8e51b8e8", runId: "", planMode: false });
    expect((await handleMcpApproval(db, { token: noRun, tool: "file_write", args }, 10)).status).toBe(401);
    revokeTurnToken(noRun);
    expect(listPendingApprovals()).toEqual([]);
    done();
  });

  test("ending the turn denies an approval still waiting", async () => {
    const { db, done } = setup();
    const token = issueTurnToken({ serverUuid: "8e51b8e8", runId: "sess-2", planMode: false });
    const pending = handleMcpApproval(db, { token, tool: "file_write", args });
    await settle();
    revokeTurnToken(token);
    expect((await pending).body.approved).toBe(false);
    done();
  });
});
