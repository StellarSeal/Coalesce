import { test, expect } from "bun:test";
import { autoTitle } from "./title";

test("autoTitle: defaults only, first non-empty line, collapsed, 60-char cut", () => {
  expect(autoTitle("New chat", "\n  fix   the\tlag \nmore")).toBe("fix the lag");
  expect(autoTitle("Investigation", "x".repeat(70))).toBe("x".repeat(60) + "…");
  expect(autoTitle("x", "hello")).toBeNull();
  expect(autoTitle("New session", "   \n ")).toBeNull();
});
