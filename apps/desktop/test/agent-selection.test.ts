import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentCliInfo, ChatSession } from "@coalesce/shared";
import {
  pickFirstVerifiedCli,
  resolveActiveSession,
  needsGlobalModel,
  formatBoundAgentLabel,
} from "../src/lib/agentSelection";

const CLIS: AgentCliInfo[] = [
  { id: "claude", name: "Claude Code", installed: true, version: "1.0", path: null, verified: false },
  { id: "goose", name: "Goose", installed: true, version: "1.52.0", path: null, verified: true },
  { id: "opencode", name: "OpenCode", installed: false, version: null, path: null, verified: true },
];

describe("agentSelection helpers", () => {
  test("pickFirstVerifiedCli skips installed but unverified CLIs", () => {
    expect(pickFirstVerifiedCli(CLIS)?.id).toBe("goose");
    expect(pickFirstVerifiedCli([CLIS[0], CLIS[2]])).toBeUndefined();
  });

  test("formatBoundAgentLabel displays effective session binding instead of global default", () => {
    expect(formatBoundAgentLabel({ agentCli: "goose", agentModel: "deepseek-chat" }, CLIS)).toBe(
      "Goose · deepseek-chat"
    );
    expect(formatBoundAgentLabel({ agentCli: "goose", agentModel: null }, CLIS)).toBe("Goose");
    expect(formatBoundAgentLabel({ agentCli: null, agentModel: null }, CLIS)).toBeNull();
    expect(formatBoundAgentLabel(null, CLIS)).toBeNull();
  });

  test("resolveActiveSession picks the refreshed session binding over a stale activeSession object", () => {
    const stale: ChatSession = {
      id: "s1",
      serverUuid: "u1",
      title: "Chat",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      compactedAt: null,
      contextTokens: 100,
      pinned: false,
      agentCli: null,
      agentModel: null,
    };
    const refreshed: ChatSession = { ...stale, agentCli: "goose", agentModel: "deepseek-chat", contextTokens: 400 };
    expect(resolveActiveSession([refreshed], stale)?.agentCli).toBe("goose");
    expect(resolveActiveSession([refreshed], stale)?.agentModel).toBe("deepseek-chat");
    expect(resolveActiveSession([], stale)).toBe(stale);
  });

  test("needsGlobalModel skips global model requirement for already-bound conversations", () => {
    expect(needsGlobalModel({ agentCli: "goose" }, { id: "opencode", model: null })).toBe(false);
    expect(needsGlobalModel({ agentCli: null }, { id: "opencode", model: null })).toBe(true);
    expect(needsGlobalModel({ agentCli: null }, { id: "opencode", model: "m1" })).toBe(false);
    expect(needsGlobalModel({ agentCli: null }, { id: null, model: null })).toBe(false);
  });

  test("explicit Native selection is preserved on startup and saved in OnboardingWizard", () => {
    const appSrc = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
    const wizardSrc = readFileSync(join(import.meta.dir, "../src/components/OnboardingWizard.tsx"), "utf8");
    expect(appSrc).not.toContain("pickFirstVerifiedCli(clis)");
    expect(appSrc).toContain("setAgentSel({ id: null, model: null });");
    expect(wizardSrc).toContain("await selectAgent(null);");
  });
});
