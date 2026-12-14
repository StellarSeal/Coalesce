// Single source of truth for Coalesce tool naming, classification, and risk metadata.
// Derived from native `TOOLS` and embedded `MCP_TOOLS` so there is zero circular dependency.

import type { CapabilityCategory, CapabilityRisk, CapabilitySpec } from "@coalesce/shared";
import { TOOLS } from "../agent/tools";
import { MCP_TOOLS } from "../agent/mcp-catalog";

interface CanonicalMeta {
  id: string;
  category: CapabilityCategory;
}

const CANONICAL_BY_NAME: Record<string, CanonicalMeta> = {
  // Skills
  skills_list: { id: "skills.list", category: "skills" },
  load_skill: { id: "skills.load", category: "skills" },
  // Server
  list_servers: { id: "server.list", category: "server" },
  get_server: { id: "server.get", category: "server" },
  get_resources: { id: "server.resources", category: "server" },
  get_activity: { id: "server.activity", category: "server" },
  power: { id: "server.power", category: "server" },
  server_rename: { id: "server.rename", category: "server" },
  server_set_docker_image: { id: "server.set_docker_image", category: "server" },
  startup_variables_list: { id: "server.startup_variables_list", category: "server" },
  startup_variable_update: { id: "server.startup_variable_update", category: "server" },
  // Console
  read_logs: { id: "console.read_logs", category: "console" },
  send_command: { id: "console.send_command", category: "console" },
  console_connect: { id: "console.connect", category: "console" },
  console_read: { id: "console.read", category: "console" },
  console_send: { id: "console.send", category: "console" },
  console_disconnect: { id: "console.disconnect", category: "console" },
  // Files (native + MCP pairs share canonical IDs)
  read_file: { id: "files.read", category: "files" },
  file_read: { id: "files.read", category: "files" },
  write_file: { id: "files.write", category: "files" },
  file_write: { id: "files.write", category: "files" },
  files_list: { id: "files.list", category: "files" },
  files_tree: { id: "files.tree", category: "files" },
  fetch_files: { id: "files.fetch", category: "files" },
  file_download: { id: "files.download", category: "files" },
  files_rename: { id: "files.rename", category: "files" },
  files_copy: { id: "files.copy", category: "files" },
  files_compress: { id: "files.compress", category: "files" },
  files_decompress: { id: "files.decompress", category: "files" },
  files_delete: { id: "files.delete", category: "files" },
  files_create_folder: { id: "files.create_folder", category: "files" },
  files_pull: { id: "files.pull", category: "files" },
  // Knowledge & Workspace
  memory_write: { id: "knowledge.memory_write", category: "knowledge" },
  memory_read: { id: "knowledge.memory_read", category: "knowledge" },
  knowledge_search: { id: "knowledge.search", category: "knowledge" },
  knowledge_read: { id: "knowledge.read", category: "knowledge" },
  knowledge_list: { id: "knowledge.list", category: "knowledge" },
  knowledge_propose: { id: "knowledge.propose", category: "knowledge" },
  docs_write: { id: "workspace.docs_write", category: "workspace" },
  plan_write: { id: "workspace.plan_write", category: "workspace" },
  read_local: { id: "workspace.read_local", category: "workspace" },
  // SFTP
  sftp_list: { id: "sftp.list", category: "sftp" },
  sftp_read: { id: "sftp.read", category: "sftp" },
  sftp_tail: { id: "sftp.tail", category: "sftp" },
  sftp_download: { id: "sftp.download", category: "sftp" },
  sftp_upload: { id: "sftp.upload", category: "sftp" },
  // Backups
  backups_list: { id: "backups.list", category: "backups" },
  backup_create: { id: "backups.create", category: "backups" },
  backup_download_url: { id: "backups.download_url", category: "backups" },
  backup_lock: { id: "backups.lock", category: "backups" },
  backup_restore: { id: "backups.restore", category: "backups" },
  backup_delete: { id: "backups.delete", category: "backups" },
  // Schedules
  schedules_list: { id: "schedules.list", category: "schedules" },
  schedule_get: { id: "schedules.get", category: "schedules" },
  schedule_create: { id: "schedules.create", category: "schedules" },
  schedule_update: { id: "schedules.update", category: "schedules" },
  schedule_execute: { id: "schedules.execute", category: "schedules" },
  schedule_delete: { id: "schedules.delete", category: "schedules" },
  schedule_task_create: { id: "schedules.task_create", category: "schedules" },
  schedule_task_delete: { id: "schedules.task_delete", category: "schedules" },
  // Network
  allocations_list: { id: "network.allocations_list", category: "network" },
  allocation_set_primary: { id: "network.allocation_set_primary", category: "network" },
  // Databases
  databases_list: { id: "databases.list", category: "databases" },
  database_create: { id: "databases.create", category: "databases" },
  database_rotate_password: { id: "databases.rotate_password", category: "databases" },
  database_delete: { id: "databases.delete", category: "databases" },
};

const DESTRUCTIVE_REMOTE_NAMES = new Set([
  "power",
  "send_command",
  "console_send",
  "files_delete",
  "files_pull",
  "backup_restore",
  "backup_delete",
  "database_delete",
  "database_rotate_password",
  "schedule_delete",
  "schedule_task_delete",
  "server_set_docker_image",
  "allocation_set_primary",
  "sftp_upload",
]);

const LOCAL_WRITE_NAMES = new Set(["memory_write", "knowledge_propose", "docs_write", "plan_write"]);

/** Local writes that count as effectful in post-turn distillation (plans are proposals only). */
const EFFECTFUL_LOCAL_NAMES = new Set(["memory_write", "knowledge_propose", "docs_write"]);

const NON_INVESTIGATIVE_READ_NAMES = new Set([
  "skills_list",
  "load_skill",
  "console_connect",
  "console_disconnect",
]);

function inferMeta(name: string): CanonicalMeta {
  const known = CANONICAL_BY_NAME[name];
  if (known) return known;
  if (name.startsWith("backup")) return { id: `backups.${name}`, category: "backups" };
  if (name.startsWith("schedule")) return { id: `schedules.${name}`, category: "schedules" };
  if (name.startsWith("database")) return { id: `databases.${name}`, category: "databases" };
  if (name.startsWith("allocation")) return { id: `network.${name}`, category: "network" };
  if (name.startsWith("console")) return { id: `console.${name}`, category: "console" };
  if (name.startsWith("file")) return { id: `files.${name}`, category: "files" };
  if (name.startsWith("sftp")) return { id: `sftp.${name}`, category: "sftp" };
  if (name.startsWith("memory")) return { id: `knowledge.${name}`, category: "knowledge" };
  if (name.startsWith("skill")) return { id: `skills.${name}`, category: "skills" };
  return { id: `server.${name}`, category: "server" };
}

function classifyRisk(name: string, requiresApproval: boolean): CapabilityRisk {
  if (requiresApproval) {
    return DESTRUCTIVE_REMOTE_NAMES.has(name) ? "destructive_remote" : "mutate_remote";
  }
  if (LOCAL_WRITE_NAMES.has(name)) return "write_local";
  return "read";
}

/** Strip MCP server prefixes (`mcp__coalesce__` / `coalesce__` / `coalesce_` / `coalesce/` / `coalesce:` / `coalesce.`) so CLI and native names resolve identically. */
export function normalizeCapabilityName(name: string): string {
  return name.trim().replace(/^(?:mcp__)?coalesce(?:__|_|\/|:|\.)([a-z0-9_]+)$/i, "$1");
}

function buildRegistry(): {
  specs: CapabilitySpec[];
  byId: Map<string, CapabilitySpec>;
  byNative: Map<string, CapabilitySpec>;
  byMcp: Map<string, CapabilitySpec>;
} {
  const byId = new Map<string, CapabilitySpec>();
  const byNative = new Map<string, CapabilitySpec>();
  const byMcp = new Map<string, CapabilitySpec>();

  const register = (
    name: string,
    description: string,
    requiresApproval: boolean,
    surface: "native" | "mcp"
  ) => {
    const meta = inferMeta(name);
    const risk = classifyRisk(name, requiresApproval);
    const effectful = requiresApproval || EFFECTFUL_LOCAL_NAMES.has(name);
    const investigative =
      !requiresApproval &&
      !LOCAL_WRITE_NAMES.has(name) &&
      !NON_INVESTIGATIVE_READ_NAMES.has(name);

    const existing = byId.get(meta.id);
    if (existing) {
      if (surface === "native") existing.nativeName = name;
      else existing.mcpName = name;
      existing.requiresApproval = existing.requiresApproval || requiresApproval;
      if (risk === "destructive_remote") existing.risk = risk;
      else if (risk === "mutate_remote" && existing.risk !== "destructive_remote") existing.risk = risk;
      else if (risk === "write_local" && existing.risk === "read") existing.risk = risk;
      existing.effectful = existing.effectful || effectful;
      existing.investigative = existing.investigative || investigative;
      if (surface === "native") byNative.set(name, existing);
      else byMcp.set(name, existing);
      return;
    }

    const spec: CapabilitySpec = {
      id: meta.id,
      ...(surface === "native" ? { nativeName: name } : { mcpName: name }),
      category: meta.category,
      risk,
      requiresApproval,
      investigative,
      effectful,
      description: description.replace(/\s+/g, " ").trim(),
    };
    byId.set(meta.id, spec);
    if (surface === "native") byNative.set(name, spec);
    else byMcp.set(name, spec);
  };

  for (const t of TOOLS) {
    const name = String(t.schema.function.name ?? "");
    if (!name) continue;
    register(name, String(t.schema.function.description ?? ""), t.destructive === true, "native");
  }
  for (const m of MCP_TOOLS) {
    register(m.name, m.description, m.destructive, "mcp");
  }

  return { specs: [...byId.values()], byId, byNative, byMcp };
}

let cachedRegistry: ReturnType<typeof buildRegistry> | null = null;

function registry(): ReturnType<typeof buildRegistry> {
  if (!cachedRegistry) cachedRegistry = buildRegistry();
  return cachedRegistry;
}

export function listCapabilities(): CapabilitySpec[] {
  return registry().specs.map((s) => ({ ...s }));
}

export function getCapability(nameOrId: string): CapabilitySpec | null {
  const key = normalizeCapabilityName(nameOrId);
  if (!key) return null;
  const reg = registry();
  const spec =
    reg.byId.get(key) ??
    reg.byNative.get(key) ??
    reg.byMcp.get(key) ??
    null;
  return spec ? { ...spec } : null;
}

export function isApprovalRequired(nameOrId: string): boolean {
  return getCapability(nameOrId)?.requiresApproval === true;
}

/**
 * True for all approval-required remote mutations (both `mutate_remote` and
 * `destructive_remote` risk tiers). For tier-specific checks inspect `spec.risk`.
 */
export function isDestructiveCapability(nameOrId: string): boolean {
  return getCapability(nameOrId)?.requiresApproval === true;
}

export function isEffectfulCapability(nameOrId: string): boolean {
  return getCapability(nameOrId)?.effectful === true;
}

export function isInvestigativeCapability(nameOrId: string): boolean {
  return getCapability(nameOrId)?.investigative === true;
}

/**
 * Strictly verify an MCP tool name is approval-gated.
 * Rejects native-only names (e.g. `write_file`) so `/mcp/approve` never accepts aliases
 * outside the MCP surface.
 */
export function isDestructiveMcpTool(name: string): boolean {
  const spec = registry().byMcp.get(name);
  return spec?.requiresApproval === true;
}
