import { describe, expect, test } from "bun:test";
import { extractCliError, readRecentCliLog } from "../src/agent/detect";

describe("extractCliError", () => {
  test("strips ANSI escape codes from stderr", () => {
    const raw = "\x1b[91m\x1b[1mError: \x1b[0mSession not found\n";
    expect(extractCliError(raw)).toBe("Session not found");
  });

  test("extracts message from JSON error payload in stderr", () => {
    const raw = `\x1b[91m\x1b[1mError: \x1b[0m{
  "name": "UnknownError",
  "data": {
    "message": "Resource credits and plan daily credits are exhausted or unavailable.",
    "ref": "err_21cf6684"
  }
}`;
    expect(extractCliError(raw)).toBe("Resource credits and plan daily credits are exhausted or unavailable.");
  });

  test("extracts nested error.message in JSON string", () => {
    const raw = 'AI_APICallError: [openai-compatible] [503]: {"error":{"message":"hết credit (ví Pay-as-you-go), số dư: 8444"}}';
    expect(extractCliError(raw)).toBe("hết credit (ví Pay-as-you-go), số dư: 8444");
  });

  test("extracts error message with escaped quotes from log entries", () => {
    const raw = 'timestamp=2026-11-03T08:42:20.312Z level=ERROR message="stream error" error.error="AI_APICallError: [402]: {\\"error\\":{\\"message\\":\\"Resource credits and plan daily credits are exhausted or unavailable.\\"}}"';
    expect(extractCliError(raw)).toBe("Resource credits and plan daily credits are exhausted or unavailable.");
  });

  test("skips stack traces and selects the error description", () => {
    const raw = `Error: Model 'custom/unknown' not found
    at runModel (B:/~BUN/root/chunk-1.js:10:20)
    at async main (B:/~BUN/root/chunk-2.js:5:10)`;
    expect(extractCliError(raw)).toBe("Model 'custom/unknown' not found");
  });

  test("redacts sensitive tokens, keys, and credentials", () => {
    const raw = "Error: authorization failed with Bearer secret-token-1234567890 and ptlc_abcdef1234567890123456";
    const res = extractCliError(raw);
    expect(res).not.toContain("secret-token-1234567890");
    expect(res).not.toContain("ptlc_abcdef1234567890123456");
    expect(res).toContain("[redacted]");
  });

  test("falls back to stdout if stderr is empty", () => {
    expect(extractCliError("", "Error: command rejected")).toBe("command rejected");
  });

  test("returns empty string if both streams are blank", () => {
    expect(extractCliError("", "")).toBe("");
  });

  test("readRecentCliLog handles missing or invalid cli safely", () => {
    expect(readRecentCliLog("nonexistent-cli-12345")).toBe("");
  });
});
