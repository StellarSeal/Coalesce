import { describe, expect, test } from "bun:test";
import { PterodactylClient } from "../src/api/pterodactyl";

describe("PterodactylClient.readFile JSON envelope handling", () => {
  const withMockFetch = async (
    body: string,
    contentType: string,
    fn: (client: PterodactylClient) => Promise<void>
  ) => {
    const prev = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(body, { status: 200, headers: { "content-type": contentType } })) as unknown as typeof fetch;
    try {
      await fn(new PterodactylClient("https://panel.example.test", "ptlc_test"));
    } finally {
      globalThis.fetch = prev;
    }
  };

  test("returns raw JSON config with extra keys verbatim", async () => {
    const raw = JSON.stringify({ name: "kit", content: "hello" });
    await withMockFetch(raw, "application/json", async (client) => {
      expect(await client.readFile("a1b2c3d4", "/plugins/Example/kit.json")).toBe(raw);
    });
  });

  test("returns single-key .json file verbatim even with application/json content-type", async () => {
    const raw = JSON.stringify({ content: "literal" });
    await withMockFetch(raw, "application/json", async (client) => {
      expect(await client.readFile("a1b2c3d4", "/plugins/Example/config.json")).toBe(raw);
    });
  });

  test("unwraps standard Pterodactyl single-key JSON envelope for non-.json paths", async () => {
    const body = JSON.stringify({ content: "server-port=25565\n" });
    await withMockFetch(body, "application/json; charset=utf-8", async (client) => {
      expect(await client.readFile("a1b2c3d4", "/server.properties")).toBe("server-port=25565\n");
    });
  });

  test("returns LuckyVN text/plain file contents verbatim", async () => {
    const raw = "server-port=25565\n";
    await withMockFetch(raw, "text/plain; charset=utf-8", async (client) => {
      expect(await client.readFile("a1b2c3d4", "/server.properties")).toBe(raw);
    });
  });
});
