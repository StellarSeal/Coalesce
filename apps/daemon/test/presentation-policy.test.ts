import { expect, test } from "bun:test";
import { PIPELINE, buildCliContextPrefix } from "../src/agent/policy";

test("native and CLI guidance use adaptive Markdown without a rigid template", () => {
  for (const prompt of [PIPELINE, buildCliContextPrefix("test-server", {})]) {
    expect(prompt).toContain("natural, varied Markdown");
    expect(prompt).toContain("not a fixed report template");
    expect(prompt).toContain("tables only for genuinely comparable metrics");
    expect(prompt).toContain("Match the user's language");
    expect(prompt).toContain("Never invent metrics");
  }
});
