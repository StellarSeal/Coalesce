// Conversation mirroring: 1 Coalesce session = 1 backend CLI session.
// Live round-trip (real goose, real LLM) runs only with COALESCE_LIVE_CLI=1 and
// ALWAYS purges its backend session in `finally`, pass or fail.

import { test, expect } from "bun:test";
import { sessionArgs, backendName, resolveRef, deleteBackendSession, backendSessionExists } from "./cli-session";
import { runCliAgent, resolveCmd } from "./detect";

test("sessionArgs: start named, then resume the stored ref", () => {
  expect(sessionArgs("goose", "abc", null)).toEqual(["-n", "coalesce-abc"]);
  expect(sessionArgs("goose", "abc", "coalesce-abc")).toEqual(["-n", "coalesce-abc", "-r"]);
  expect(sessionArgs("opencode", "abc", null)).toEqual(["--title", "coalesce-abc"]);
  expect(sessionArgs("opencode", "abc", "ses_1")).toEqual(["--session", "ses_1"]);
  expect(sessionArgs("claude", "abc", null)).toEqual([]); // unverified CLIs: no flags
});

const live = process.env.COALESCE_LIVE_CLI === "1" && resolveCmd("goose") !== null;

test.skipIf(!live)(
  "goose live: two turns share one backend session; delete purges it",
  async () => {
    const id = `test-${crypto.randomUUID()}`;
    let ref: string | null = null;
    try {
      await runCliAgent("goose", "Remember the word KIWI. Reply only: OK", undefined, 180_000, undefined, sessionArgs("goose", id, null));
      ref = await resolveRef("goose", id);
      expect(ref).toBe(backendName(id));
      const reply = await runCliAgent("goose", "Which word did I ask you to remember? One word.", undefined, 180_000, undefined, sessionArgs("goose", id, ref));
      expect(reply.toUpperCase()).toContain("KIWI"); // context carried = same session
    } finally {
      // Immediate purge, even when an assertion above failed.
      const r = ref ?? backendName(id);
      await deleteBackendSession("goose", r);
      expect(await backendSessionExists("goose", r)).toBe(false);
    }
  },
  420_000
);
