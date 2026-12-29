import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { httpBaseUrl, wsBaseUrl, _setIpcPortForTest } from "../src/lib/ipc-config";

test("ipc-config defaults to 127.0.0.1:8787 and honors custom port override", async () => {
  try {
    _setIpcPortForTest(null);
    expect(await httpBaseUrl()).toBe("http://127.0.0.1:8787");
    expect(await wsBaseUrl()).toBe("ws://127.0.0.1:8787");

    _setIpcPortForTest(19456);
    expect(await httpBaseUrl()).toBe("http://127.0.0.1:19456");
    expect(await wsBaseUrl()).toBe("ws://127.0.0.1:19456");
  } finally {
    _setIpcPortForTest(null);
  }
});

test("OnboardingWizard starts with empty connection/model fields and neutral placeholders", () => {
  const src = readFileSync(join(import.meta.dir, "../src/components/OnboardingWizard.tsx"), "utf8");
  expect(src).toContain('const [llmModel, setLlmModel] = useState("");');
  expect(src).toContain('const [llmBaseUrl, setLlmBaseUrl] = useState("");');
  const panel = readFileSync(join(import.meta.dir, "../src/components/PanelForm.tsx"), "utf8");
  expect(panel).toContain('const [panelUrl, setPanelUrl] = useState("");');
  expect(panel).toContain('placeholder="https://panel.example.com"');
  expect(src).toContain('placeholder="https://api.openai.com/v1"');
  expect(src).toContain('placeholder="e.g. gpt-4o"');
});

test("tauri.conf.json configures a non-null CSP", () => {
  const conf = JSON.parse(readFileSync(join(import.meta.dir, "../src-tauri/tauri.conf.json"), "utf8")) as {
    app: { security: { csp: string | null } };
  };
  expect(typeof conf.app.security.csp).toBe("string");
  expect(conf.app.security.csp).toContain("default-src 'self'");
  expect(conf.app.security.csp).toContain("object-src 'none'");
});
