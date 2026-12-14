// Server profile CRUD. Row ↔ camelCase mapping lives here; rest of daemon sees ServerProfile.

import type { Db } from "./index";
import type { ExecutionStatus, MemoryKind, ServerEnvironment, ServerProfile, SftpConfig, SftpKnownHost } from "@coalesce/shared";
import { decryptField, encryptField } from "../security/envelope";
import { redact } from "../security/redact";

interface ServerRow {
  id: number;
  name: string;
  panel_url: string;
  node_id: number | null;
  uuid: string;
  credentials_ref: string;
  server_id?: string | null;
  panel_id?: number | null;
  panel_identifier?: string | null;
  panel_uuid?: string | null;
  environment?: string | null;
}

function toProfile(r: ServerRow): ServerProfile {
  return {
    id: r.id,
    name: r.name,
    panelUrl: decryptField(r.panel_url, "servers.panel_url"),
    nodeId: r.node_id,
    uuid: r.uuid,
    credentialsRef: r.credentials_ref,
    serverId: r.server_id || r.uuid,
    panelId: r.panel_id ?? null,
    panelIdentifier: r.panel_identifier || r.uuid,
    panelUuid: r.panel_uuid ?? null,
    environment: (r.environment as ServerEnvironment) || "production",
  };
}

export function listServers(db: Db): ServerProfile[] {
  return (db.query("SELECT * FROM servers ORDER BY id").all() as ServerRow[]).map(toProfile);
}

export function getServer(db: Db, uuid: string): ServerProfile | null {
  const row = db.query("SELECT * FROM servers WHERE uuid = ?").get(uuid) as ServerRow | null;
  return row ? toProfile(row) : null;
}

const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_ID_RE = /^[0-9a-f]{8}$/i;

function normalizePanelUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * Resolve a server by canonical `serverId`, legacy `uuid`, `panelIdentifier`,
 * or `panelUuid`, also considering unambiguous 8-hex short <-> 36-char UUID pairs.
 * Returns null if not found OR if multiple rows match (fail closed on ambiguity).
 */
export function resolveServer(db: Db, idOrUuid: string): ServerProfile | null {
  const key = idOrUuid.trim();
  if (!key) return null;
  const lower = key.toLowerCase();
  const keyIsShort = SHORT_ID_RE.test(lower);
  const keyIsFull = FULL_UUID_RE.test(lower);
  const rows = db.query("SELECT * FROM servers").all() as ServerRow[];
  const matches = rows.filter((r) => {
    const ids = [r.server_id, r.uuid, r.panel_identifier, r.panel_uuid].filter(
      (v): v is string => typeof v === "string" && v.length > 0
    );
    return ids.some((id) => {
      if (id === key) return true;
      const l = id.toLowerCase();
      if ((keyIsShort || keyIsFull) && l === lower) return true;
      if (keyIsShort && FULL_UUID_RE.test(l)) return l.startsWith(`${lower}-`);
      if (keyIsFull && SHORT_ID_RE.test(l)) return lower.startsWith(`${l}-`);
      return false;
    });
  });
  return matches.length === 1 ? toProfile(matches[0]) : null;
}

export interface UpsertServerInput {
  name: string;
  panelUrl: string;
  nodeId?: number | null;
  uuid: string;
  credentialsRef: string;
  serverId?: string;
  panelId?: number | null;
  panelIdentifier?: string;
  panelUuid?: string | null;
  environment?: ServerEnvironment;
}

export function upsertServer(db: Db, input: UpsertServerInput): ServerProfile {
  const existing = db.query("SELECT * FROM servers WHERE uuid = ?").get(input.uuid) as ServerRow | null;
  if (existing) {
    const existingPanelUrl = decryptField(existing.panel_url, "servers.panel_url");
    if (normalizePanelUrl(existingPanelUrl) !== normalizePanelUrl(input.panelUrl)) {
      throw new Error(
        `server identifier '${input.uuid}' already belongs to panel '${existingPanelUrl}'`
      );
    }
  }
  const encPanelUrl = encryptField(input.panelUrl, "servers.panel_url");
  const serverId = existing?.server_id || input.serverId || input.uuid;
  const panelId = input.panelId !== undefined ? input.panelId : (existing?.panel_id ?? null);
  const panelIdentifier = input.panelIdentifier ?? (existing?.panel_identifier || input.uuid);
  const panelUuid = input.panelUuid !== undefined ? input.panelUuid : (existing?.panel_uuid ?? null);
  const environment = input.environment ?? ((existing?.environment as ServerEnvironment) || "production");
  if (existing) {
    db.query(
      `UPDATE servers SET
         name = ?,
         panel_url = ?,
         node_id = ?,
         credentials_ref = ?,
         server_id = ?,
         panel_id = ?,
         panel_identifier = ?,
         panel_uuid = ?,
         environment = ?
       WHERE uuid = ?`
    ).run(
      input.name,
      encPanelUrl,
      input.nodeId ?? null,
      input.credentialsRef,
      serverId,
      panelId,
      panelIdentifier,
      panelUuid,
      environment,
      input.uuid
    );
  } else {
    db.query(
      `INSERT INTO servers (name, panel_url, node_id, uuid, credentials_ref, server_id, panel_id, panel_identifier, panel_uuid, environment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.name,
      encPanelUrl,
      input.nodeId ?? null,
      input.uuid,
      input.credentialsRef,
      serverId,
      panelId,
      panelIdentifier,
      panelUuid,
      environment
    );
  }
  return getServer(db, input.uuid)!;
}

/**
 * Complete local purge on explicit operator server deletion: removes every
 * server-scoped row (`chat_runs`, `chat_messages`, `chat_sessions`,
 * `server_memories`, `execution_logs`, `server_workspaces`, `tool_approvals`,
 * `operation_approvals`, `audit_events`) in one transaction before deleting the
 * server profile. Callers also purge the on-disk workspace folder.
 */
export function deleteServer(db: Db, uuid: string): boolean {
  // FK enforcement: every child row goes before the parent — sessions cascade
  // their runs + messages first.
  return db.transaction(() => {
    const ids = (
      db.query("SELECT id FROM chat_sessions WHERE server_uuid = ?").all(uuid) as { id: string }[]
    ).map((r) => r.id);
    if (ids.length) {
      const ph = ids.map(() => "?").join(",");
      db.query(`DELETE FROM chat_runs WHERE session_id IN (${ph})`).run(...ids);
      db.query(`DELETE FROM chat_messages WHERE session_id IN (${ph})`).run(...ids);
    }
    db.query("DELETE FROM chat_sessions WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM server_memories WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM execution_logs WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM server_workspaces WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM tool_approvals WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM operation_approvals WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM audit_events WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM sftp_configs WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM knowledge_relations WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM knowledge_entities WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM knowledge_claims WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM knowledge_documents_fts WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM knowledge_documents WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM orchestrator_steps WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM orchestrator_jobs WHERE server_uuid = ?").run(uuid);
    db.query("DELETE FROM scheduled_tasks WHERE server_uuid = ?").run(uuid);
    return db.query("DELETE FROM servers WHERE uuid = ?").run(uuid).changes > 0;
  })();
}

// --- Inc 6: sessions, messages, workspaces ---

import type { ChatSession, ChatMessage, ChatRole, ServerWorkspace } from "@coalesce/shared";

interface SessionRow {
  id: string;
  server_uuid: string;
  title: string;
  created_at: string;
  updated_at: string;
  compacted_at: string | null;
  context_tokens: number;
  pinned: number;
  agent_cli?: string | null;
  agent_model?: string | null;
}

function toSession(r: SessionRow): ChatSession {
  return {
    id: r.id,
    serverUuid: r.server_uuid,
    title: decryptField(r.title, "chat_sessions.title"),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    compactedAt: r.compacted_at,
    contextTokens: r.context_tokens,
    pinned: r.pinned === 1,
    agentCli: r.agent_cli ?? null,
    agentModel: r.agent_model ?? null,
  };
}

export function createSession(db: Db, serverUuid: string, title = "New chat"): ChatSession {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.query(
    "INSERT INTO chat_sessions (id, server_uuid, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
  ).run(id, serverUuid, encryptField(title, "chat_sessions.title"), now, now);
  return { id, serverUuid, title, createdAt: now, updatedAt: now, compactedAt: null, contextTokens: 0, pinned: false };
}

export function listSessions(db: Db, serverUuid: string): ChatSession[] {
  return (db
    .query("SELECT * FROM chat_sessions WHERE server_uuid = ? ORDER BY pinned DESC, updated_at DESC")
    .all(serverUuid) as SessionRow[]).map(toSession);
}

export function getSession(db: Db, id: string): ChatSession | null {
  const row = db.query("SELECT * FROM chat_sessions WHERE id = ?").get(id) as SessionRow | null;
  return row ? toSession(row) : null;
}

export function touchSession(db: Db, id: string): void {
  db.query("UPDATE chat_sessions SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
}

export function setSessionTitle(db: Db, id: string, title: string): void {
  db.query("UPDATE chat_sessions SET title = ? WHERE id = ?").run(encryptField(title, "chat_sessions.title"), id);
}

export function setSessionPinned(db: Db, id: string, pinned: boolean): void {
  db.query("UPDATE chat_sessions SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, id);
}

export function markCompacted(db: Db, id: string, contextTokens: number): void {
  db.query("UPDATE chat_sessions SET compacted_at = ?, context_tokens = ? WHERE id = ?")
    .run(new Date().toISOString(), contextTokens, id);
}

export function setContextTokens(db: Db, id: string, contextTokens: number): void {
  db.query("UPDATE chat_sessions SET context_tokens = ? WHERE id = ?").run(contextTokens, id);
}

/** Backend agent session mirrored by a Coalesce session (null = never ran on a CLI). */
export function getAgentLink(db: Db, id: string): { cli: string; ref: string | null; model: string | null } | null {
  const r = db.query("SELECT agent_cli, agent_ref, agent_model FROM chat_sessions WHERE id = ?").get(id) as
    | { agent_cli: string | null; agent_ref: string | null; agent_model: string | null }
    | null;
  return r?.agent_cli ? { cli: r.agent_cli, ref: r.agent_ref, model: r.agent_model } : null;
}

export function setAgentLink(db: Db, id: string, cli: string, ref: string | null, model?: string | null): void {
  db.query("UPDATE chat_sessions SET agent_cli = ?, agent_ref = ?, agent_model = ? WHERE id = ?").run(cli, ref, model ?? null, id);
}

/** Multi-delete. Returns deleted count. */
/** Atomic session deletion: runs + messages + sessions in one transaction.
 * Returns messages + sessions removed (documented count semantics). */
export function deleteSessions(db: Db, ids: string[]): number {
  if (!ids.length) return 0;
  const placeholders = ids.map(() => "?").join(",");
  return db.transaction(() => {
    db.query(`DELETE FROM chat_runs WHERE session_id IN (${placeholders})`).run(...ids);
    const messages = db.query(`DELETE FROM chat_messages WHERE session_id IN (${placeholders})`).run(...ids).changes;
    const sessions = db.query(`DELETE FROM chat_sessions WHERE id IN (${placeholders})`).run(...ids).changes;
    return messages + sessions;
  })();
}

// --- durable chat run records (one per session turn) ---

export function createRun(db: Db, sessionId: string, serverUuid: string, settings?: unknown): string {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.query(
    "INSERT INTO chat_runs (id, session_id, server_uuid, state, created_at, updated_at, settings) VALUES (?, ?, ?, 'running', ?, ?, ?)"
  ).run(id, sessionId, serverUuid, now, now, settings === undefined ? null : JSON.stringify(settings));
  return id;
}

/** Close a run. `interrupted` covers an operator stop or a vanished requester:
 * the transcript is intact and the next turn resumes from it. */
export function finishRun(
  db: Db,
  runId: string,
  state: "succeeded" | "failed" | "interrupted"
): void {
  db.query("UPDATE chat_runs SET state = ?, updated_at = ? WHERE id = ?").run(
    state,
    new Date().toISOString(),
    runId
  );
}

/**
 * Close transcript holes left when a provider/tool loop stopped after an
 * assistant tool-call envelope was persisted. The synthetic result is
 * deliberately non-successful: replaying the call would risk repeating a
 * side effect, so the next provider request sees an explicit unknown outcome.
 * Re-running this is safe because each tool-call id is checked per run.
 */
export function reconcileInterruptedToolCalls(db: Db, sessionId?: string): number {
  return db.transaction(() => {
    const envelopes = db.query(
      `SELECT m.id, m.session_id, m.run_id, m.content, m.agent_visible
       FROM chat_messages m
       JOIN chat_runs r ON r.id = m.run_id
       WHERE m.role = 'assistant'
         AND m.run_id IS NOT NULL
         AND r.state IN ('interrupted', 'failed')${sessionId === undefined ? '' : ' AND m.session_id = ?'}
       ORDER BY m.id`
    ).all(...(sessionId === undefined ? [] : [sessionId])) as { id: number; session_id: string; run_id: string; content: string; agent_visible: number }[];
    let inserted = 0;
    const toolIdsByRun = new Map<string, Set<string>>();
    const getSeenToolIds = (sid: string, rid: string): Set<string> => {
      const cacheKey = `${sid}\0${rid}`;
      let seen = toolIdsByRun.get(cacheKey);
      if (seen) return seen;
      seen = new Set<string>();
      const rows = db
        .query("SELECT content FROM chat_messages WHERE session_id = ? AND run_id = ? AND role = 'tool'")
        .all(sid, rid) as { content: string }[];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(decryptField(row.content, "chat_messages.content")) as { tool_call_id?: unknown };
          if (typeof parsed.tool_call_id === "string" && parsed.tool_call_id) {
            seen.add(parsed.tool_call_id);
          }
        } catch {
          // Non-JSON legacy tool message.
        }
      }
      toolIdsByRun.set(cacheKey, seen);
      return seen;
    };

    for (const envelope of envelopes) {
      let calls: unknown;
      try {
        calls = (JSON.parse(decryptField(envelope.content, "chat_messages.content")) as { tool_calls?: unknown }).tool_calls;
      } catch {
        continue;
      }
      if (!Array.isArray(calls)) continue;
      const seenToolIds = getSeenToolIds(envelope.session_id, envelope.run_id);
      for (const call of calls) {
        const id = typeof call === "object" && call !== null && "id" in call
          ? (call as { id?: unknown }).id
          : undefined;
        if (typeof id !== "string" || !id) continue;
        if (seenToolIds.has(id)) continue;
        const syntheticPayload = JSON.stringify({
          tool_call_id: id,
          content: "interrupted: tool execution status unknown; not replayed",
          ok: false,
          interrupted: true,
        });
        db.query(
          `INSERT INTO chat_messages
             (session_id, role, content, agent_visible, created_at, run_id)
           VALUES (?, 'tool', ?, ?, ?, ?)`
        ).run(
          envelope.session_id,
          encryptField(syntheticPayload, "chat_messages.content"),
          envelope.agent_visible,
          new Date().toISOString(),
          envelope.run_id
        );
        seenToolIds.add(id);
        inserted++;
      }
    }
    return inserted;
  })();
}

interface MessageRow {
  id: number;
  session_id: string;
  role: string;
  content: string;
  agent_visible: number;
  created_at: string;
}

function toMessage(r: MessageRow): ChatMessage {
  return {
    id: r.id,
    sessionId: r.session_id,
    role: r.role as ChatRole,
    content: decryptField(r.content, "chat_messages.content"),
    agentVisible: r.agent_visible === 1,
    createdAt: r.created_at,
  };
}

export function addMessage(
  db: Db,
  sessionId: string,
  role: ChatRole,
  content: string,
  agentVisible = true,
  /** Durable run linkage: which turn produced this row (null = outside a run). */
  runId?: string
): ChatMessage {
  const createdAt = new Date().toISOString();
  const res = db
    .query(
      "INSERT INTO chat_messages (session_id, role, content, agent_visible, created_at, run_id) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(sessionId, role, encryptField(content, "chat_messages.content"), agentVisible ? 1 : 0, createdAt, runId ?? null);
  return {
    id: Number(res.lastInsertRowid),
    sessionId,
    role,
    content,
    agentVisible,
    createdAt,
  };
}

export function listMessages(db: Db, sessionId: string, agentVisibleOnly = false): ChatMessage[] {
  const sql = agentVisibleOnly
    ? "SELECT * FROM chat_messages WHERE session_id = ? AND agent_visible = 1 ORDER BY id"
    : "SELECT * FROM chat_messages WHERE session_id = ? ORDER BY id";
  return (db.query(sql).all(sessionId) as MessageRow[]).map(toMessage);
}

export function listRunMessages(
  db: Db,
  sessionId: string,
  runId: string,
  agentVisibleOnly = true
): ChatMessage[] {
  const sql = agentVisibleOnly
    ? "SELECT * FROM chat_messages WHERE session_id = ? AND run_id = ? AND agent_visible = 1 ORDER BY id"
    : "SELECT * FROM chat_messages WHERE session_id = ? AND run_id = ? ORDER BY id";
  return (db.query(sql).all(sessionId, runId) as MessageRow[]).map(toMessage);
}

/** Compact support: hide messages up to (excluding) a message id from the agent. */
export function markMessagesInvisible(db: Db, sessionId: string, upToExclusive: number): void {
  db.query(
    "UPDATE chat_messages SET agent_visible = 0 WHERE session_id = ? AND id < ?"
  ).run(sessionId, upToExclusive);
}

interface WorkspaceRow {
  server_uuid: string;
  path: string;
  setup_done: number;
  created_at: string;
}

function toWorkspace(r: WorkspaceRow): ServerWorkspace {
  return {
    serverUuid: r.server_uuid,
    path: r.path,
    setupDone: r.setup_done === 1,
    createdAt: r.created_at,
  };
}

export function ensureWorkspace(db: Db, serverUuid: string, path: string): ServerWorkspace {
  db.query(
    "INSERT OR IGNORE INTO server_workspaces (server_uuid, path, created_at) VALUES (?, ?, ?)"
  ).run(serverUuid, path, new Date().toISOString());
  return getWorkspace(db, serverUuid)!;
}

export function getWorkspace(db: Db, serverUuid: string): ServerWorkspace | null {
  const row = db
    .query("SELECT * FROM server_workspaces WHERE server_uuid = ?")
    .get(serverUuid) as WorkspaceRow | null;
  return row ? toWorkspace(row) : null;
}

export function setSetupDone(db: Db, serverUuid: string): void {
  db.query("UPDATE server_workspaces SET setup_done = 1 WHERE server_uuid = ?").run(serverUuid);
}

// --- Act 2: onboarding settings & panel access points ---

import type { PteroAccessPoint } from "@coalesce/shared";

export function getSetting(db: Db, key: string): string | null {
  const row = db.query("SELECT value FROM app_settings WHERE key = ?").get(key) as
    | { value: string }
    | null;
  return row?.value ?? null;
}

export function setSetting(db: Db, key: string, value: string): void {
  db.query(
    "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}

export interface ContextSettings {
  limit: number;
  autoCompact: boolean;
  threshold: number;
}

/** Stored under app_settings "context" (JSON); env COALESCE_CONTEXT_LIMIT is the fallback limit. */
export function getContextSettings(db: Db): ContextSettings {
  const def: ContextSettings = {
    limit: Math.trunc(Number(process.env.COALESCE_CONTEXT_LIMIT ?? 128000)) || 128000,
    autoCompact: true,
    threshold: 0.8,
  };
  try {
    return { ...def, ...(JSON.parse(getSetting(db, "context") ?? "{}") as Partial<ContextSettings>) };
  } catch {
    return def;
  }
}

export function setContextSettings(db: Db, s: ContextSettings): void {
  setSetting(db, "context", JSON.stringify(s));
}

interface AccessPointRow {
  id: number;
  name: string;
  panel_url: string;
  client_key_ref: string;
  app_key_ref: string | null;
  created_at: string;
}

function toAccessPoint(r: AccessPointRow): PteroAccessPoint {
  return {
    id: r.id,
    name: r.name,
    panelUrl: decryptField(r.panel_url, "ptero_access_points.panel_url"),
    clientKeyRef: r.client_key_ref,
    appKeyRef: r.app_key_ref,
    createdAt: r.created_at,
  };
}

export function listAccessPoints(db: Db): PteroAccessPoint[] {
  return (db.query("SELECT * FROM ptero_access_points ORDER BY id").all() as AccessPointRow[]).map(
    toAccessPoint
  );
}

export function getAccessPoint(db: Db, id: number): PteroAccessPoint | null {
  const row = db.query("SELECT * FROM ptero_access_points WHERE id = ?").get(id) as AccessPointRow | null;
  return row ? toAccessPoint(row) : null;
}

/** True if any server profile, SFTP config, or access point still references this credential target. */
export function isCredentialRefInUse(db: Db, ref: string): boolean {
  const srv = db.query("SELECT 1 FROM servers WHERE credentials_ref = ? LIMIT 1").get(ref);
  if (srv) return true;
  const sftp = db.query("SELECT 1 FROM sftp_configs WHERE credentials_ref = ? LIMIT 1").get(ref);
  if (sftp) return true;
  const ap = db
    .query("SELECT 1 FROM ptero_access_points WHERE client_key_ref = ? OR app_key_ref = ? LIMIT 1")
    .get(ref, ref);
  return Boolean(ap);
}

/** True if any remaining server workspace row still references this directory path. */
export function isWorkspacePathInUse(db: Db, path: string): boolean {
  return Boolean(db.query("SELECT 1 FROM server_workspaces WHERE path = ? LIMIT 1").get(path));
}

export interface AddAccessPointInput {
  name: string;
  panelUrl: string;
  clientKeyRef: string;
  appKeyRef?: string | null;
}

export function addAccessPoint(db: Db, input: AddAccessPointInput): PteroAccessPoint {
  const res = db
    .query(
      "INSERT INTO ptero_access_points (name, panel_url, client_key_ref, app_key_ref, created_at) VALUES (?, ?, ?, ?, ?)"
    )
    .run(
      input.name,
      encryptField(input.panelUrl, "ptero_access_points.panel_url"),
      input.clientKeyRef,
      input.appKeyRef ?? null,
      new Date().toISOString()
    );
  const row = db
    .query("SELECT * FROM ptero_access_points WHERE id = ?")
    .get(Number(res.lastInsertRowid)) as AccessPointRow;
  return toAccessPoint(row);
}

export interface UpdateAccessPointInput {
  name?: string;
  panelUrl?: string;
  clientKeyRef?: string;
  appKeyRef?: string | null;
}

export function updateAccessPoint(
  db: Db,
  id: number,
  patch: UpdateAccessPointInput
): PteroAccessPoint | null {
  const existing = getAccessPoint(db, id);
  if (!existing) return null;
  const name = patch.name ?? existing.name;
  const panelUrl = patch.panelUrl ?? existing.panelUrl;
  const clientKeyRef = patch.clientKeyRef ?? existing.clientKeyRef;
  const appKeyRef = patch.appKeyRef === undefined ? existing.appKeyRef : patch.appKeyRef;
  db.query(
    "UPDATE ptero_access_points SET name = ?, panel_url = ?, client_key_ref = ?, app_key_ref = ? WHERE id = ?"
  ).run(name, encryptField(panelUrl, "ptero_access_points.panel_url"), clientKeyRef, appKeyRef, id);
  return getAccessPoint(db, id);
}

export function deleteAccessPoint(db: Db, id: number): boolean {
  return db.query("DELETE FROM ptero_access_points WHERE id = ?").run(id).changes > 0;
}

export interface PromptMemory {
  id: number;
  kind: string;
  content: string;
  createdAt: string;
}

export function addMemory(db: Db, serverUuid: string, kind: MemoryKind, content: string): void {
  const safe = redact(content);
  db.query("INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES (?, ?, ?, ?)").run(
    serverUuid,
    kind,
    encryptField(safe, "server_memories.content"),
    new Date().toISOString()
  );
}

export function addExecutionLog(
  db: Db,
  serverUuid: string,
  task: string,
  summary: string,
  status: ExecutionStatus
): void {
  const safeTask = redact(task);
  const safeSummary = redact(summary).slice(0, 4000);
  db.query("INSERT INTO execution_logs (server_uuid, task, summary, status, created_at) VALUES (?, ?, ?, ?, ?)").run(
    serverUuid,
    encryptField(safeTask, "execution_logs.task"),
    encryptField(safeSummary, "execution_logs.summary"),
    status,
    new Date().toISOString()
  );
}

/**
 * Memories for a prompt, newest first, with separate budgets. Distilled session
 * notes are frequent and verbose; sharing one LIMIT with operator-curated
 * memories (bugfix, anomaly, context) would let a busy week evict every bugfix.
 */
export function promptMemories(db: Db, uuid: string, sessionLimit = 5, otherLimit = 25): PromptMemory[] {
  const read = (cmp: "=" | "!=", n: number) =>
    (
      db
        .query(
          `SELECT id, kind, content, created_at AS createdAt FROM server_memories
           WHERE server_uuid = ? AND kind ${cmp} 'session' ORDER BY id DESC LIMIT ?`
        )
        .all(uuid, n) as PromptMemory[]
    ).map((m) => ({
      ...m,
      content: decryptField(m.content, "server_memories.content"),
    }));
  return [...read("=", sessionLimit), ...read("!=", otherLimit)].sort((a, b) => b.id - a.id);
}

// --- Phase 3.1: SFTP configs & TOFU known hosts ---

interface SftpConfigRow {
  server_uuid: string;
  host: string;
  port: number;
  username: string;
  credentials_ref: string;
  read_only: number;
  updated_at: string;
}

const toSftpConfig = (r: SftpConfigRow): SftpConfig => ({
  serverUuid: r.server_uuid,
  host: decryptField(r.host, "sftp_configs.host"),
  port: r.port,
  username: decryptField(r.username, "sftp_configs.username"),
  credentialsRef: r.credentials_ref,
  readOnly: r.read_only !== 0,
  updatedAt: r.updated_at,
});

export function getSftpConfig(db: Db, serverUuid: string): SftpConfig | null {
  const row = db.query("SELECT * FROM sftp_configs WHERE server_uuid = ?").get(serverUuid) as SftpConfigRow | null;
  return row ? toSftpConfig(row) : null;
}

export interface UpsertSftpConfigInput {
  serverUuid: string;
  host: string;
  port: number;
  username: string;
  credentialsRef: string;
  /** Defaults to true (read-only) for safety. */
  readOnly?: boolean;
}

export function upsertSftpConfig(db: Db, input: UpsertSftpConfigInput): SftpConfig {
  const now = new Date().toISOString();
  const readOnly = input.readOnly === false ? 0 : 1;
  db.query(
    `INSERT INTO sftp_configs (server_uuid, host, port, username, credentials_ref, read_only, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(server_uuid) DO UPDATE SET
       host = excluded.host,
       port = excluded.port,
       username = excluded.username,
       credentials_ref = excluded.credentials_ref,
       read_only = excluded.read_only,
       updated_at = excluded.updated_at`
  ).run(
    input.serverUuid,
    encryptField(input.host.trim(), "sftp_configs.host"),
    Math.trunc(input.port),
    encryptField(input.username.trim(), "sftp_configs.username"),
    input.credentialsRef,
    readOnly,
    now
  );
  return getSftpConfig(db, input.serverUuid)!;
}

export function deleteSftpConfig(db: Db, serverUuid: string): boolean {
  return db.query("DELETE FROM sftp_configs WHERE server_uuid = ?").run(serverUuid).changes > 0;
}

interface SftpKnownHostRow {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  pinned_at: string;
}

const toKnownHost = (r: SftpKnownHostRow): SftpKnownHost => ({
  host: r.host,
  port: r.port,
  algorithm: r.algorithm,
  fingerprint: r.fingerprint,
  pinnedAt: r.pinned_at,
});

export function getKnownHost(db: Db, host: string, port: number): SftpKnownHost | null {
  const row = db
    .query("SELECT * FROM sftp_known_hosts WHERE host = ? AND port = ?")
    .get(host.toLowerCase(), Math.trunc(port)) as SftpKnownHostRow | null;
  return row ? toKnownHost(row) : null;
}

export function pinKnownHost(
  db: Db,
  host: string,
  port: number,
  algorithm: string,
  fingerprint: string
): SftpKnownHost {
  const h = host.toLowerCase();
  const p = Math.trunc(port);
  const now = new Date().toISOString();
  db.query(
    `INSERT INTO sftp_known_hosts (host, port, algorithm, fingerprint, pinned_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(host, port) DO UPDATE SET
       algorithm = excluded.algorithm,
       fingerprint = excluded.fingerprint,
       pinned_at = excluded.pinned_at`
  ).run(h, p, algorithm, fingerprint, now);
  return getKnownHost(db, h, p)!;
}

export function deleteKnownHost(db: Db, host: string, port: number): boolean {
  return (
    db
      .query("DELETE FROM sftp_known_hosts WHERE host = ? AND port = ?")
      .run(host.toLowerCase(), Math.trunc(port)).changes > 0
  );
}

export function listKnownHosts(db: Db): SftpKnownHost[] {
  return (
    db.query("SELECT * FROM sftp_known_hosts ORDER BY host, port").all() as SftpKnownHostRow[]
  ).map(toKnownHost);
}
