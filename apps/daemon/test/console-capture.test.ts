import { expect, test } from "bun:test";
import { ConsoleCapture } from "../src/mcp/console-capture";

test("retains earliest command output despite more than 2000 flood lines", async () => {
  const capture = new ConsoleCapture();
  capture.push("old log");
  const started = Date.now();
  const result = await capture.send(() => {
    capture.push("command result");
    for (let i = 0; i < 3000; i++) capture.push(`flood ${i}`);
  });
  expect(result.lines[0]).toBe("command result");
  expect(result.lines.length).toBe(200);
  expect(result.truncated).toBe(true);
  expect(Date.now() - started).toBeLessThan(3000);
});

test("continuous output does not extend deadline; concurrent sends rejected", async () => {
  const capture = new ConsoleCapture();
  const flood = setInterval(() => capture.push("noise"), 5);
  const started = Date.now();
  try {
    const pending = capture.send(() => {});
    await expect(capture.send(() => { throw new Error("must not send"); })).rejects.toThrow("already in progress");
    await pending;
    expect(Date.now() - started).toBeLessThan(3000);
  } finally {
    clearInterval(flood);
  }
});

test("send errors release capture; oversized output bounded", async () => {
  const capture = new ConsoleCapture();
  await expect(capture.send(() => { throw new Error("offline"); })).rejects.toThrow("offline");
  const result = await capture.send(() => capture.push("x".repeat(100_000)));
  expect(result.lines.join("").length).toBe(32_000);
  expect(result.truncated).toBe(true);
});

test("silent commands return without polling", async () => {
  const result = await new ConsoleCapture().send(() => {});
  expect(result.lines).toEqual([]);
  expect(result.truncated).toBe(false);
});
