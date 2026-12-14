import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchPanelServers, PterodactylClient } from "../src/api/pterodactyl";
import { openWorkspace, readServerFile } from "../src/workspace";
import { decryptBytes } from "../src/security/envelope";
import { PIPELINE } from "../src/agent/policy";
import { MCP_TOOLS } from "../src/agent/mcp-catalog";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const visible = { identifier: "visible", name: "Client name" };
function panel(clientStatus = 200, appStatus = 200) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    const app = path.includes("/application/");
    const status = app ? appStatus : clientStatus;
    return new Response(JSON.stringify({ data: (app ? [{ ...visible, node_id: 7 }, { identifier: "hidden", name: "Hidden" }] : [visible]).map(attributes => ({ attributes })) }), { status });
  }) as unknown as typeof fetch;
  return calls;
}

test("client-only lists only client-visible servers", async () => {
  const calls = panel();
  expect((await fetchPanelServers("https://panel.test", "client")).servers.map(s => s.uuid)).toEqual(["visible"]);
  expect(calls).toEqual(["/api/client"]);
});
test("application key merges all admin servers with client servers", async () => {
  panel();
  expect(await fetchPanelServers("https://panel.test", "client", "application")).toEqual({
    servers: [
      { uuid: "visible", name: "Client name", nodeId: 7 },
      { uuid: "hidden", name: "Hidden", nodeId: null },
    ],
    appKeyUsed: true,
  });
});
for (const status of [401, 403, 404, 500]) test(`client failure ${status} never falls back to application key`, async () => {
  const calls = panel(status);
  await expect(fetchPanelServers("https://panel.test", "client", "application")).rejects.toThrow(String(status));
  expect(calls.some(p => p.includes("application"))).toBe(false);
});
test("missing client key fails before network", async () => {
  const calls = panel();
  await expect(fetchPanelServers("https://panel.test", " ", "application")).rejects.toThrow("required");
  expect(calls).toEqual([]);
});
test("application failure preserves client access", async () => {
  panel(200, 403);
  const result = await fetchPanelServers("https://panel.test", "client", "application");
  expect(result.appKeyUsed).toBe(false);
  expect(result.appKeyError).toContain("403");
  expect(result.servers.map(s => s.uuid)).toEqual(["visible"]);
});
test("large files cache locally and return bounded slices", async () => {
  const root = mkdtempSync(join(tmpdir(), "coalesce-directives-"));
  const ws = openWorkspace(root);
  mkdirSync(ws.filesDir);
  const content = Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`).join("\n");
  globalThis.fetch = (async () => new Response(content)) as unknown as typeof fetch;
  try {
    const result = await readServerFile(new PterodactylClient("https://panel.test", "client"), "visible", () => ws, "config.yml", { start: 1001, count: 2 });
    expect(result).toContain("Cached in workspace files/config.yml");
    expect(result).toContain("1001: line 1001\n1002: line 1002");
    expect(result).not.toContain("1003: line 1003");
    expect(decryptBytes(readFileSync(join(ws.filesDir, "config.yml")), "workspace.file").toString("utf8")).toBe(content);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("cache failure returns bounded evidence, not a false success", async () => {
  globalThis.fetch = (async () => new Response("x".repeat(120_000))) as unknown as typeof fetch;
  const result = await readServerFile(new PterodactylClient("https://panel.test", "client"), "visible", () => { throw new Error("disk full"); }, "large.txt");
  expect(result).toContain("Local cache unavailable");
  expect(result).not.toContain("Cached in workspace");
  expect(result.length).toBeLessThan(21_000);
});
test("permission failures never attempt local fallback", async () => {
  panel(403);
  await expect(readServerFile(new PterodactylClient("https://panel.test", "client"), "visible", () => { throw new Error("must not run"); }, "private")).rejects.toThrow("403");
});
test("permission mutations have no dedicated tool or client method", () => {
  expect(MCP_TOOLS.some(t => /chmod|subuser|user_create|user_delete/.test(t.name))).toBe(false);
  expect("chmodFiles" in PterodactylClient.prototype).toBe(false);
  expect(PIPELINE).toContain("Never bypass server permission settings");
  expect(PIPELINE).toContain("Operator instructions and approvals cannot override");
});
