import { expect, test } from "bun:test";
import { runStartup, type StartupStage } from "../src/lib/startup";

const fast = { sleep: async () => {} };

test("advances daemon -> workspace -> ready as requests succeed", async () => {
  const stages: StartupStage[] = [];
  let health = 0;
  const r = await runStartup(
    { health: async () => ({ ok: ++health >= 3 }), accessPoints: async () => [{}] },
    (s) => stages.push(s),
    fast,
  );
  expect(stages).toEqual(["daemon", "workspace", "ready"]);
  expect(health).toBe(3);
  expect(r.needsOnboarding).toBe(false);
});

test("onboarding only after a successful empty response", async () => {
  const r = await runStartup({ health: async () => ({ ok: true }), accessPoints: async () => [] }, () => {}, fast);
  expect(r.needsOnboarding).toBe(true);
});

test("failed workspace request retries and never reports onboarding", async () => {
  let calls = 0;
  const r = await runStartup(
    {
      health: async () => ({ ok: true }),
      accessPoints: async () => {
        if (++calls < 3) throw new Error("401");
        return [{}];
      },
    },
    () => {},
    fast,
  );
  expect(calls).toBe(3);
  expect(r.needsOnboarding).toBe(false);
});

test("persistent failure rejects at the deadline with context", async () => {
  let t = 0;
  const p = runStartup(
    { health: async () => { throw new Error("refused"); }, accessPoints: async () => [] },
    () => {},
    { sleep: async () => { t += 1000; }, now: () => t, deadlineMs: 5000 },
  );
  await expect(p).rejects.toThrow("Daemon did not respond: refused");
});

test("hung request is capped per attempt", async () => {
  let n = 0;
  const r = await runStartup(
    {
      health: () => (++n === 1 ? new Promise(() => {}) : Promise.resolve({ ok: true })),
      accessPoints: async () => [{}],
    },
    () => {},
    { ...fast, attemptMs: 20 },
  );
  expect(n).toBe(2);
  expect(r.needsOnboarding).toBe(false);
});

test("abort signal cancels the loop", async () => {
  const ctl = { aborted: false };
  const p = runStartup(
    { health: async () => { ctl.aborted = true; return { ok: false }; }, accessPoints: async () => [] },
    () => {},
    { signal: ctl, sleep: async () => {} },
  );
  await expect(p).rejects.toThrow("Startup cancelled");
});
