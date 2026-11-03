import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { warmupAll, warmupState } from "../src/agent/warmup";

test("startup warm-up never launches agent CLI model probes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-warmup-"));
  const db = initDb(join(dir, "t.db"));
  try {
    await warmupAll(db);
    expect(warmupState("native")).toBeDefined();
    for (const id of ["goose", "opencode", "claude", "codex", "antigravity", "crush"]) {
      expect(warmupState(`cli:${id}`)).toBeUndefined();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
