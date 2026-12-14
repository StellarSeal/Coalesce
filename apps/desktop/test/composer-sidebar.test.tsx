import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ChatSession, ServerProfile } from "@coalesce/shared";

const dom = new Window();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { Composer } = await import("../src/components/Composer");
const { Sidebar } = await import("../src/components/Sidebar");

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  const props = propsKey ? (el as unknown as Record<string, { onChange?: (e: { target: { value: string } }) => void }>)[propsKey] : undefined;
  props?.onChange?.({ target: { value } });
}

describe("Composer, Sidebar, and CSS tokens", () => {
  test("Composer omits dead destructive checkbox and preserves draft when rejected", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    let acceptNext = false;
    const sent: Array<[string, boolean]> = [];

    try {
      await act(async () => {
        root.render(
          <Composer
            onSend={async (text, plan) => {
              sent.push([text, plan]);
              return acceptNext;
            }}
            onCompact={() => {}}
            onStop={() => {}}
            running={false}
            disabled={false}
            contextTokens={100}
          />
        );
      });

      expect(container.textContent).not.toContain("Allow Destructive Actions");
      const textarea = container.querySelector("textarea")!;
      await act(async () => {
        setTextareaValue(textarea, "Check latest crash log");
      });
      const sendBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Send")!;
      expect(sendBtn.disabled).toBe(false);
      await act(async () => {
        sendBtn.click();
      });
      expect(sent).toEqual([["Check latest crash log", false]]);
      expect(textarea.value).toBe("Check latest crash log");

      acceptNext = true;
      await act(async () => {
        sendBtn.click();
      });
      expect(sent).toHaveLength(2);
      expect(textarea.value).toBe("");

      // Delayed rejection preserves draft; edit during pending send survives resolution.
      let resolvePending!: (accepted: boolean) => void;
      await act(async () => {
        root.render(
          <Composer
            onSend={(text, plan) => {
              sent.push([text, plan]);
              return new Promise<boolean>((resolve) => {
                resolvePending = resolve;
              });
            }}
            onCompact={() => {}}
            onStop={() => {}}
            running={false}
            disabled={false}
            contextTokens={100}
          />
        );
      });

      await act(async () => {
        setTextareaValue(textarea, "Original draft");
      });
      await act(async () => {
        sendBtn.click();
      });
      await act(async () => {
        setTextareaValue(textarea, "Newer edit while pending");
      });
      await act(async () => {
        resolvePending(true);
      });
      expect(textarea.value).toBe("Newer edit while pending");
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("Composer isolates submitting lock and drafts across session switches", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    let resolveA!: (accepted: boolean) => void;
    const onSend = () => new Promise<boolean>((resolve) => { resolveA = resolve; });

    try {
      await act(async () => {
        root.render(
          <Composer sessionKey="sess-a" onSend={onSend} onCompact={() => {}} onStop={() => {}} running={false} disabled={false} contextTokens={0} />
        );
      });
      const textarea = container.querySelector("textarea")!;
      const sendBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Send")!;
      await act(async () => { setTextareaValue(textarea, "Check logs"); });
      await act(async () => { sendBtn.click(); });
      expect(sendBtn.disabled).toBe(true);

      // Switching to sess-b with identical draft text must stay isolated when sess-a completes.
      await act(async () => {
        root.render(
          <Composer sessionKey="sess-b" onSend={async () => true} onCompact={() => {}} onStop={() => {}} running={false} disabled={false} contextTokens={0} />
        );
      });
      expect(textarea.value).toBe("");
      await act(async () => { setTextareaValue(textarea, "Check logs"); });
      expect(sendBtn.disabled).toBe(false);

      // Resolve A and verify B's identical draft was untouched.
      await act(async () => { resolveA(true); });
      expect(textarea.value).toBe("Check logs");
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("Composer promotes provisional server draft to new session on rejected first send", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    let resolveSend!: (accepted: boolean) => void;
    const onSend = () => new Promise<boolean>((resolve) => { resolveSend = resolve; });

    try {
      await act(async () => {
        root.render(
          <Composer sessionKey={null} provisionalKey="srv-1" onSend={onSend} onCompact={() => {}} onStop={() => {}} running={false} disabled={false} contextTokens={0} />
        );
      });
      const textarea = container.querySelector("textarea")!;
      const sendBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Send")!;
      await act(async () => { setTextareaValue(textarea, "First message"); });
      await act(async () => { sendBtn.click(); });

      // Promote key from provisional server UUID to newly created session id while send is in-flight.
      await act(async () => {
        root.render(
          <Composer sessionKey="sess-new" provisionalKey="srv-1" onSend={onSend} onCompact={() => {}} onStop={() => {}} running={false} disabled={false} contextTokens={0} />
        );
      });
      expect(textarea.value).toBe("First message");

      // Rejecting the first send leaves the draft visible under the new session key.
      await act(async () => { resolveSend(false); });
      expect(textarea.value).toBe("First message");
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("Sidebar row click in multi-select mode toggles selection without throwing", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const server: ServerProfile = {
      id: 1,
      name: "Test Server",
      panelUrl: "https://panel.example.test",
      nodeId: 1,
      uuid: "u-1",
      credentialsRef: "ptero/test/client",
    };
    const sessions: ChatSession[] = [
      {
        id: "s-1",
        serverUuid: "u-1",
        title: "First chat",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        compactedAt: null,
        contextTokens: 0,
        pinned: false,
      },
    ];

    try {
      await act(async () => {
        root.render(
          <Sidebar
            servers={[server]}
            activeServer={server}
            onSelectServer={() => {}}
            onAddPanel={() => {}}
            sessions={sessions}
            activeSession={sessions[0]}
            onSelectSession={() => {}}
            onCreateSession={() => {}}
            onDeleteSessions={() => {}}
            onRenameSession={() => {}}
            onPinSession={() => {}}
            onOpenSetup={() => {}}
            onOpenDocs={() => {}}
            onOpenSettings={() => {}}
          />
        );
      });

      const manageBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Manage")!;
      await act(async () => {
        manageBtn.click();
      });

      const rowBtn = Array.from(container.querySelectorAll("button.sidebar-row-main")).find((el) =>
        el.textContent?.includes("First chat")
      ) as HTMLButtonElement;
      expect(rowBtn).toBeDefined();
      await act(async () => {
        rowBtn.click();
      });
      const checkbox = container.querySelector("input[type='checkbox']") as HTMLInputElement;
      expect(checkbox.getAttribute("aria-label")).toBe("Select First chat");
      expect(checkbox.checked).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("tokens.css defines --bg-main, --border, and --bg", () => {
    const tokensCss = readFileSync(join(import.meta.dir, "../src/styles/tokens.css"), "utf8");
    const obsidianCss = readFileSync(join(import.meta.dir, "../src/styles/obsidian-tokens.css"), "utf8");
    expect(tokensCss).toContain('@import "./obsidian-tokens.css";');
    const css = obsidianCss + "\n" + tokensCss;
    expect(css).toContain("--bg-main:");
    expect(css).toContain("--border:");
    expect(css).toContain("--bg:");
  });

  test("Composer permission mode dropdown defaults to ask, disables in plan mode, and forwards autonomous", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const sent: Array<[string, boolean, string | undefined]> = [];

    try {
      await act(async () => {
        root.render(
          <Composer
            sessionKey="sess-perm"
            onSend={(text, plan, perm) => {
              sent.push([text, plan, perm]);
              return true;
            }}
            onCompact={() => {}}
            onStop={() => {}}
            running={false}
            disabled={false}
            contextTokens={0}
          />
        );
      });

      const select = container.querySelector("select[aria-label='Permission mode']") as HTMLSelectElement;
      const planCheckbox = container.querySelector("input[type='checkbox']") as HTMLInputElement;
      const textarea = container.querySelector("textarea")!;
      const sendBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Send")!;

      expect(select).toBeDefined();
      expect(select.value).toBe("ask");
      expect(select.disabled).toBe(false);

      // Switch to autonomous and send -> passes "autonomous" and clears chat box immediately.
      await act(async () => {
        select.value = "autonomous";
        select.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event);
      });
      expect(select.value).toBe("autonomous");

      await act(async () => {
        setTextareaValue(textarea, "Restart server");
      });
      await act(async () => {
        sendBtn.click();
      });
      expect(sent).toEqual([["Restart server", false, "autonomous"]]);
      expect(textarea.value).toBe("");

      // Enabling Plan mode disables the permission mode dropdown.
      await act(async () => {
        planCheckbox.click();
      });
      expect(select.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
