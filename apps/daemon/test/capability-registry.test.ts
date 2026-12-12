import { describe, expect, test } from "bun:test";
import { TOOLS } from "../src/agent/tools";
import { MCP_TOOLS } from "../src/agent/mcp-catalog";
import {
  getCapability,
  isApprovalRequired,
  isDestructiveCapability,
  isDestructiveMcpTool,
  isEffectfulCapability,
  isInvestigativeCapability,
  listCapabilities,
  normalizeCapabilityName,
} from "../src/capabilities/registry";

describe("typed capability registry", () => {
  test("registers every native and MCP tool with unique canonical IDs", () => {
    const caps = listCapabilities();
    const ids = caps.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const t of TOOLS) {
      const name = String(t.schema.function.name ?? "");
      const cap = getCapability(name);
      expect(cap).not.toBeNull();
      expect(cap?.nativeName).toBe(name);
      expect(cap?.requiresApproval).toBe(t.destructive === true);
    }

    for (const m of MCP_TOOLS) {
      const cap = getCapability(m.name);
      expect(cap).not.toBeNull();
      expect(cap?.mcpName).toBe(m.name);
      expect(cap?.requiresApproval).toBe(m.destructive);
    }
  });

  test("resolves canonical IDs, native/MCP aliases, and prefixed MCP tool names", () => {
    expect(normalizeCapabilityName("coalesce__file_write")).toBe("file_write");
    expect(normalizeCapabilityName("coalesce_file_read")).toBe("file_read");

    const writeViaNative = getCapability("write_file");
    const writeViaMcp = getCapability("file_write");
    const writeViaPrefixed = getCapability("coalesce__file_write");
    const writeViaId = getCapability("files.write");
    expect(writeViaNative?.id).toBe("files.write");
    expect(writeViaMcp?.id).toBe("files.write");
    expect(writeViaPrefixed?.id).toBe("files.write");
    expect(writeViaId?.id).toBe("files.write");
    expect(writeViaId?.nativeName).toBe("write_file");
    expect(writeViaId?.mcpName).toBe("file_write");

    const readViaPrefixed = getCapability("coalesce_file_read");
    expect(readViaPrefixed?.id).toBe("files.read");
    expect(readViaPrefixed?.investigative).toBe(true);
  });

  test("classifies risk, effectful, investigative, and MCP-only destructive gate strictly", () => {
    expect(getCapability("power")?.risk).toBe("destructive_remote");
    expect(getCapability("files_delete")?.risk).toBe("destructive_remote");
    expect(getCapability("write_file")?.risk).toBe("mutate_remote");

    expect(getCapability("memory_write")?.risk).toBe("write_local");
    expect(isApprovalRequired("memory_write")).toBe(false);
    expect(isEffectfulCapability("memory_write")).toBe(true);
    expect(isInvestigativeCapability("memory_write")).toBe(false);

    expect(getCapability("docs_write")?.risk).toBe("write_local");
    expect(isEffectfulCapability("docs_write")).toBe(true);

    expect(getCapability("plan_write")?.risk).toBe("write_local");
    expect(isEffectfulCapability("plan_write")).toBe(false);
    expect(isInvestigativeCapability("plan_write")).toBe(false);

    expect(isDestructiveMcpTool("file_write")).toBe(true);
    expect(isDestructiveMcpTool("write_file")).toBe(false);
    expect(isDestructiveMcpTool("get_server")).toBe(false);
  });

  test("fails closed for unknown capability names", () => {
    expect(getCapability("nonexistent_tool")).toBeNull();
    expect(getCapability("   ")).toBeNull();
    expect(isApprovalRequired("nonexistent_tool")).toBe(false);
    expect(isDestructiveCapability("nonexistent_tool")).toBe(false);
    expect(isEffectfulCapability("nonexistent_tool")).toBe(false);
    expect(isInvestigativeCapability("nonexistent_tool")).toBe(false);
    expect(isDestructiveMcpTool("nonexistent_tool")).toBe(false);
  });
});
