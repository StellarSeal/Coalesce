// safeUrl: markdown link protocol allowlist — security boundary for rendered
// assistant text. Dropped protocols become empty strings (react-markdown
// renders the text without a href).

import { test, expect } from "bun:test";
import { safeUrl } from "./markdown";

test("allows http, https, mailto, and protocol-less urls", () => {
  expect(safeUrl("https://example.com/a?b#c")).toBe("https://example.com/a?b#c");
  expect(safeUrl("http://example.com")).toBe("http://example.com");
  expect(safeUrl("mailto:someone@example.com")).toBe("mailto:someone@example.com");
  expect(safeUrl("/docs/setup.md")).toBe("/docs/setup.md");
  expect(safeUrl("#section")).toBe("#section");
  expect(safeUrl("?q=1")).toBe("?q=1");
  expect(safeUrl("readme.txt")).toBe("readme.txt");
});

test("drops script-ish and data protocols, case-insensitive", () => {
  expect(safeUrl("javascript:alert(1)")).toBe("");
  expect(safeUrl("JAVASCRIPT:alert(1)")).toBe("");
  expect(safeUrl(" data:text/html,<script>")).toBe("");
  expect(safeUrl("vbscript:msgbox")).toBe("");
  expect(safeUrl("file:///C:/secret")).toBe("");
});
