import { afterEach, expect, test } from "bun:test";
import { PterodactylClient, listClientServers } from "../src/api/pterodactyl";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const list = { object: "list", data: [{ attributes: { identifier: "8e51b8e8", name: "A" } }] };

/** Fake panel: `rootList` true serves the list at /api/client (LUCKYVN), else at /servers (stock). */
function panel(rootList: boolean, seen: string[]) {
  globalThis.fetch = (async (url: string | URL) => {
    const path = new URL(String(url)).pathname.replace(/\/+$/, "");
    seen.push(path);
    const ok = rootList ? path === "/api/client" : path === "/api/client/servers";
    return new Response(ok ? JSON.stringify(list) : '{"errors":[]}', { status: ok ? 200 : 404 });
  }) as unknown as typeof fetch;
}

for (const rootList of [true, false]) {
  const kind = rootList ? "root-list panel" : "stock panel";

  test(`client.listServers works on a ${kind}`, async () => {
    const seen: string[] = [];
    panel(rootList, seen);
    const r = (await new PterodactylClient("http://p", "k").listServers()) as typeof list;
    expect(r.data[0].attributes.identifier).toBe("8e51b8e8");
    expect(seen[0]).toBe("/api/client");
  });

  test(`listClientServers works on a ${kind}`, async () => {
    panel(rootList, []);
    expect(await listClientServers("http://p", "k")).toEqual([{ uuid: "8e51b8e8", name: "A", nodeId: null }]);
  });
}

test("a non-404 failure is not masked by the fallback", async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    seen.push(String(url));
    return new Response("denied", { status: 403 });
  }) as unknown as typeof fetch;
  await expect(new PterodactylClient("http://p", "k").listServers()).rejects.toThrow(/403/);
  expect(seen.length).toBe(1);
});

test("a 204 write response with no body resolves instead of throwing", async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
  await expect(new PterodactylClient("http://p", "k").writeFile("8e51b8e8", "a.txt", "x")).resolves.toBeNull();
});
