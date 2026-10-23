// I5: per-server custom instructions — prompt injection in all three paths,
// server-side validation with bounds, effective prompt preview (labeled,
// policy read-only, nonsecret), and the per-run settings snapshot.

import { test, expect } from "bun:test";
import { initDb } from "../db/index";
import { createRun, createSession, upsertServer } from "../db/queries";
import { buildSystemPrompt } from "./loop";
import { buildSessionSystemPrompt } from "../session/index";
import { buildCliContextPrefix } from "./policy";
import { startIpcServer } from "../ipc/server";
import { ensureWorkspace, openWorkspace, readSetup, writeSetup } from "../workspace";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UUID = "aaaa1111-2222-3333-4444-555566667777";

// Route tests use ensureWorkspace → redirect the workspace root to a temp dir
// so nothing is created inside the repository.
process.env.COALESCE_WORKSPACES = mkdtempSync(join(tmpdir(), "coalesce-i5-ws-"));

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "coalesce-i5-"));
}

test("custom instructions reach all three prompt paths", () => {
  const db = initDb(":memory:");
  const root = tmpRoot();
  try {
    upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: UUID, credentialsRef: "r" });
    const ws = ensureWorkspace(db, UUID);
    const setup = readSetup(ws);
    setup.instructions = "Always show the config diff before applying.";
    writeSetup(ws, setup);

    const session = buildSessionSystemPrompt(db, ws, UUID);
    expect(session).toContain("Operator custom instructions (per-server):");
    expect(session).toContain("Always show the config diff before applying.");

    const task = buildSystemPrompt(db, UUID, ws);
    expect(task).toContain("Operator custom instructions (per-server):");
    expect(task).toContain("Always show the config diff before applying.");

    const cli = buildCliContextPrefix(UUID, setup);
    expect(cli).toContain("Operator custom instructions:");
    expect(cli).toContain("Always show the config diff before applying.");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace POST validates field types and size bounds server-side", async () => {
  const db = initDb(":memory:");
  const root = tmpRoot();
  const server = startIpcServer(
    { panelUrl: "", serverUuid: UUID, ipcPort: 0, logLevel: "error", ipcToken: "", devNoAuth: true },
    { db, shutdown: () => {} }
  );
  try {
    const base = `http://localhost:${server.port}`;
    upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: UUID, credentialsRef: "r" });
    ensureWorkspace(db, UUID);

    const tooBig = await fetch(`${base}/workspace/${UUID}`, {
      method: "POST",
      body: JSON.stringify({ instructions: "x".repeat(8001) }),
    });
    expect(tooBig.status).toBe(400);
    expect(await tooBig.text()).toContain("8000");

    const wrongType = await fetch(`${base}/workspace/${UUID}`, {
      method: "POST",
      body: JSON.stringify({ instructions: 42 }),
    });
    expect(wrongType.status).toBe(400);

    const ok = await fetch(`${base}/workspace/${UUID}`, {
      method: "POST",
      body: JSON.stringify({ instructions: "Be terse.", description: "SMP box" }),
    });
    expect(ok.status).toBe(200);

    const got = await fetch(`${base}/workspace/${UUID}`);
    const data = (await got.json()).data.setup as Record<string, string>;
    expect(data.instructions).toBe("Be terse.");
    expect(data.description).toBe("SMP box");
  } finally {
    server.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("prompt preview is labeled, policy read-only, settings nonsecret", async () => {
  const db = initDb(":memory:");
  const root = tmpRoot();
  const server = startIpcServer(
    { panelUrl: "", serverUuid: UUID, ipcPort: 0, logLevel: "error", ipcToken: "", devNoAuth: true },
    { db, shutdown: () => {} }
  );
  try {
    const base = `http://localhost:${server.port}`;
    upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: UUID, credentialsRef: "r" });
    const ws = ensureWorkspace(db, UUID);
    writeSetup(ws, { instructions: "Prefer diffs." });

    const missing = await fetch(`${base}/workspace/no-such-server/prompt-preview`);
    expect(missing.status).toBe(404);

    const res = await fetch(`${base}/workspace/${UUID}/prompt-preview`);
    expect(res.status).toBe(200);
    const data = (await res.json()).data as {
      native: { systemPrompt: string };
      cli: { prefix: string };
      settings: Record<string, unknown>;
      sections: { label: string; source: string; readOnly: boolean }[];
    };

    expect(data.native.systemPrompt).toContain("Prefer diffs.");
    expect(data.cli.prefix).toContain("Prefer diffs.");
    expect(data.cli.prefix).not.toContain("hidden system prompt");

    const policy = data.sections.find((s) => s.label === "Target policy");
    expect(policy?.readOnly).toBe(true);
    expect(data.sections.some((s) => s.label === "Custom instructions" && !s.readOnly)).toBe(true);

    // Nonsecret: no key material ever appears in the snapshot.
    expect(data.settings.apiKey).toBeUndefined();
    expect(JSON.stringify(data.settings)).not.toContain("apiKey");
  } finally {
    server.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("run rows snapshot nonsecret effective settings at start", () => {
  const db = initDb(":memory:");
  try {
    upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: UUID, credentialsRef: "r" });
    const sessionId = createSession(db, UUID, "s").id;
    const runId = createRun(db, sessionId, UUID, {
      configured: true,
      provider: "env",
      model: "gpt-4o",
      baseUrl: null,
      source: "env",
      instructionsChars: 12,
    });
    const row = db
      .query("SELECT settings FROM chat_runs WHERE id = ?")
      .get(runId) as { settings: string | null };
    expect(row.settings).not.toBeNull();
    const snap = JSON.parse(row.settings as string) as Record<string, unknown>;
    expect(snap.model).toBe("gpt-4o");
    expect(snap.instructionsChars).toBe(12);
    expect("apiKey" in snap).toBe(false);
  } finally {
    db.close();
  }
});
