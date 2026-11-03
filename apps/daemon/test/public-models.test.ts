import { expect, spyOn, test } from "bun:test";
import { AGENT_CLIS, listAgentModels } from "../src/agent/detect";

test("Claude and Codex fall back to validated public IDs without changing Crush", async () => {
  const which = spyOn(Bun, "which").mockReturnValue("agent.exe");
  const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(new Response(
    '<code>claude-sonnet-4-5</code> claude-opus-4-6 claude-sonnet-4-5',
  ));
  try {
    expect(AGENT_CLIS.find((a) => a.id === "codex")?.verified).toBe(false);
    expect(await listAgentModels("claude")).toEqual(["claude-opus-4-6", "claude-sonnet-4-5"]);
    expect(String(fetcher.mock.calls[0][0])).toContain("docs.anthropic.com");
    fetcher.mockResolvedValue(new Response('Literal["gpt-5.2", "o3", "codex-mini-latest", "gpt-5.2", "not-a-model"]'));
    expect(await listAgentModels("codex")).toEqual(["codex-mini-latest", "gpt-5.2", "o3"]);
    expect(String(fetcher.mock.calls[1][0])).toContain("openai-python");
    fetcher.mockResolvedValue(new Response("unrecognized catalog"));
    await expect(listAgentModels("claude")).rejects.toThrow("public model catalog unavailable");
    fetcher.mockResolvedValue(new Response('"gpt-5.2"', { status: 503 }));
    await expect(listAgentModels("codex")).rejects.toThrow("public model catalog unavailable");
    fetcher.mockRejectedValue(new Error("private diagnostic"));
    await expect(listAgentModels("claude")).rejects.toThrow("account access is not verified");
    await expect(listAgentModels("crush")).rejects.toThrow("does not expose a verified configured-model listing");
  } finally {
    fetcher.mockRestore();
    which.mockRestore();
  }
});
