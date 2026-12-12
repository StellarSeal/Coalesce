// Scoped, read-only server discovery swarm.
// Runs sharded discovery through the bounded worker pool, tracks a parent orchestrator job,
// and saves every result strictly as status='candidate' for human review.

import type { KnowledgeFormat, KnowledgeScope, SwarmBudget, SwarmRunStatus, SwarmTaskResult } from "@coalesce/shared";
import type { Db } from "../db";
import { upsertKnowledgeDocument } from "../knowledge/bank";
import { ensureKnowledgeLayout, readKnowledgeSalt } from "../knowledge/layout";
import { createJob, getJob } from "../orchestrator/jobs";
import { runWorkerPool } from "./pool";

export type DiscoveryShardId = "overview" | "plugins" | "configs" | "economy" | "items" | "raids" | "roadmap";

export interface DiscoveryShardSpec {
  id: DiscoveryShardId;
  scope: KnowledgeScope;
  title: string;
  prompt: string;
}

export const DISCOVERY_SHARDS: DiscoveryShardSpec[] = [
  {
    id: "overview",
    scope: "overview",
    title: "Server Overview",
    prompt: "Summarize server version, egg/runtime, node limits, and core gameplay mode using [observed] claims.",
  },
  {
    id: "plugins",
    scope: "plugins",
    title: "Plugin Inventory",
    prompt: "List installed plugins, versions, and key dependencies using [observed] claims.",
  },
  {
    id: "configs",
    scope: "configs",
    title: "Core Configuration",
    prompt: "Document critical server.properties, Paper/Spigot tuning, and notable plugin settings (redact secrets).",
  },
  {
    id: "economy",
    scope: "economy",
    title: "Economy & Shops",
    prompt: "Document currencies, shop/auction taxes, faucets, sinks, and economic risks using [observed] or [inferred] tags.",
  },
  {
    id: "items",
    scope: "items",
    title: "Custom Items & Progression",
    prompt: "Catalog custom items, tiers, crates, and progression loops found in plugin configs.",
  },
  {
    id: "raids",
    scope: "raids",
    title: "Raids, Bosses & Events",
    prompt: "Document boss schedules, dungeons, event loops, and reward tables.",
  },
  {
    id: "roadmap",
    scope: "roadmap",
    title: "Operational Risks & Roadmap",
    prompt: "Summarize observed anomalies, upgrade debt, and prioritized maintenance ideas.",
  },
];

export interface DiscoveryShardOutput {
  title?: string;
  content: string;
  format?: KnowledgeFormat;
}

export type DiscoveryShardRunner = (
  shard: DiscoveryShardSpec,
  signal: AbortSignal
) => Promise<DiscoveryShardOutput>;

export interface RunDiscoverySwarmOptions {
  serverUuid: string;
  serverId?: string;
  workspacePath?: string;
  shards?: DiscoveryShardId[];
  budget?: SwarmBudget;
  harnessId?: string | null;
  runner: DiscoveryShardRunner;
  signal?: AbortSignal;
}

export interface DiscoverySwarmReport {
  jobId: string;
  sourceRef: string;
  status: SwarmRunStatus;
  createdDocIds: string[];
  shardResults: SwarmTaskResult<{ shardId: DiscoveryShardId; docId: string; docPath: string }>[];
}

export function resolveDiscoveryShards(ids?: DiscoveryShardId[]): DiscoveryShardSpec[] {
  if (!ids || ids.length === 0) return DISCOVERY_SHARDS;
  const set = new Set(ids);
  return DISCOVERY_SHARDS.filter((s) => set.has(s.id));
}

export async function runDiscoverySwarm(
  db: Db,
  opts: RunDiscoverySwarmOptions
): Promise<DiscoverySwarmReport> {
  const shards = resolveDiscoveryShards(opts.shards);
  if (shards.length === 0) {
    throw new Error("no valid discovery shards selected");
  }
  const serverId = opts.serverId ?? opts.serverUuid;
  const salt = opts.workspacePath ? readKnowledgeSalt(ensureKnowledgeLayout(opts.workspacePath)) : undefined;

  const job = createJob(db, {
    serverUuid: opts.serverUuid,
    serverId,
    title: `Discovery swarm (${shards.map((s) => s.id).join(", ")})`,
    mutating: false,
    createdBy: "swarm",
    steps: shards.map((s) => ({
      name: `shard:${s.id}`,
      harnessId: opts.harnessId ?? null,
      prompt: s.prompt,
      maxRetries: opts.budget?.maxRetries ?? 0,
    })),
  });

  const sourceRef = `swarm:${job.id}`;
  const startNow = new Date().toISOString();
  db.query("UPDATE orchestrator_jobs SET status = 'running', started_at = ?, updated_at = ? WHERE id = ?").run(
    startNow,
    startNow,
    job.id
  );

  const createdDocIds: string[] = [];

  const pool = await runWorkerPool(
    shards,
    async (shard, idx, signal) => {
      const stepRow = job.steps?.[idx];
      if (stepRow) {
        db.query("UPDATE orchestrator_steps SET status = 'running', attempts = attempts + 1, started_at = ? WHERE id = ?").run(
          new Date().toISOString(),
          stepRow.id
        );
      }
      const out = await opts.runner(shard, signal);
      const format = out.format ?? "markdown";
      const ext = format === "json" ? "json" : format === "csv" ? "csv" : "md";
      const docPath = `candidates/swarm/${shard.id}.${ext}`;
      // Invariant: discovery swarm ALWAYS writes status='candidate' and never self-publishes.
      const doc = upsertKnowledgeDocument(db, {
        serverUuid: opts.serverUuid,
        serverId,
        path: docPath,
        title: out.title?.trim() || shard.title,
        format,
        scope: shard.scope,
        classification: "operator_internal",
        status: "candidate",
        content: out.content,
        sourceRef,
        sourcePath: docPath,
        createdBy: "swarm",
        salt,
      });
      createdDocIds.push(doc.id);
      if (stepRow) {
        db.query(
          "UPDATE orchestrator_steps SET status = 'succeeded', output_redacted = ?, finished_at = ? WHERE id = ?"
        ).run(`candidate:${doc.path}`, new Date().toISOString(), stepRow.id);
      }
      return { shardId: shard.id, docId: doc.id, docPath: doc.path };
    },
    {
      ...opts.budget,
      signal: opts.signal,
      measureOutputChars: (val) => val.docPath.length + val.docId.length,
    }
  );

  const endNow = new Date().toISOString();
  // Reconcile any skipped/failed/cancelled step rows.
  for (const r of pool.results) {
    const stepRow = job.steps?.[r.index];
    if (!stepRow || r.status === "succeeded") continue;
    db.query("UPDATE orchestrator_steps SET status = ?, error_redacted = ?, finished_at = ? WHERE id = ?").run(
      r.status,
      r.error ?? null,
      endNow,
      stepRow.id
    );
  }

  const jobStatus =
    pool.status === "cancelled"
      ? "cancelled"
      : pool.status === "failed"
        ? "failed"
        : "succeeded";
  db.query("UPDATE orchestrator_jobs SET status = ?, updated_at = ?, finished_at = ? WHERE id = ?").run(
    jobStatus,
    endNow,
    endNow,
    job.id
  );

  // Confirm job still exists (guard against deletion mid-flight)
  void getJob(db, job.id);

  return {
    jobId: job.id,
    sourceRef,
    status: pool.status,
    createdDocIds,
    shardResults: pool.results,
  };
}
