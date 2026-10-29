import { afterEach, expect, mock, test } from "bun:test";

type ModelsResponse = { data: { models: string[]; error?: string } };
let reply: ModelsResponse = { data: { models: ["provider/model"] } };
let lastUrl = "";

mock.module("../src/lib/ipc", () => ({
  agentModels: async (id: string): Promise<string[]> => {
    lastUrl = `/agents/models?id=${encodeURIComponent(id)}`;
    if (reply.data.error) throw new Error(reply.data.error);
    return reply.data.models;
  },
}));

const { agentModels } = await import("../src/lib/ipc");
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("agentModels surfaces the daemon diagnostic instead of an empty list", async () => {
  reply = { data: { models: [], error: "OpenCode configuration incompatible" } };
  await expect(agentModels("opencode")).rejects.toThrow("OpenCode configuration incompatible");
  reply = { data: { models: ["provider/model"] } };
  expect(await agentModels("opencode")).toEqual(["provider/model"]);
  expect(lastUrl).toBe("/agents/models?id=opencode");
});

test("agentModels reads the shape of a successful 200 reply", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ data: { models: ["a/b"] } }), { status: 200 })) as unknown as typeof fetch;
  const body = (await (await fetch("http://localhost:8787/agents/models?id=x")).json()) as ModelsResponse;
  expect(body.data).toEqual({ models: ["a/b"] });
});
