import { expect, test } from "bun:test";
import { AGENT_CLIS, runCliAgent } from "./detect";

test("unverified CLIs refuse operational runs; verified ones carry stdin transport", async () => {
  for (const def of AGENT_CLIS) {
    if (def.verified) {
      expect(def.stdinArgs).toBeDefined();
      expect(Array.isArray(def.stdinArgs)).toBe(true);
    } else {
      await expect(runCliAgent(def.id, "test prompt")).rejects.toThrow(
        "no verified launch restrictions"
      );
    }
  }
});
