import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTool, TOOLS } from "../src/agent/tools";
import type { ToolCtx } from "../src/agent/tools";
import { runToolLoop, type LoopMessage } from "../src/agent/loop";
import type { Provider } from "../src/agent/provider";
import { openWorkspace } from "../src/workspace";
import { turnBoundary } from "../src/agent/boundary";
import { recordApproval } from "../src/agent/approval";
import { initDb } from "../src/db";
import { upsertServer } from "../src/db/queries";
import { PIPELINE, PLAN_MODE_NOTICE, buildCliContextPrefix } from "../src/agent/policy";
import { MCP_TOOLS } from "../src/agent/mcp-catalog";
import { decryptField, isEncryptedEnvelope } from "../src/security/envelope";

const tmp = () => mkdtempSync(join(tmpdir(), "n3-"));

describe("plan_write", () => {
  test("saves a numbered plan with rollback under plans/, not docs/", async () => {
    const root = tmp();
    const ws = openWorkspace(root);
    const ctx = { ws, runId: "run-9" } as unknown as ToolCtx;
    const r = await runTool("plan_write", { steps: ["read_file server.properties", "write_file motd"], rollback: "restore the old file" }, ctx);
    expect(r.ok).toBe(true);
    const file = join(root, "plans", "plan-run-9.md");
    const rawBody = readFileSync(file, "utf8");
    expect(isEncryptedEnvelope(rawBody)).toBe(true);
    const body = decryptField(rawBody, "workspace.plan");
    expect(body).toContain("1. read_file server.properties");
    expect(body).toContain("2. write_file motd");
    expect(body).toContain("restore the old file");
    expect(existsSync(join(root, "docs", "plan-run-9.md"))).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  test("rejects a plan with no steps or no rollback", async () => {
    const ctx = { ws: openWorkspace(tmp()) } as unknown as ToolCtx;
    expect((await runTool("plan_write", { steps: [], rollback: "x" }, ctx)).ok).toBe(false);
    expect((await runTool("plan_write", { steps: ["a"], rollback: " " }, ctx)).ok).toBe(false);
  });

  test("is not destructive, so plan mode leaves it available", () => {
    const t = TOOLS.find((x) => x.schema.function.name === "plan_write")!;
    expect(t.destructive).toBeFalsy();
  });
});

describe("plan mode", () => {
  test("refuses every destructive native tool, even with approval flags set", async () => {
    const ctx = { planMode: true, runId: "r", interactiveApproval: false } as unknown as ToolCtx;
    for (const t of TOOLS.filter((x) => x.destructive)) {
      const r = await runTool(String(t.schema.function.name), {}, ctx);
      expect(r.ok).toBe(false);
      expect(r.content).toContain("plan mode is on");
    }
  });

  test("read-only tools still run", async () => {
    const ctx = { planMode: true, client: { readFile: async () => "line1\nline2" } } as unknown as ToolCtx;
    const r = await runTool("read_logs", {}, ctx);
    expect(r.ok).toBe(true);
  });
});

describe("destructive approval", () => {
  test("a headless task (no live run) can never run a destructive tool", async () => {
    let wrote = false;
    // Legacy blanket flag must have no effect.
    const ctx = { confirmDestructive: true, uuid: "u", client: { writeFile: async () => { wrote = true; } } } as unknown as ToolCtx;
    for (const t of TOOLS.filter((x) => x.destructive)) {
      const r = await runTool(String(t.schema.function.name), { path: "a", content: "b", command: "stop", signal: "stop" }, ctx);
      expect(r.ok).toBe(false);
      expect(r.content).toContain("BLOCKED");
    }
    expect(wrote).toBe(false);
  });

  test("a live run without an exact approval is blocked", async () => {
    const ctx = { runId: "r", interactiveApproval: false, uuid: "u", client: { writeFile: async () => null } } as unknown as ToolCtx;
    const r = await runTool("write_file", { path: "a", content: "b" }, ctx);
    expect(r.ok).toBe(false);
    expect(r.content).toContain("exact operator approval");
  });
});

describe("plan mode boundaries", () => {
  test("goose gets the MCP plan flag, opencode denies every destructive MCP tool", () => {
    const input = { panelUrl: "http://p", credentialsRef: "r", mcpExe: "C:/b/mcp.exe", planMode: true };
    expect(turnBoundary("goose", input).env.COALESCE_PLAN_MODE).toBe("1");
    expect(turnBoundary("goose", { ...input, planMode: false }).env.COALESCE_PLAN_MODE).toBeUndefined();
    const deny = JSON.parse(turnBoundary("opencode", input).env.OPENCODE_PERMISSION);
    expect(deny["coalesce_*"]).toBe("allow");
    for (const t of MCP_TOOLS.filter((x) => x.destructive)) expect(deny["coalesce_" + t.name]).toBe("deny");
    expect(deny.coalesce_get_server).toBeUndefined();
    const normalPerm = JSON.parse(turnBoundary("opencode", { ...input, planMode: false }).env.OPENCODE_PERMISSION);
    expect(normalPerm["coalesce_*"]).toBe("allow");
    for (const t of MCP_TOOLS.filter((x) => x.destructive)) expect(normalPerm["coalesce_" + t.name]).toBeUndefined();
    const ocConfig = JSON.parse(turnBoundary("opencode", { ...input, planMode: false }).env.OPENCODE_CONFIG_CONTENT);
    expect(ocConfig.mcp.coalesce.command).toEqual(["C:/b/mcp.exe"]);
    expect(ocConfig.permission["coalesce_*"]).toBe("allow");
  });

  test("an unrestricted CLI is told plan mode is advisory only", () => {
    const b = turnBoundary("some-cli", { panelUrl: "p", credentialsRef: "r", planMode: true });
    expect(b.gated).toBe(false);
    expect(b.disclosure).toContain("PLAN MODE IS ON");
    expect(b.disclosure).toContain("Advisory only");
  });

  test("every prompt carries the pipeline, and the notice only when on", () => {
    expect(PIPELINE).toContain("Understand");
    expect(PIPELINE).toContain("Review");
    expect(buildCliContextPrefix("u", {})).toContain(PIPELINE);
    expect(PLAN_MODE_NOTICE).toContain("does not pre-approve");
  });
});

/** Provider that replays scripted assistant messages and records what it was sent. */
function scripted(replies: unknown[], seen: LoopMessage[][] = []): Provider {
  let i = 0;
  return {
    chat: async (m: LoopMessage[]) => {
      seen.push(m.map((x) => ({ ...x })));
      return replies[Math.min(i++, replies.length - 1)] as never;
    },
    usage: () => undefined,
  } as unknown as Provider;
}
const call = (id: string, name: string, args: object = {}) => ({
  role: "assistant" as const,
  content: "",
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});
const done = (t: string) => ({ role: "assistant" as const, content: t });

describe("review nudge", () => {
  // A live run with both write_file calls pre-approved, exactly as the operator would.
  const db = initDb(join(tmp(), "t.db"));
  upsertServer(db, { name: "u", panelUrl: "https://example.invalid", uuid: "u", credentialsRef: "unused" });
  const ctx = {
    db,
    runId: "r",
    interactiveApproval: false,
    client: { writeFile: async () => null, readFile: async () => "ok" },
    uuid: "u",
  } as unknown as ToolCtx;
  const approveWrite = () => recordApproval(db, "u", "r", "write_file", { path: "a", content: "b" });

  test("a change with no read after it is nudged exactly once, then allowed to finish", async () => {
    approveWrite();
    const seen: LoopMessage[][] = [];
    const provider = scripted([call("1", "write_file", { path: "a", content: "b" }), done("done"), done("done anyway")], seen);
    const r = await runToolLoop(provider, ctx, [], 12);
    const nudges = r.newMessages.length;
    expect(r.finalContent).toBe("done anyway");
    expect(r.unverified).toBe(true);
    const sentNudge = seen.flat().filter((m) => m.role === "user" && String(m.content).startsWith("Review step"));
    expect(sentNudge.length).toBeGreaterThan(0);
    expect(nudges).toBeGreaterThan(0);
    // Exactly one nudge was injected into the live conversation.
    const last = seen[seen.length - 1];
    expect(last.filter((m) => m.role === "user" && String(m.content).startsWith("Review step")).length).toBe(1);
  });

  test("a read after the change satisfies the review: no nudge, verified", async () => {
    approveWrite();
    const seen: LoopMessage[][] = [];
    const provider = scripted([call("1", "write_file", { path: "a", content: "b" }), call("2", "read_file", { path: "a" }), done("verified")], seen);
    const r = await runToolLoop(provider, ctx, [], 12);
    expect(r.unverified).toBe(false);
    expect(seen.flat().some((m) => m.role === "user" && String(m.content).startsWith("Review step"))).toBe(false);
  });

  test("a read-only turn is never nudged", async () => {
    const provider = scripted([call("1", "read_file", { path: "a" }), done("fine")]);
    const r = await runToolLoop(provider, ctx, [], 12);
    expect(r.unverified).toBe(false);
    expect(r.finalContent).toBe("fine");
  });
});
