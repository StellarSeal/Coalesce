// Native job orchestrator: durable multi-step harness jobs with retries, cancellation, and per-server mutation locks.

import { randomUUID } from "node:crypto";
import type {
  OrchestratorJob,
  OrchestratorJobStatus,
  OrchestratorStep,
  OrchestratorStepStatus,
} from "@coalesce/shared";
import type { Db } from "../db";
import { decryptField, decryptNullableField, encryptField } from "../security/envelope";
import { redact } from "../security/redact";

interface JobRow {
  id: string;
  server_uuid: string;
  server_id: string;
  title: string;
  status: OrchestratorJobStatus;
  mutating: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface StepRow {
  id: string;
  job_id: string;
  server_uuid: string;
  step_index: number;
  name: string;
  harness_id: string | null;
  prompt: string;
  status: OrchestratorStepStatus;
  attempts: number;
  max_retries: number;
  output_redacted: string | null;
  error_redacted: string | null;
  started_at: string | null;
  finished_at: string | null;
}

function toStep(r: StepRow): OrchestratorStep {
  return {
    id: r.id,
    jobId: r.job_id,
    serverUuid: r.server_uuid,
    stepIndex: r.step_index,
    name: r.name,
    harnessId: r.harness_id,
    prompt: decryptField(r.prompt, "orchestrator_steps.prompt"),
    status: r.status,
    attempts: r.attempts,
    maxRetries: r.max_retries,
    outputRedacted: decryptNullableField(r.output_redacted, "orchestrator_steps.output_redacted"),
    errorRedacted: decryptNullableField(r.error_redacted, "orchestrator_steps.error_redacted"),
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

function toJob(r: JobRow, steps?: OrchestratorStep[]): OrchestratorJob {
  return {
    id: r.id,
    serverUuid: r.server_uuid,
    serverId: r.server_id,
    title: r.title,
    status: r.status,
    mutating: r.mutating === 1,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    ...(steps ? { steps } : {}),
  };
}

// Per-server mutation lock queues so mutating jobs serialize per server while read-only jobs run concurrently.
const mutationChains = new Map<string, Promise<void>>();
const activeControllers = new Map<string, AbortController>();

export async function withServerMutationLock<T>(serverUuid: string, fn: () => Promise<T>): Promise<T> {
  const prev = mutationChains.get(serverUuid) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  mutationChains.set(serverUuid, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (mutationChains.get(serverUuid) === chained) {
      mutationChains.delete(serverUuid);
    }
  }
}

export interface CreateJobStepInput {
  name: string;
  harnessId?: string | null;
  prompt: string;
  maxRetries?: number;
}

export interface CreateJobInput {
  serverUuid: string;
  serverId?: string;
  title: string;
  mutating?: boolean;
  createdBy?: string;
  steps: CreateJobStepInput[];
}

export function createJob(db: Db, input: CreateJobInput): OrchestratorJob {
  if (!input.steps.length) {
    throw new Error("job must include at least one step");
  }
  const jobId = randomUUID();
  const now = new Date().toISOString();
  const serverId = input.serverId ?? input.serverUuid;
  return db.transaction(() => {
    db.query(
      `INSERT INTO orchestrator_jobs (id, server_uuid, server_id, title, status, mutating, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
    ).run(jobId, input.serverUuid, serverId, input.title.trim(), input.mutating ? 1 : 0, input.createdBy ?? "operator", now, now);

    const insStep = db.query(
      `INSERT INTO orchestrator_steps (id, job_id, server_uuid, step_index, name, harness_id, prompt, status, attempts, max_retries)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`
    );
    input.steps.forEach((step, idx) => {
      const retries = Math.max(0, Math.min(5, Math.trunc(step.maxRetries ?? 0)));
      insStep.run(
        randomUUID(),
        jobId,
        input.serverUuid,
        idx,
        step.name.trim(),
        step.harnessId ?? null,
        encryptField(redact(step.prompt), "orchestrator_steps.prompt"),
        retries
      );
    });
    return getJob(db, jobId)!;
  })();
}

export function getJob(db: Db, jobId: string): OrchestratorJob | null {
  const row = db.query("SELECT * FROM orchestrator_jobs WHERE id = ?").get(jobId) as JobRow | null;
  if (!row) return null;
  const steps = (
    db.query("SELECT * FROM orchestrator_steps WHERE job_id = ? ORDER BY step_index ASC").all(jobId) as StepRow[]
  ).map(toStep);
  return toJob(row, steps);
}

export function listJobs(db: Db, serverUuid?: string, limit = 50): OrchestratorJob[] {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
  const rows = serverUuid
    ? (db
        .query("SELECT * FROM orchestrator_jobs WHERE server_uuid = ? ORDER BY created_at DESC LIMIT ?")
        .all(serverUuid, safeLimit) as JobRow[])
    : (db.query("SELECT * FROM orchestrator_jobs ORDER BY created_at DESC LIMIT ?").all(safeLimit) as JobRow[]);
  return rows.map((r) => toJob(r));
}

export function cancelJob(db: Db, jobId: string): OrchestratorJob | null {
  const job = getJob(db, jobId);
  if (!job) return null;
  if (["succeeded", "failed", "cancelled", "interrupted"].includes(job.status)) {
    return job;
  }
  const now = new Date().toISOString();
  db.query("UPDATE orchestrator_jobs SET status = 'cancelled', updated_at = ?, finished_at = ? WHERE id = ?").run(
    now,
    now,
    jobId
  );
  db.query(
    "UPDATE orchestrator_steps SET status = 'cancelled', finished_at = ? WHERE job_id = ? AND status IN ('pending','running')"
  ).run(now, jobId);
  activeControllers.get(jobId)?.abort(new Error("job cancelled by operator"));
  return getJob(db, jobId);
}

export function markStepSucceeded(db: Db, stepId: string, output: string, finishedAt = new Date().toISOString()): void {
  const encrypted = encryptField(redact(output), "orchestrator_steps.output_redacted");
  db.query("UPDATE orchestrator_steps SET status = 'succeeded', output_redacted = ?, finished_at = ? WHERE id = ?").run(
    encrypted,
    finishedAt,
    stepId
  );
}

export function markStepFailed(
  db: Db,
  stepId: string,
  status: Extract<OrchestratorStepStatus, "failed" | "cancelled" | "skipped">,
  error: string | null,
  finishedAt = new Date().toISOString()
): void {
  const encrypted = error != null ? encryptField(redact(error), "orchestrator_steps.error_redacted") : null;
  db.query("UPDATE orchestrator_steps SET status = ?, error_redacted = ?, finished_at = ? WHERE id = ?").run(
    status,
    encrypted,
    finishedAt,
    stepId
  );
}

export type StepExecutor = (step: OrchestratorStep, signal: AbortSignal) => Promise<string>;

export async function runJob(db: Db, jobId: string, executor: StepExecutor): Promise<OrchestratorJob> {
  const initial = getJob(db, jobId);
  if (!initial) throw new Error(`job not found: ${jobId}`);

  const execute = async (): Promise<OrchestratorJob> => {
    const current = getJob(db, jobId);
    if (!current || current.status === "cancelled") {
      return current ?? initial;
    }
    const controller = new AbortController();
    activeControllers.set(jobId, controller);
    const startNow = new Date().toISOString();
    db.query("UPDATE orchestrator_jobs SET status = 'running', started_at = ?, updated_at = ? WHERE id = ?").run(
      startNow,
      startNow,
      jobId
    );

    let failed = false;
    try {
      const steps = current.steps ?? [];
      for (const step of steps) {
        const refreshed = getJob(db, jobId);
        if (!refreshed || refreshed.status === "cancelled" || controller.signal.aborted) {
          return refreshed ?? current;
        }
        let succeeded = false;
        let lastErr = "";
        for (let attempt = 1; attempt <= step.maxRetries + 1; attempt++) {
          if (controller.signal.aborted) break;
          const stepStart = new Date().toISOString();
          db.query(
            "UPDATE orchestrator_steps SET status = 'running', attempts = ?, started_at = ?, error_redacted = NULL WHERE id = ?"
          ).run(attempt, stepStart, step.id);
          try {
            const out = await executor({ ...step, attempts: attempt }, controller.signal);
            if (controller.signal.aborted) break;
            markStepSucceeded(db, step.id, out);
            succeeded = true;
            break;
          } catch (e) {
            lastErr = redact(e instanceof Error ? e.message : String(e));
            if (controller.signal.aborted) break;
            if (attempt <= step.maxRetries) {
              continue;
            }
            markStepFailed(db, step.id, "failed", lastErr);
          }
        }
        if (controller.signal.aborted) {
          const endNow = new Date().toISOString();
          db.query("UPDATE orchestrator_jobs SET status = 'cancelled', updated_at = ?, finished_at = ? WHERE id = ?").run(
            endNow,
            endNow,
            jobId
          );
          return getJob(db, jobId)!;
        }
        if (!succeeded) {
          failed = true;
          db.query(
            "UPDATE orchestrator_steps SET status = 'skipped' WHERE job_id = ? AND step_index > ? AND status = 'pending'"
          ).run(jobId, step.stepIndex);
          break;
        }
      }
      const endNow = new Date().toISOString();
      const finalStatus: OrchestratorJobStatus = failed ? "failed" : "succeeded";
      db.query(
        "UPDATE orchestrator_jobs SET status = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status = 'running'"
      ).run(finalStatus, endNow, endNow, jobId);
      return getJob(db, jobId)!;
    } finally {
      activeControllers.delete(jobId);
    }
  };

  return initial.mutating ? withServerMutationLock(initial.serverUuid, execute) : execute();
}
