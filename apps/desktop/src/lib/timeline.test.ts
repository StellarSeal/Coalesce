// Tool timeline model checks: composite call identity, within-envelope
// matching, orphan/malformed legacy records, bounded previews, display redaction.

import { test, expect } from "bun:test";
import { buildTimeline, liveToolCalls, parseEnvelope, parseToolMessage, redactArgs, truncate } from "./timeline";

test("liveToolCalls pairs results by id, falls back to latest open call by name", () => {
  const calls = liveToolCalls([
    { type: "agent:tool", tool: "read_file", argsPreview: "{}", toolCallId: "a", ts: "2026-10-24T00:00:00Z" },
    { type: "agent:tool", tool: "power", argsPreview: "{}" },
    { type: "agent:tool_result", tool: "read_file", ok: true, toolCallId: "a", ts: "2026-10-24T00:00:02Z" },
    { type: "agent:tool_result", tool: "power", ok: false },
  ]);
  expect(calls.map((c) => [c.name, c.ok, c.durationMs])).toEqual([
    ["read_file", true, 2000],
    ["power", false, null],
  ]);
});

const msg = (id: number, role: string, content: string, createdAt = "2026-10-22T10:00:00Z") => ({
  id,
  role,
  content,
  createdAt,
});

const envelope = (text: string, calls: unknown[]) => JSON.stringify({ text, tool_calls: calls });
const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({
  id,
  function: { name, arguments: JSON.stringify(args) },
});
const toolMsg = (callId: string | null, content: string, ok: boolean | null = true) =>
  callId === null ? content : JSON.stringify({ tool_call_id: callId, content, ...(ok === null ? {} : { ok }) });

test("cards match results within the envelope by call id, order preserved", () => {
  const items = buildTimeline([
    msg(1, "user", "investigate"),
    msg(2, "assistant", envelope("checking", [call("c1", "files_tree"), call("c2", "fetch_files", { paths: ["a"] })])),
    msg(3, "tool", toolMsg("c1", "tree output")),
    msg(4, "tool", toolMsg("c2", "file contents")),
    msg(5, "assistant", envelope("done", [])),
  ]);
  expect(items).toHaveLength(3);
  const env = items[1];
  if (env.kind !== "assistant") throw new Error("expected assistant");
  expect(env.text).toBe("checking");
  expect(env.calls).toHaveLength(2);
  expect(env.calls[0]).toMatchObject({ callId: "c1", name: "files_tree", result: "tree output", ok: true });
  expect(env.calls[1]).toMatchObject({ callId: "c2", name: "fetch_files", result: "file contents" });
  expect(env.orphanResults).toEqual([]);
  // order: user → envelope → final text
  expect(items[0].kind).toBe("user");
  expect(items[2].kind).toBe("assistant");
});

test("repeated names and repeated ids stay deterministic (in-order matching)", () => {
  const items = buildTimeline([
    msg(1, "assistant", envelope("", [call("x", "read_file"), call("x", "read_file")])),
    msg(2, "tool", toolMsg("x", "first")),
    msg(3, "tool", toolMsg("x", "second")),
  ]);
  const env = items[0];
  if (env.kind !== "assistant") throw new Error("expected assistant");
  expect(env.calls[0].result).toBe("first");
  expect(env.calls[1].result).toBe("second");
  // duplicate provider ids must not collide as React keys
  expect(new Set(env.calls.map((c) => c.key)).size).toBe(2);
});

test("orphan and malformed records render safely", () => {
  const items = buildTimeline([
    // leading tool message with no envelope ahead of it
    msg(5, "tool", toolMsg("c9", "leading")),
    // tool message whose id matches nothing in the envelope → orphan result
    msg(1, "assistant", envelope("hi", [call("c1", "read_file")])),
    msg(2, "tool", toolMsg("unknown-id", "stray")),
    // malformed tool_calls entry: no id, no function name
    msg(3, "assistant", envelope("next", [{ bogus: true }])),
    // legacy raw tool string with no call id → orphan result of that envelope
    msg(4, "tool", "raw legacy result"),
  ]);
  expect(items[0].kind).toBe("orphan-tool");
  const first = items[1];
  if (first.kind !== "assistant") throw new Error("expected assistant");
  expect(first.calls[0].result).toBeNull(); // no result recorded, not invented
  expect(first.calls[0].ok).toBeNull();
  expect(first.orphanResults).toEqual([{ key: "t-2", content: "stray" }]);
  const second = items[2];
  if (second.kind !== "assistant") throw new Error("expected assistant");
  expect(second.calls[0]).toMatchObject({ callId: null, name: "tool", result: null });
  expect(second.orphanResults).toEqual([{ key: "t-4", content: "raw legacy result" }]);
});

test("legacy assistant rows without an envelope render as plain text", () => {
  expect(parseEnvelope("just text")).toBeNull();
  expect(parseEnvelope("not json at all")).toBeNull();
  const items = buildTimeline([msg(1, "assistant", "plain reply")]);
  const a = items[0];
  if (a.kind !== "assistant") throw new Error("expected assistant");
  expect(a.text).toBe("plain reply");
  expect(a.calls).toEqual([]);
  // summary badge detection follows the decoded text
  const s = buildTimeline([msg(2, "assistant", "# Conversation Summary\nx")])[0];
  if (s.kind !== "assistant") throw new Error("expected assistant");
  expect(s.summary).toBe(true);
});

test("previews are bounded and secret-ish argument values are redacted for display", () => {
  expect(truncate("short", 10)).toBe("short");
  expect(truncate("x".repeat(50), 10)).toBe("x".repeat(10) + "\u2026 (truncated)");
  const redacted = redactArgs(JSON.stringify({ path: "/srv", apiKey: "sk-live", nested: { token: "t" } }));
  expect(redacted).toContain("\"/srv\"");
  expect(redacted).not.toContain("sk-live");
  expect(redacted).not.toContain("\"t\"");
  // non-object args pass through truncated, not crashed
  expect(redactArgs("plain text")).toBe("plain text");
  // arrays and non-string secret values are masked too
  const arr = redactArgs(JSON.stringify({ secrets: [{ token: "sk" }, { password: 12345 }], apiKey: true }));
  expect(arr).not.toContain("sk");
  expect(arr).not.toContain("12345");
  expect(arr).not.toContain("true");
  // legacy tool message parse keeps unknown ok as null
  const legacy = parseToolMessage("raw");
  expect(legacy).toEqual({ callId: null, content: "raw", ok: null });
  const parsed = parseToolMessage(toolMsg("c1", "x", false));
  expect(parsed.ok).toBe(false);
});

test("duration is only reported when unambiguous (single-call envelope)", () => {
  const single = buildTimeline([
    msg(1, "assistant", envelope("", [call("c1", "read_file")]), "2026-10-22T10:00:00Z"),
    msg(2, "tool", toolMsg("c1", "x"), "2026-10-22T10:00:02Z"),
  ])[0];
  if (single.kind !== "assistant") throw new Error("expected assistant");
  expect(single.calls[0].durationMs).toBe(2000);
  const multi = buildTimeline([
    msg(1, "assistant", envelope("", [call("c1", "a"), call("c2", "b")]), "2026-10-22T10:00:00Z"),
    msg(2, "tool", toolMsg("c1", "x"), "2026-10-22T10:00:02Z"),
    msg(3, "tool", toolMsg("c2", "y"), "2026-10-22T10:00:05Z"),
  ])[0];
  if (multi.kind !== "assistant") throw new Error("expected assistant");
  expect(multi.calls[0].durationMs).toBeNull(); // per-tool start unknown → not invented
  expect(multi.calls[1].durationMs).toBeNull();
});
