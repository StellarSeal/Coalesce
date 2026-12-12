// Bounded async worker pool for scoped Coalesce swarms.
// Enforces concurrency, task count, wall-clock duration, cumulative output chars, retries, and abort signals.

import type { SwarmBudget, SwarmRunStatus, SwarmTaskResult } from "@coalesce/shared";

export interface WorkerPoolOptions<TOutput> extends SwarmBudget {
  signal?: AbortSignal;
  measureOutputChars?: (value: TOutput) => number;
}

export interface WorkerPoolResult<TOutput> {
  status: SwarmRunStatus;
  results: SwarmTaskResult<TOutput>[];
  spentMs: number;
  totalOutputChars: number;
  completed: number;
  failed: number;
  skipped: number;
  cancelled: number;
}

function defaultMeasureOutput(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (value === undefined || value === null) return 0;
  try {
    return JSON.stringify(value).length;
  } catch {
    return String(value).length;
  }
}

export async function runWorkerPool<TInput, TOutput>(
  items: TInput[],
  worker: (item: TInput, index: number, signal: AbortSignal) => Promise<TOutput>,
  opts: WorkerPoolOptions<TOutput> = {}
): Promise<WorkerPoolResult<TOutput>> {
  const maxConcurrency = Math.min(8, Math.max(1, Math.trunc(opts.maxConcurrency ?? 3)));
  const maxTotalTasks = Math.max(0, Math.trunc(opts.maxTotalTasks ?? items.length));
  const maxDurationMs = Math.max(50, Math.trunc(opts.maxDurationMs ?? 300_000));
  const maxOutputChars = Math.max(1, Math.trunc(opts.maxOutputChars ?? 200_000));
  const maxRetries = Math.min(2, Math.max(0, Math.trunc(opts.maxRetries ?? 0)));
  const measure = opts.measureOutputChars ?? defaultMeasureOutput;

  const startedAt = Date.now();
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort(opts.signal?.reason ?? new Error("swarm aborted"));
  if (opts.signal) {
    if (opts.signal.aborted) onExternalAbort();
    else opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`swarm exceeded maxDurationMs (${maxDurationMs})`));
  }, maxDurationMs);

  const results: SwarmTaskResult<TOutput>[] = new Array(items.length);
  let nextIdx = 0;
  let totalOutputChars = 0;
  let budgetExhausted = false;

  const runNext = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;

      if (idx >= maxTotalTasks || budgetExhausted) {
        results[idx] = {
          index: idx,
          status: "skipped",
          attempts: 0,
          durationMs: 0,
          outputChars: 0,
          error: idx >= maxTotalTasks ? "exceeded maxTotalTasks budget" : "exceeded maxOutputChars budget",
        };
        continue;
      }

      if (controller.signal.aborted) {
        results[idx] = {
          index: idx,
          status: "cancelled",
          attempts: 0,
          durationMs: 0,
          outputChars: 0,
          error: timedOut ? "maxDurationMs exceeded" : "aborted",
        };
        continue;
      }

      const taskStart = Date.now();
      let attempts = 0;
      let done = false;
      let lastErr = "";

      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        if (controller.signal.aborted) break;
        attempts = attempt;
        try {
          const value = await worker(items[idx], idx, controller.signal);
          const chars = measure(value);
          totalOutputChars += chars;
          if (totalOutputChars >= maxOutputChars) {
            budgetExhausted = true;
          }
          results[idx] = {
            index: idx,
            status: "succeeded",
            attempts,
            durationMs: Date.now() - taskStart,
            outputChars: chars,
            value,
          };
          done = true;
          break;
        } catch (e) {
          lastErr = e instanceof Error ? e.message : String(e);
        }
      }

      if (!done) {
        results[idx] = {
          index: idx,
          status: controller.signal.aborted ? "cancelled" : "failed",
          attempts,
          durationMs: Date.now() - taskStart,
          outputChars: 0,
          error: lastErr || (timedOut ? "maxDurationMs exceeded" : "aborted"),
        };
      }
    }
  };

  try {
    const workerCount = Math.min(maxConcurrency, Math.max(1, items.length));
    await Promise.all(Array.from({ length: workerCount }, () => runNext()));
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }

  let completed = 0;
  let failed = 0;
  let skipped = 0;
  let cancelled = 0;
  for (const r of results) {
    if (r.status === "succeeded") completed++;
    else if (r.status === "failed") failed++;
    else if (r.status === "skipped") skipped++;
    else cancelled++;
  }

  let status: SwarmRunStatus;
  if (cancelled > 0 && completed === 0) status = "cancelled";
  else if (completed === items.length && items.length > 0) status = "succeeded";
  else if (completed > 0) status = "partial";
  else status = items.length === 0 ? "succeeded" : "failed";

  return {
    status,
    results,
    spentMs: Date.now() - startedAt,
    totalOutputChars,
    completed,
    failed,
    skipped,
    cancelled,
  };
}
