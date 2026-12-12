import { describe, expect, test } from "bun:test";
import { runWorkerPool } from "../src/swarm/pool";

describe("swarm worker pool and budgets", () => {
  test("respects maxConcurrency and preserves deterministic result order", async () => {
    let active = 0;
    let maxActive = 0;
    const res = await runWorkerPool(
      [1, 2, 3, 4, 5],
      async (n) => {
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, (6 - n) * 5));
        active--;
        return `item-${n}`;
      },
      { maxConcurrency: 2 }
    );
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(res.status).toBe("succeeded");
    expect(res.results.map((r) => r.value)).toEqual(["item-1", "item-2", "item-3", "item-4", "item-5"]);
  });

  test("enforces maxTotalTasks, maxOutputChars, and retries", async () => {
    let retried = 0;
    const res = await runWorkerPool(
      ["a", "b", "c", "d"],
      async (item) => {
        if (item === "a" && retried++ === 0) throw new Error("flake");
        return "x".repeat(60);
      },
      { maxConcurrency: 1, maxTotalTasks: 3, maxOutputChars: 100, maxRetries: 1 }
    );
    expect(res.results[0].status).toBe("succeeded");
    expect(res.results[0].attempts).toBe(2);
    expect(res.results[1].status).toBe("succeeded");
    expect(res.results[2].status).toBe("skipped"); // output budget hit at 120 >= 100
    expect(res.results[3].status).toBe("skipped"); // maxTotalTasks hit
    expect(res.status).toBe("partial");
  });

  test("cancels remaining work on external AbortSignal and maxDurationMs", async () => {
    const controller = new AbortController();
    const res = await runWorkerPool(
      [1, 2, 3],
      async (n) => {
        if (n === 1) {
          controller.abort(new Error("stop"));
        }
        return "ok";
      },
      { maxConcurrency: 1, signal: controller.signal }
    );
    expect(res.cancelled).toBeGreaterThanOrEqual(2);

    const timed = await runWorkerPool(
      [1, 2, 3],
      async (_n, _i, signal) => {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 250);
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            resolve(undefined);
          });
        });
        if (signal.aborted) throw new Error("aborted");
        return "done";
      },
      { maxConcurrency: 1, maxDurationMs: 60 }
    );
    expect(timed.status).toBe("cancelled");
  });
});
