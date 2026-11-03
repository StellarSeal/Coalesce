export type StartupStage = "daemon" | "workspace" | "ready";

export interface StartupApi {
  health: () => Promise<{ ok: boolean }>;
  accessPoints: () => Promise<unknown[]>;
}

export interface StartupOptions {
  deadlineMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: { aborted: boolean };
  /** Per-attempt cap so a hung request cannot outlive the deadline. */
  attemptMs?: number;
}

function capped<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new Error("request timed out")), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

/**
 * Waits for real readiness: authenticated daemon /health, then a successful
 * workspace query. `needsOnboarding` is true only when that query succeeded
 * and returned no panels - a failed request is never "first run".
 */
export async function runStartup(
  api: StartupApi,
  onStage: (s: StartupStage) => void,
  opts: StartupOptions = {},
): Promise<{ needsOnboarding: boolean }> {
  const deadlineMs = opts.deadlineMs ?? 30_000;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const attemptMs = opts.attemptMs ?? 3_000;
  const end = now() + deadlineMs;
  let delay = 100;
  let stage: StartupStage = "daemon";
  let lastErr = "";
  onStage(stage);
  while (now() < end) {
    if (opts.signal?.aborted) throw new Error("Startup cancelled");
    try {
      if (stage === "daemon") {
        if ((await capped(api.health(), attemptMs)).ok) {
          stage = "workspace";
          onStage(stage);
          delay = 100;
        }
      }
      if (stage === "workspace") {
        const aps = await capped(api.accessPoints(), attemptMs);
        onStage("ready");
        return { needsOnboarding: aps.length === 0 };
      }
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    await sleep(delay);
    delay = Math.min(delay * 2, 500);
  }
  const what = stage === "daemon" ? "Daemon did not respond" : "Workspace did not load";
  throw new Error(lastErr ? `${what}: ${lastErr}` : what);
}
