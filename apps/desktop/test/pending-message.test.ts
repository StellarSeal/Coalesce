import { describe, expect, test } from "bun:test";
import { pendingOperatorText } from "../src/lib/pendingMessage";

const row = (role: "user" | "assistant", content: string) => ({ role, content });

describe("pendingOperatorText", () => {
  test("renders the text while no durable row carries it", () => {
    // A refetch replaced the optimistic row with an older durable list, so the
    // operator's message would otherwise vanish for the rest of the turn.
    expect(pendingOperatorText("check the panel", [row("assistant", "old reply")])).toBe(
      "check the panel"
    );
    expect(pendingOperatorText("check the panel", [])).toBe("check the panel");
  });

  test("stops rendering once a durable user row carries the same text", () => {
    expect(
      pendingOperatorText("check the panel", [
        row("assistant", "old reply"),
        row("user", "check the panel"),
      ])
    ).toBeNull();
  });

  test("ignores surrounding whitespace when matching the durable row", () => {
    expect(pendingOperatorText("  check the panel  ", [row("user", "check the panel")])).toBeNull();
  });

  test("does not treat an assistant echo of the same text as the operator's row", () => {
    expect(pendingOperatorText("check the panel", [row("assistant", "check the panel")])).toBe(
      "check the panel"
    );
  });

  test("blank or absent pending text renders nothing", () => {
    expect(pendingOperatorText(null, [])).toBeNull();
    expect(pendingOperatorText("", [row("user", "x")])).toBeNull();
    expect(pendingOperatorText("   ", [])).toBeNull();
  });

  test("a durable row with different text does not suppress it", () => {
    expect(pendingOperatorText("new question", [row("user", "previous question")])).toBe(
      "new question"
    );
  });
});
