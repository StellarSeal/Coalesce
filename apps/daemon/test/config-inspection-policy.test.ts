import { expect, test } from "bun:test";
import { PIPELINE, buildCliContextPrefix } from "../src/agent/policy";

test("shared configuration guidance separates normalized matching from original values", () => {
  for (const prompt of [PIPELINE, buildCliContextPrefix("test-server", {})]) {
    expect(prompt).toContain("temporary comparison view");
    expect(prompt).toContain("MiniMessage formatting tags");
    expect(prompt).toContain("Never write the stripped comparison view back");
    expect(prompt).toContain("'ngọc' versus 'đá'");
    expect(prompt).toContain("not universal synonyms");
    expect(prompt).toContain("cite each original key/path and label");
    expect(prompt).toContain("ask the user to choose before any targeted mutation");
    expect(prompt).toContain("Never silently rename entries or edit every candidate");
  }
});
