import { describe, expect, test } from "bun:test";
import { AGENT_CLIS, detectAgents } from "../src/agent/detect";

describe("agent CLI verification flag", () => {
  test("only CLIs with confirmed launch flags are reported verified", async () => {
    const infos = await detectAgents();
    expect(infos.map((i) => i.id).sort()).toEqual(AGENT_CLIS.map((a) => a.id).sort());
    for (const info of infos) expect(info.verified).toBe(AGENT_CLIS.find((a) => a.id === info.id)!.verified === true);
    expect(infos.find((i) => i.id === "goose")!.verified).toBe(true);
    expect(infos.find((i) => i.id === "opencode")!.verified).toBe(true);
    expect(infos.find((i) => i.id === "antigravity")!.verified).toBe(true);
    expect(infos.find((i) => i.id === "claude")!.verified).toBe(true);
    expect(infos.find((i) => i.id === "codex")!.verified).toBe(true);
    for (const id of ["crush"]) expect(infos.find((i) => i.id === id)!.verified).toBe(false);
  });
});
