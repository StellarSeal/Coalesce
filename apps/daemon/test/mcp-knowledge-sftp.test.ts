import { describe, expect, test } from "bun:test";
import { getCapability, isDestructiveMcpTool, isEffectfulCapability } from "../src/capabilities/registry";

describe("MCP knowledge bank & SFTP capabilities", () => {
  test("registers all 9 new knowledge & SFTP capabilities with strict risk classification", () => {
    const readTools = [
      ["knowledge_search", "knowledge.search", "knowledge"],
      ["knowledge_read", "knowledge.read", "knowledge"],
      ["knowledge_list", "knowledge.list", "knowledge"],
      ["sftp_list", "sftp.list", "sftp"],
      ["sftp_read", "sftp.read", "sftp"],
      ["sftp_tail", "sftp.tail", "sftp"],
      ["sftp_download", "sftp.download", "sftp"],
    ] as const;

    for (const [name, id, category] of readTools) {
      const spec = getCapability(name);
      expect(spec?.id).toBe(id);
      expect(spec?.category).toBe(category);
      expect(spec?.risk).toBe("read");
      expect(spec?.requiresApproval).toBe(false);
      expect(isDestructiveMcpTool(name)).toBe(false);
    }

    const propose = getCapability("knowledge_propose");
    expect(propose?.id).toBe("knowledge.propose");
    expect(propose?.category).toBe("knowledge");
    expect(propose?.risk).toBe("write_local");
    expect(propose?.requiresApproval).toBe(false);
    expect(isEffectfulCapability("knowledge_propose")).toBe(true);
    expect(isDestructiveMcpTool("knowledge_propose")).toBe(false);

    const upload = getCapability("sftp_upload");
    expect(upload?.id).toBe("sftp.upload");
    expect(upload?.category).toBe("sftp");
    expect(upload?.risk).toBe("destructive_remote");
    expect(upload?.requiresApproval).toBe(true);
    expect(isDestructiveMcpTool("sftp_upload")).toBe(true);
  });
});
