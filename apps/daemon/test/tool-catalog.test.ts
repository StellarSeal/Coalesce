import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOOLS, toolCatalog, destructiveToolNames } from "../src/agent/tools";
import { MCP_TOOLS, parseMcpRegistry, renderCatalog } from "../src/agent/mcp-catalog";
import { buildCliContextPrefix } from "../src/agent/policy";
import { CLI_BOUNDARIES, boundaryArgs, boundaryDisclosure, isGated } from "../src/agent/boundary";

describe("native tool catalog", () => {
  test("lists every registered tool exactly once", () => {
    const catalog = toolCatalog();
    for (const t of TOOLS) {
      const name = String(t.schema.function.name);
      expect(catalog.split(`- ${name}`).length - 1).toBe(1);
    }
  });

  test("marks destructive tools as needing approval", () => {
    const catalog = toolCatalog();
    for (const name of destructiveToolNames()) {
      const line = catalog.split("\n").find((l) => l.startsWith(`- ${name}`))!;
      expect(line).toContain("[needs operator approval]");
    }
  });

  test("does not mark a read-only tool as destructive", () => {
    expect(destructiveToolNames()).not.toContain("read_logs");
    const line = toolCatalog().split("\n").find((l) => l.startsWith("- read_logs"))!;
    expect(line).not.toContain("approval");
  });
});

describe("MCP tool catalog", () => {
  const src = readFileSync(join(import.meta.dir, "../src/mcp/server.ts"), "utf8");

  test("the embedded list matches the server source (anti-drift)", () => {
    // The daemon ships compiled, so the list cannot be read at runtime. This
    // test is what keeps the copy honest — without it a new MCP tool would be
    // invisible to every CLI prompt.
    expect(parseMcpRegistry(src)).toEqual(MCP_TOOLS);
  });

  test("the parser sees every registration in the source", () => {
    // Guards the parser itself: a form it cannot read would silently shrink
    // both sides of the comparison above.
    const declared = [...src.matchAll(/^tool\(/gm)].length;
    expect(parseMcpRegistry(src).length).toBe(declared);
    expect(MCP_TOOLS.length).toBe(declared);
  });

  test("carries names and descriptions through", () => {
    const power = MCP_TOOLS.find((t) => t.name === "power");
    expect(power).toBeDefined();
    expect(power!.description.length).toBeGreaterThan(10);
  });

  test("marks guard()-gated tools destructive", () => {
    expect(MCP_TOOLS.find((t) => t.name === "power")!.destructive).toBe(true);
    expect(MCP_TOOLS.find((t) => t.name === "list_servers")!.destructive).toBe(false);
  });

  test("renders a block that names gated tools", () => {
    const block = renderCatalog();
    expect(block).toContain("power");
    expect(block).toContain("BLOCKED unless the operator enabled destructive MCP access");
  });
});

describe("CLI context prefix", () => {
  const prefix = buildCliContextPrefix("uuid-123", { description: "Test server" });

  test("states the bound target and the reachable MCP tools", () => {
    expect(prefix).toContain("Bound server (Pterodactyl UUID): uuid-123");
    expect(prefix).toContain("Coalesce MCP tools reachable from this session:");
  });

  test("tells the CLI to use Coalesce's own record instead of ignoring it", () => {
    // The old wording ("local bookkeeping") read as "not your business", which
    // actively discouraged a CLI from reading memories or docs.
    expect(prefix).toContain("operating record for this server");
    expect(prefix).not.toContain("local bookkeeping");
  });
});

describe("CLI execution boundary", () => {
  test("opencode relies on its own default-deny permission system", () => {
    // --auto would disable the gate, so it must never appear.
    expect(boundaryArgs("opencode")).not.toContain("--auto");
    expect(isGated("opencode")).toBe(true);
  });

  test("goose is reported as ungated rather than faked", () => {
    // goose has no permission flag, and --no-profile would strip its extensions
    // because the Coalesce MCP server is not registered in its config.
    expect(isGated("goose")).toBe(false);
    expect(boundaryArgs("goose")).toEqual([]);
    expect(boundaryDisclosure("goose")).toContain("no per-tool approval prompt");
  });

  test("an unknown CLI is not presented as gated", () => {
    expect(isGated("some-future-cli")).toBe(false);
    expect(boundaryArgs("some-future-cli")).toEqual([]);
    expect(boundaryDisclosure("some-future-cli")).toBe("");
  });

  test("every boundary carries a disclosure so the model is never silent", () => {
    for (const [id, b] of Object.entries(CLI_BOUNDARIES)) {
      expect(b.disclosure.length).toBeGreaterThan(20);
      expect(boundaryDisclosure(id)).toBe(b.disclosure);
    }
  });
});
