import { expect, test } from "bun:test";
import { redactArgs } from "../src/lib/timeline";

test("redactArgs masks a secret nested deeper than any fixed bound", () => {
  let o: Record<string, unknown> = { token: "hunter2" };
  for (let i = 0; i < 12; i++) o = { a: [o] };
  const out = redactArgs(JSON.stringify(o), 10_000);
  expect(out).not.toContain("hunter2");
  expect(out).toContain("\u2022\u2022\u2022");
});

test("redactArgs leaves ordinary values alone", () => {
  expect(redactArgs('{"path":"a.txt"}')).toBe('{"path":"a.txt"}');
});
