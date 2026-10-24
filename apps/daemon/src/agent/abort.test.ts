// P2: abort signal threads from the HTTP requester through the session turn to
// the provider stream. A disconnect mid-stream stops the loop (billing stops).

import { test, expect } from "bun:test";
import { runToolLoop } from "./loop";
import { initDb } from "../db";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createSession, upsertServer } from "../db/queries";
import { runSessionTurn } from "../session";
import type { Provider } from "./provider";

test("runToolLoop aborts when signal fires mid-provider-call", async () => {
  const ac = new AbortController();
  let chatCalls = 0;
  const provider = {
    chat: async (_m: unknown, _t: unknown, _d: unknown, signal?: AbortSignal) => {
      chatCalls++;
      if (signal) {
        // simulate a long stream that respects the abort
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      return { role: "assistant", content: "should not reach" };
    },
  } as unknown as Provider;
  const ctx = { uuid: "u", client: {} } as never;

  const p = runToolLoop(provider, ctx, [{ role: "user", content: "q" }], 12, "task", undefined, ac.signal);
  // abort after 50ms — mid-provider-call
  setTimeout(() => ac.abort(), 50);
  await expect(p).rejects.toThrow("aborted");
  expect(chatCalls).toBe(1); // one call, aborted — no retry
});

test("runSessionTurn threads the signal and marks the run failed on abort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p2-abort-"));
  const db = initDb(join(dir, "test.db"));
  upsertServer(db, { name: "s", panelUrl: "http://p", uuid: "u1", credentialsRef: "r" });
  const session = createSession(db, "u1", "test");

  const ac = new AbortController();
  const provider = {
    chat: async (_m: unknown, _t: unknown, _d: unknown, signal?: AbortSignal) => {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 5000);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
      return { role: "assistant", content: "never" };
    },
  } as unknown as Provider;
  const ctx = { uuid: "u1", client: {}, ws: { root: dir, filesDir: dir, docsDir: dir, setupFile: join(dir, "setup.json") } } as never;

  // providerStatus will fail (no llm config) — but the abort should happen first
  // since the signal fires during the provider call, not the status check.
  // Actually providerStatus runs BEFORE the loop... let me set the env.
  process.env.COALESCE_LLM_API_KEY = "test-key";

  const deps = { db, provider, ctx, sessionId: session.id, signal: ac.signal };
  const p = runSessionTurn(deps, "test prompt");
  setTimeout(() => ac.abort(), 50);
  await expect(p).rejects.toThrow("aborted");

  // run row should be marked failed
  const run = db.query("SELECT state FROM chat_runs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1").get(session.id) as { state: string };
  expect(run.state).toBe("failed");

  delete process.env.COALESCE_LLM_API_KEY;
  db.close();
});
