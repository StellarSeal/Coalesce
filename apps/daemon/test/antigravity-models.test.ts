import { expect, spyOn, test } from "bun:test";
import { listAgentModels } from "../src/agent/detect";

test("Antigravity lists model IDs without progress text or display names", async () => {
  const which = spyOn(Bun, "which").mockReturnValue("agy.exe");
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => ({
    stdout: new Response("Fetching available models...\r\ngemini-test\tGemini Test\r\nclaude-test\tClaude Test\r\ngemini-test\tGemini Test\r\n").body,
    stderr: new Response("").body,
    exited: Promise.resolve(0),
    kill() {},
  }) as any);
  try {
    expect(await listAgentModels("antigravity")).toEqual(["gemini-test", "claude-test"]);
    spawn.mockImplementation(() => ({
      stdout: new Response("Unexpected diagnostic\n").body,
      stderr: new Response("").body,
      exited: Promise.resolve(0),
      kill() {},
    }) as any);
    await expect(listAgentModels("antigravity")).rejects.toThrow("unsupported model listing");
  } finally {
    spawn.mockRestore();
    which.mockRestore();
  }
});
