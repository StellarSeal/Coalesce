// SQLite-backed task scheduler with atomic leases, retry backoff, and desktop_only mode gating.

import { randomUUID } from "node:crypto";
import type { ScheduledTask, ScheduledTaskMode } from "@coalesce/shared";
import type { Db } from "../db";
import { decryptField, decryptNullableField, encryptField, encryptNullableField } from "../security/envelope";
import { redact } from "../security/redact";
import { createJob, runJob, type StepExecutor } from "./jobs";

interface ScheduledTaskRow {
  id: string;
  server_uuid: string;
  name: string;
  interval_seconds: number;
  mode: ScheduledTaskMode;
  enabled: number;
  mutating: number;
  harness_id: string | null;
  prompt: string;
  lease_owner: string | null;
  lease_until: string | null;
  next_run_at: string;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  retry_count: number;
  max_retries: number;
  created_at: string;
  updated_at: string;
}

function toTask(r: ScheduledTaskRow): ScheduledTask {
  return {
    id: r.id,
    serverUuid: r.server_uuid,
    name: r.name,
    intervalSeconds: r.interval_seconds,
    mode: r.mode,
    enabled: r.enabled === 1,
    mutating: r.mutating === 1,
    harnessId: r.harness_id,
    prompt: decryptField(r.prompt, "scheduled_tasks.prompt"),
    leaseOwner: r.lease_owner,
    leaseUntil: r.lease_until,
    nextRunAt: r.next_run_at,
    lastRunAt: r.last_run_at,
    lastStatus: r.last_status,
    lastError: decryptNullableField(r.last_error, "scheduled_tasks.last_error"),
    retryCount: r.retry_count,
    maxRetries: r.max_retries,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface CreateScheduledTaskInput {
  serverUuid: string;
  name: string;
  intervalSeconds: number;
  mode?: ScheduledTaskMode;
  enabled?: boolean;
  mutating?: boolean;
  harnessId?: string | null;
  prompt: string;
  maxRetries?: number;
  nextRunAt?: string;
}

export function createScheduledTask(db: Db, input: CreateScheduledTaskInput): ScheduledTask {
  const interval = Math.max(10, Math.trunc(input.intervalSeconds));
  const maxRetries = Math.max(0, Math.min(10, Math.trunc(input.maxRetries ?? 2)));
  const mode: ScheduledTaskMode = input.mode === "always" ? "always" : "desktop_only";
  const id = randomUUID();
  const now = new Date();
  const nowIso = now.toISOString();
  const nextRunAt = input.nextRunAt ?? new Date(now.getTime() + interval * 1000).toISOString();

  db.query(
    `INSERT INTO scheduled_tasks
       (id, server_uuid, name, interval_seconds, mode, enabled, mutating, harness_id, prompt, next_run_at, max_retries, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.serverUuid,
    input.name.trim(),
    interval,
    mode,
    input.enabled === false ? 0 : 1,
    input.mutating === true ? 1 : 0,
    input.harnessId ?? null,
    encryptField(redact(input.prompt), "scheduled_tasks.prompt"),
    nextRunAt,
    maxRetries,
    nowIso,
    nowIso
  );
  return getScheduledTask(db, id)!;
}

export function getScheduledTask(db: Db, id: string): ScheduledTask | null {
  const row = db.query("SELECT * FROM scheduled_tasks WHERE id = ?").get(id) as ScheduledTaskRow | null;
  return row ? toTask(row) : null;
}

export function listScheduledTasks(db: Db, serverUuid?: string): ScheduledTask[] {
  const rows = serverUuid
    ? (db
        .query("SELECT * FROM scheduled_tasks WHERE server_uuid = ? ORDER BY created_at DESC")
        .all(serverUuid) as ScheduledTaskRow[])
    : (db.query("SELECT * FROM scheduled_tasks ORDER BY created_at DESC").all() as ScheduledTaskRow[]);
  return rows.map(toTask);
}

export interface UpdateScheduledTaskPatch {
  name?: string;
  intervalSeconds?: number;
  mode?: ScheduledTaskMode;
  enabled?: boolean;
  mutating?: boolean;
  harnessId?: string | null;
  prompt?: string;
  maxRetries?: number;
  nextRunAt?: string;
}

export function updateScheduledTask(db: Db, id: string, patch: UpdateScheduledTaskPatch): ScheduledTask | null {
  const existing = getScheduledTask(db, id);
  if (!existing) return null;
  const now = new Date().toISOString();
  db.query(
    `UPDATE scheduled_tasks
     SET name = ?, interval_seconds = ?, mode = ?, enabled = ?, mutating = ?,
         harness_id = ?, prompt = ?, max_retries = ?, next_run_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    patch.name !== undefined ? patch.name.trim() : existing.name,
    patch.intervalSeconds !== undefined ? Math.max(10, Math.trunc(patch.intervalSeconds)) : existing.intervalSeconds,
    patch.mode ?? existing.mode,
    patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
    patch.mutating !== undefined ? (patch.mutating ? 1 : 0) : existing.mutating ? 1 : 0,
    patch.harnessId !== undefined ? patch.harnessId : existing.harnessId,
    encryptField(patch.prompt !== undefined ? redact(patch.prompt) : existing.prompt, "scheduled_tasks.prompt"),
    patch.maxRetries !== undefined ? Math.max(0, Math.min(10, Math.trunc(patch.maxRetries))) : existing.maxRetries,
    patch.nextRunAt ?? existing.nextRunAt,
    now,
    id
  );
  return getScheduledTask(db, id);
}

export function deleteScheduledTask(db: Db, id: string): boolean {
  return db.query("DELETE FROM scheduled_tasks WHERE id = ?").run(id).changes > 0;
}

/**
 * Atomically claim due tasks for `ownerId` so concurrent scheduler ticks never double-fire.
 */
export function claimDueTasks(
  db: Db,
  ownerId: string,
  now: Date = new Date(),
  leaseMs = 60_000,
  opts: { desktopActive?: boolean } = {}
): ScheduledTask[] {
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
  const desktopActive = opts.desktopActive !== false;

  return db.transaction(() => {
    const modeFilter = desktopActive ? "" : "AND mode = 'always'";
    const candidates = db
      .query(
        `SELECT * FROM scheduled_tasks
         WHERE enabled = 1
           AND next_run_at <= ?
           AND (lease_until IS NULL OR lease_until <= ?)
           ${modeFilter}
         ORDER BY next_run_at ASC`
      )
      .all(nowIso, nowIso) as ScheduledTaskRow[];

    const claimed: ScheduledTask[] = [];
    const upd = db.query(
      `UPDATE scheduled_tasks
       SET lease_owner = ?, lease_until = ?, updated_at = ?
       WHERE id = ? AND (lease_until IS NULL OR lease_until <= ?)`
    );
    for (const row of candidates) {
      if (upd.run(ownerId, leaseUntil, nowIso, row.id, nowIso).changes === 1) {
        claimed.push(getScheduledTask(db, row.id)!);
      }
    }
    return claimed;
  })();
}

export interface TickSchedulerOptions {
  ownerId?: string;
  now?: Date;
  leaseMs?: number;
  desktopActive?: boolean;
  executor: StepExecutor;
}

export async function runScheduledTaskNow(
  db: Db,
  task: ScheduledTask,
  executor: StepExecutor,
  now: Date = new Date()
): Promise<{ task: ScheduledTask; jobStatus: string }> {
  const job = createJob(db, {
    serverUuid: task.serverUuid,
    title: `Scheduled: ${task.name}`,
    mutating: task.mutating,
    createdBy: "scheduler",
    steps: [
      {
        name: task.name,
        harnessId: task.harnessId,
        prompt: task.prompt,
        maxRetries: task.maxRetries,
      },
    ],
  });

  const finished = await runJob(db, job.id, executor);
  const nowIso = now.toISOString();
  const succeeded = finished.status === "succeeded";
  const nextRetry = succeeded ? 0 : task.retryCount + 1;
  const backoffSec = succeeded
    ? task.intervalSeconds
    : Math.min(task.intervalSeconds, 30 * Math.pow(2, Math.min(nextRetry - 1, 5)));
  const nextRunAt = new Date(now.getTime() + backoffSec * 1000).toISOString();
  const lastError = succeeded
    ? null
    : redact(finished.steps?.find((s) => s.errorRedacted)?.errorRedacted ?? `job ended with status: ${finished.status}`);

  db.query(
    `UPDATE scheduled_tasks
     SET lease_owner = NULL, lease_until = NULL, last_run_at = ?, last_status = ?,
         last_error = ?, retry_count = ?, next_run_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    nowIso,
    finished.status,
    encryptNullableField(lastError, "scheduled_tasks.last_error"),
    nextRetry,
    nextRunAt,
    nowIso,
    task.id
  );

  return { task: getScheduledTask(db, task.id)!, jobStatus: finished.status };
}

export async function tickScheduler(
  db: Db,
  opts: TickSchedulerOptions
): Promise<{ claimed: number; succeeded: number; failed: number }> {
  const ownerId = opts.ownerId ?? `sched-${process.pid}`;
  const now = opts.now ?? new Date();
  const tasks = claimDueTasks(db, ownerId, now, opts.leaseMs ?? 60_000, {
    desktopActive: opts.desktopActive,
  });
  let succeeded = 0;
  let failed = 0;
  for (const task of tasks) {
    const res = await runScheduledTaskNow(db, task, opts.executor, now);
    if (res.jobStatus === "succeeded") succeeded++;
    else failed++;
  }
  return { claimed: tasks.length, succeeded, failed };
}

export class TaskScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private db: Db,
    private executor: StepExecutor,
    private intervalMs = 15_000,
    private isDesktopActive: () => boolean = () => true
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void tickScheduler(this.db, {
        executor: this.executor,
        desktopActive: this.isDesktopActive(),
      }).finally(() => {
        this.running = false;
      });
    }, this.intervalMs);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
