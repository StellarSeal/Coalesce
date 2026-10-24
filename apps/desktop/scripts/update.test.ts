import { expect, test } from "bun:test";
import { isOutdated, parseVersion } from "./update";

test("parseVersion handles numeric and suffixed segments", () => {
  expect(parseVersion("2026.10.0")).toEqual([2026, 10, 0]);
  expect(parseVersion("1.2.3-alpha")).toEqual([1, 2, 3]);
});

test("isOutdated compares left-to-right, missing segments are zero", () => {
  expect(isOutdated("2026.9.0", "2026.10.0")).toBe(true);
  expect(isOutdated("2026.10.0", "2026.10.0")).toBe(false);
  expect(isOutdated("2026.11.0", "2026.10.0")).toBe(false); // ahead: no downgrade
  expect(isOutdated("2026.10", "2026.10.1")).toBe(true);
  expect(isOutdated("2026.10.0", "2026.10.0")).toBe(false);
});
