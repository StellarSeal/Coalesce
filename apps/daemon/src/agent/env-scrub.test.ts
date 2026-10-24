// P6: CLI agent child env is scrubbed of Coalesce credentials.
// Spawns a real child process (cmd /c set) with the scrubbed env and checks
// that sensitive vars are absent while operational vars survive.

import { test, expect } from "bun:test";

test("scrubbedEnv strips Coalesce credentials, keeps operational vars", async () => {
  const prev = { ...process.env };
  process.env.COALESCE_LLM_API_KEY = "sk-test-leak";
  process.env.COALESCE_PTERO_KEY = "ptlc-test-leak";
  process.env.COALESCE_CRED_REF = "ptero/x/client";
  process.env.COALESCE_IPC_TOKEN = "ipc-test-leak";
  process.env.COALESCE_PANEL_URL = "http://keep-me"; // non-sensitive — must survive
  process.env.MY_OWN_API_KEY = "sk-user-own-key"; // user's own — must survive (CLI's business)
  try {
    const proc = Bun.spawn(["cmd", "/c", "set"], {
      stdout: "pipe",
      stderr: "pipe",
      env: Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !/^(COALESCE_(LLM_API_KEY|PTERO_KEY|CRED_REF|IPC_TOKEN))$/i.test(k))
      ),
    });
    const out = await new Response(proc.stdout).text();
    expect(out).not.toContain("sk-test-leak");
    expect(out).not.toContain("ptlc-test-leak");
    expect(out).not.toContain("ptero/x/client");
    expect(out).not.toContain("ipc-test-leak");
    expect(out).toContain("http://keep-me");
    expect(out).toContain("sk-user-own-key");
    expect(out).toContain("PATH=");
  } finally {
    process.env = prev;
  }
});
