import { describe, expect, test } from "bun:test";
import {
  EMPTY_SESSION_LIVE_STATE,
  applyAgentEvent,
  setPendingUser,
  clearSessionTurnState,
  selectSessionLive,
} from "../src/lib/sessionState";

describe("per-session live turn and approval isolation", () => {
  test("concurrent sessions do not overwrite or leak text, thoughts, pending prompt, or approvals", () => {
    let state = EMPTY_SESSION_LIVE_STATE;
    state = setPendingUser(state, "s1", "prompt one");
    state = setPendingUser(state, "s2", "prompt two");
    state = applyAgentEvent(state, { type: "agent:thought", taskId: "s1", text: "thinking 1" });
    state = applyAgentEvent(state, { type: "agent:thought", taskId: "s2", text: "thinking 2" });
    state = applyAgentEvent(state, { type: "agent:text_delta", taskId: "s1", text: "stream 1" });
    state = applyAgentEvent(state, { type: "agent:text_delta", taskId: "s2", text: "stream 2" });
    state = applyAgentEvent(state, { type: "agent:approval_request", taskId: "s1", approvalId: "ap-1", tool: "power" });
    state = applyAgentEvent(state, { type: "agent:approval_request", taskId: "s2", approvalId: "ap-2", tool: "file_write" });

    const view1 = selectSessionLive(state, "s1", true);
    const view2 = selectSessionLive(state, "s2", true);
    expect(view1.pendingUserText).toBe("prompt one");
    expect(view1.thoughts).toEqual(["thinking 1"]);
    expect(view1.liveText).toBe("stream 1");
    expect(view1.pendingApproval?.approvalId).toBe("ap-1");

    expect(view2.pendingUserText).toBe("prompt two");
    expect(view2.thoughts).toEqual(["thinking 2"]);
    expect(view2.liveText).toBe("stream 2");
    expect(view2.pendingApproval?.approvalId).toBe("ap-2");

    // Completing s1 clears ONLY s1; s2 stays completely intact.
    state = clearSessionTurnState(state, "s1");
    expect(selectSessionLive(state, "s1", false).pendingApproval).toBeNull();
    const view2After = selectSessionLive(state, "s2", true);
    expect(view2After.liveText).toBe("stream 2");
    expect(view2After.thoughts).toEqual(["thinking 2"]);
    expect(view2After.pendingUserText).toBe("prompt two");
    expect(view2After.pendingApproval?.approvalId).toBe("ap-2");

    // Resolving ap-2 removes it from s2 only.
    state = applyAgentEvent(state, { type: "agent:approval_resolved", approvalId: "ap-2" });
    expect(selectSessionLive(state, "s2", true).pendingApproval).toBeNull();
  });

  test("approval requests are never shown on an unrelated session", () => {
    let state = EMPTY_SESSION_LIVE_STATE;
    state = applyAgentEvent(state, { type: "agent:approval_request", taskId: "s1", approvalId: "ap-1", tool: "power" });
    expect(selectSessionLive(state, "s2", false).pendingApproval).toBeNull();
    expect(selectSessionLive(state, null, false).pendingApproval).toBeNull();
    expect(selectSessionLive(state, "s1", false).pendingApproval?.approvalId).toBe("ap-1");
  });

  test("native approval events carrying taskId=runId route to their owning session via task_start", () => {
    let state = EMPTY_SESSION_LIVE_STATE;
    state = applyAgentEvent(state, { type: "agent:task_start", taskId: "sess-a", runId: "run-999" });
    state = applyAgentEvent(state, {
      type: "agent:approval_request",
      taskId: "run-999",
      approvalId: "ap-native",
      tool: "write_file",
    });

    expect(selectSessionLive(state, "sess-a", true).pendingApproval?.approvalId).toBe("ap-native");
    expect(selectSessionLive(state, "sess-b", true).pendingApproval).toBeNull();

    state = applyAgentEvent(state, { type: "agent:approval_resolved", approvalId: "ap-native" });
    expect(selectSessionLive(state, "sess-a", true).pendingApproval).toBeNull();

    state = applyAgentEvent(state, { type: "agent:done", taskId: "sess-a" });
    expect(state.runToSession["run-999"]).toBeUndefined();
  });
});
