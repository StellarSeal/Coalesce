// Startup warm-up: cheap passive probes only (native LLM models.list, each
// server's panel). Agent CLIs are NOT probed at startup: a real model request
// per installed CLI burned CPU/tokens during launch. A CLI is probed on demand
// (ipc/server.ts) after a turn finds its last probe failed, so a fast, explicit
// 503 still beats a doomed 10-minute turn against a dead backend.
// ponytail: one "pong" probe per CLI with its DEFAULT model - per-model probes
// would cost one gateway call per model; add if a model-specific outage ever
// needs proactive detection.

import type { Db } from "../db";
import { logger } from "../log";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_CLIS, runCliAgent } from "./detect";
import { sessionArgs, resolveRef, deleteBackendSession } from "./cli-session";
import { checkProviderConnection } from "./index";
import { getSecret } from "../security/secrets";
import { listServers } from "../db/queries";

export interface WarmupState {
  ok: boolean;
  detail: string;
  at: number;
}

const states = new Map<string, WarmupState>();

export const warmupState = (key: string): WarmupState | undefined => states.get(key);

const record = (key: string, s: WarmupState): WarmupState => {
  states.set(key, s);
  const data = { target: key, detail: s.detail.slice(0, 200), at: new Date(s.at).toISOString() };
  if (s.ok) logger.info("warmup ok", data);
  else logger.error("warmup failed", data);
  return s;
};

/** Probe one agent CLI end-to-end (binary → config → credentials → gateway).
 * `model` pins the probe to a turn's model when known — a CLI's default model
 * can be broken while explicit models work (opencode here). */
export async function warmupCli(db: Db, cli: string, model?: string): Promise<WarmupState> {
  const def = AGENT_CLIS.find((a) => a.id === cli);
  if (!def) return record(`cli:${cli}`, { ok: false, detail: "unknown agent cli", at: Date.now() });
  if (!def.verified) {
    // Unverified CLIs cannot run turns at all — nothing to probe.
    return record(`cli:${cli}`, { ok: false, detail: `${def.name} has no verified launch restrictions — operational mode disabled`, at: Date.now() });
  }
  if (!def.stdinArgs) {
    return record(`cli:${cli}`, { ok: false, detail: `${def.name} has no stdin transport — operational mode disabled`, at: Date.now() });
  }
  // Throwaway cwd: the probe must never run in the daemon or a server workspace.
  // The probe creates a named backend session (CLIs have no no-session mode);
  // it is deleted afterwards, best-effort.
  const probeId = `warmup-${cli}-${Date.now()}`;
  const scratch = await mkdtemp(join(tmpdir(), "coalesce-warmup-"));
  try {
    const reply = await runCliAgent(cli, "Reply with exactly: pong", model, 60_000, undefined, sessionArgs(cli, probeId, null), scratch);
    const text = reply.trim();
    return record(`cli:${cli}`, { ok: text.length > 0, detail: text.slice(0, 80) || "empty reply", at: Date.now() });
  } catch (e) {
    return record(`cli:${cli}`, { ok: false, detail: e instanceof Error ? e.message : String(e), at: Date.now() });
  } finally {
    try {
      const ref = await resolveRef(cli, probeId, scratch);
      if (ref) await deleteBackendSession(cli, ref, scratch);
    } catch (e) {
      logger.error("warmup probe session not deleted", { cli, detail: e instanceof Error ? e.message : String(e) });
    }
    // Windows: CLI may still hold the cwd (EBUSY). Cleanup is best-effort; unhandled throw here kills the daemon.
    try {
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (e) {
      logger.error("warmup scratch not removed", { cli, detail: e instanceof Error ? e.message : String(e) });
    }
  }
}

/** Probe the native LLM provider (models.list — no token cost). */
async function warmupNative(db: Db): Promise<WarmupState> {
  const r = await checkProviderConnection(db);
  return record("native", { ok: r.ok, detail: r.detail.slice(0, 200), at: Date.now() });
}

/** Probe one server's panel credentials (per-server client GET — client keys
 * cannot enumerate /servers on this panel type, so the list route is useless
 * as a credential check; a direct server fetch validates key + access). */
async function warmupPanel(db: Db, uuid: string, panelUrl: string, credentialsRef: string): Promise<WarmupState> {
  try {
    const key = await getSecret(credentialsRef);
    const res = await fetch(`${panelUrl}/api/client/servers/${uuid}`, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    });
    if (res.ok) return record(`panel:${uuid}`, { ok: true, detail: `client key valid (${res.status})`, at: Date.now() });
    return record(`panel:${uuid}`, {
      ok: false,
      detail: `HTTP ${res.status} ${res.statusText} — client key rejected or server inaccessible`,
      at: Date.now(),
    });
  } catch (e) {
    return record(`panel:${uuid}`, { ok: false, detail: e instanceof Error ? e.message : String(e), at: Date.now() });
  }
}

/** Passive probes only; never throws - each probe records its own outcome. */
export async function warmupAll(db: Db): Promise<void> {
  const t0 = Date.now();
  const servers = listServers(db);
  const concurrency = Math.min(2, servers.length);
  let cursor = 0;
  const runPanels = Array.from({ length: concurrency }, async () => {
    while (cursor < servers.length) {
      const s = servers[cursor++];
      await warmupPanel(db, s.uuid, s.panelUrl, s.credentialsRef);
    }
  });
  await Promise.all([warmupNative(db), ...runPanels]);
  logger.info("warmup complete", { probes: states.size, ms: Date.now() - t0 });
}
