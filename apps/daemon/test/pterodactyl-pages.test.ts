import { afterEach, expect, test } from "bun:test";
import { PterodactylClient, listClientServers } from "../src/api/pterodactyl";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function pages(total: number, seen: string[]) {
  globalThis.fetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    const page = Number(u.searchParams.get("page") ?? 1);
    seen.push(u.pathname + u.search);
    const body = { data: [{ attributes: { identifier: "id" + page, name: "S" + page } }], meta: { pagination: { total_pages: total } } };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
}

test("listClientServers walks every page", async () => {
  pages(3, []);
  const r = await listClientServers("http://p", "k");
  expect(r.map((s) => s.uuid)).toEqual(["id1", "id2", "id3"]);
});

test("client.listServers merges every page", async () => {
  pages(2, []);
  const r = (await new PterodactylClient("http://p", "k").listServers()) as { data: unknown[] };
  expect(r.data.length).toBe(2);
});

test("a runaway page count is capped", async () => {
  const seen: string[] = [];
  pages(100000, seen);
  await listClientServers("http://p", "k");
  expect(seen.length).toBe(100);
});
