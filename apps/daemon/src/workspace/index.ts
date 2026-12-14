import { dataDirectory } from "../paths";
// Per-server workspace: workspaces/<slug>/{setup.json, docs/, files/}.
// Created lazily on first use — one folder per server, no overlap.
// files/ preserves server-root-relative paths (fetch_files).

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Db } from "../db";
import { ensureWorkspace as ensureWorkspaceRow, getWorkspace, setSetupDone } from "../db/queries";
import { decryptBytes, decryptField, encryptBytes, encryptField } from "../security/envelope";
import { redact } from "../security/redact";
import type { PterodactylClient } from "../api/pterodactyl";

export interface Workspace {
  root: string;
  filesDir: string;
  docsDir: string;
  setupFile: string;
}

export interface ServerSetup {
  description?: string;
  context?: string;
  conventions?: string;
  /** Per-server operator custom instructions — injected into every prompt path. */
  instructions?: string;
}

const workspacesRoot = (): string =>
  process.env.COALESCE_WORKSPACES ?? join(dataDirectory(), "workspaces");

// Full sanitized UUID — truncation collided across servers sharing a 12-char
// prefix. Existing rows keep their stored path; only new roots use this.
export function slugify(uuid: string): string {
  return uuid.replace(/[^a-zA-Z0-9-]/g, "") || "server";
}

export function openWorkspace(root: string): Workspace {
  return { root, filesDir: join(root, "files"), docsDir: join(root, "docs"), setupFile: join(root, "setup.json") };
}

/** Dedicated backend conversation folder; only internally-generated IDs are accepted. */
export function ensureChatDirectory(ws: Workspace, sessionId: string): string {
  if (!/^[a-zA-Z0-9-]+$/.test(sessionId)) throw new Error("invalid conversation id");
  const chats = join(ws.root, "chats");
  const dir = join(chats, sessionId);
  mkdirSync(chats, { recursive: true });
  // Validate the parent before creating a child through an existing junction.
  const root = realpathSync(ws.root);
  const chatsReal = realpathSync(chats);
  if (!chatsReal.startsWith(root + sep)) throw new Error("conversation folder escapes server workspace");
  mkdirSync(dir, { recursive: true });
  if (!realpathSync(dir).startsWith(chatsReal + sep)) throw new Error("conversation folder escapes server workspace");
  return dir;
}

function assertWorkspaceInsideRoot(rootPath: string): string {
  const wsBase = workspacesRoot();
  mkdirSync(wsBase, { recursive: true });
  const base = realpathSync(wsBase);
  if (lstatSync(rootPath).isSymbolicLink()) throw new Error("refusing to remove symlinked workspace folder");
  const target = realpathSync(rootPath);
  if (!target.startsWith(base + sep)) throw new Error("workspace folder escapes workspaces root");
  return target;
}

/** Safely remove one conversation folder under ws.root/chats/<sessionId>. */
export function removeChatDirectory(ws: Workspace, sessionId: string): boolean {
  if (!/^[a-zA-Z0-9-]+$/.test(sessionId)) throw new Error("invalid conversation id");
  if (!existsSync(ws.root)) return false;
  const root = assertWorkspaceInsideRoot(ws.root);
  const chats = join(root, "chats");
  const dir = join(chats, sessionId);
  if (!existsSync(chats) || !existsSync(dir)) return false;
  if (lstatSync(chats).isSymbolicLink()) throw new Error("refusing to follow symlinked chats folder");
  const chatsReal = realpathSync(chats);
  if (!chatsReal.startsWith(root + sep)) throw new Error("conversation folder escapes server workspace");
  if (lstatSync(dir).isSymbolicLink()) throw new Error("refusing to remove symlinked conversation folder");
  if (!realpathSync(dir).startsWith(chatsReal + sep)) throw new Error("conversation folder escapes server workspace");
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Safely remove an entire server workspace folder inside COALESCE_WORKSPACES. */
export function removeWorkspaceDirectory(rootPath: string): boolean {
  if (!rootPath || !existsSync(rootPath)) return false;
  const target = assertWorkspaceInsideRoot(rootPath);
  rmSync(target, { recursive: true, force: true });
  return true;
}

/** Lazy-create the workspace folder + registry row. Idempotent. */
export function ensureWorkspace(db: Db, serverUuid: string): Workspace {
  let row = getWorkspace(db, serverUuid);
  if (!row) {
    const root = join(workspacesRoot(), slugify(serverUuid));
    row = ensureWorkspaceRow(db, serverUuid, root);
  }
  const ws = openWorkspace(row.path);
  mkdirSync(ws.filesDir, { recursive: true });
  mkdirSync(ws.docsDir, { recursive: true });
  if (!existsSync(ws.setupFile)) writeFileSync(ws.setupFile, encryptField("{}\n", "workspace.setup"), "utf8");
  return ws;
}

export function readSetup(ws: Workspace): ServerSetup {
  try {
    const raw = readFileSync(ws.setupFile, "utf8");
    return JSON.parse(decryptField(raw, "workspace.setup")) as ServerSetup;
  } catch {
    return {};
  }
}

export function writeSetup(ws: Workspace, setup: ServerSetup): void {
  writeFileSync(ws.setupFile, encryptField(JSON.stringify(setup, null, 2) + "\n", "workspace.setup"), "utf8");
}

export function listDocs(ws: Workspace): string[] {
  if (!existsSync(ws.docsDir)) return [];
  return readdirSync(ws.docsDir).filter((f) => f.endsWith(".md")).sort();
}

export function readDoc(ws: Workspace, name: string): string | null {
  const file = join(ws.docsDir, basenameSafe(name));
  return existsSync(file) ? decryptField(readFileSync(file, "utf8"), "workspace.doc") : null;
}

export function writeDoc(ws: Workspace, name: string, content: string): string {
  const safe = basenameSafe(name);
  const file = join(ws.docsDir, safe);
  mkdirSync(ws.docsDir, { recursive: true });
  writeFileSync(file, encryptField(redact(content), "workspace.doc"), "utf8");
  return safe;
}

/** Plans live beside docs, not in them: docs are injected into every prompt, plans are not. */
export function writePlan(ws: Workspace, id: string, content: string): string {
  const dir = join(ws.root, "plans");
  mkdirSync(dir, { recursive: true });
  const safe = basenameSafe("plan-" + id);
  writeFileSync(join(dir, safe), encryptField(redact(content), "workspace.plan"), "utf8");
  return safe;
}

function basenameSafe(name: string): string {
  return (name.replace(/\.md$/, "").replace(/[^a-zA-Z0-9-_]/g, "-").replace(/^-+|-+$/g, "") || "note") + ".md";
}

// --- Remote inspection + selective fetch ---

interface TreeEntry {
  name: string;
  is_file: boolean;
  size?: number;
  children?: TreeEntry[];
}

const TREE_BUDGET = 500; // max entries per walk — panel hammering guard

/** Recursive remote listing (inspect BEFORE fetching). Depth-capped, budget-capped. */
export async function filesTree(
  client: PterodactylClient,
  uuid: string,
  directory = "/",
  maxDepth = 3
): Promise<TreeEntry[]> {
  let budget = TREE_BUDGET;
  async function walk(dir: string, depth: number): Promise<TreeEntry[]> {
    if (depth < 0 || budget <= 0) return [];
    const res = (await client.listFiles(uuid, dir)) as {
      data?: { attributes?: { name?: string; is_file?: boolean; size?: number } }[];
    };
    const entries: TreeEntry[] = [];
    for (const e of res.data ?? []) {
      if (budget-- <= 0) break;
      const at = e.attributes ?? {};
      const name = String(at.name ?? "");
      if (!name || name === "." || name === "..") continue;
      if (at.is_file === false) {
        entries.push({
          name,
          is_file: false,
          children: await walk(dir === "/" ? `/${name}` : `${dir}/${name}`, depth - 1),
        });
      } else {
        entries.push({ name, is_file: true, size: at.size });
      }
    }
    return entries;
  }
  return walk(directory, maxDepth);
}

/** Lines above this are never streamed into the model context; they are cached in files/ and read in slices. */
export const LARGE_FILE_LINES = 1000;

export const isBinaryFile = (path: string): boolean => /\.(jar|war|zip|gz|tgz|tar|7z|rar|exe|dll|so|bin|class|wasm)$/i.test(path);

const isInside = (root: string, p: string): boolean => p === root || p.startsWith(root + sep);

/**
 * Strictly confine SFTP / workspace file-cache operations to `ws.filesDir` (`workspaces/<uuid>/files/`).
 * Rejects null bytes, absolute/drive paths, `..` traversal, and symlinked ancestors or targets so
 * `sftp_download` / `sftp_upload` can never read or overwrite `setup.json`, `docs/`, `plans/`, or `knowledge/`.
 */
export function resolveInsideWorkspaceFiles(ws: Workspace, relPath: string): string {
  if (typeof relPath !== "string" || !relPath.trim() || relPath.includes("\0")) {
    throw new Error(`path escapes server workspace files/: '${relPath}'`);
  }
  const normalized = relPath.trim().replaceAll("\\", "/");
  if (normalized.startsWith("/") || isAbsolute(relPath) || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`path escapes server workspace files/: '${relPath}'`);
  }
  const parts = normalized.split("/").filter((p) => p.length > 0 && p !== ".");
  if (!parts.length || parts.includes("..")) {
    throw new Error(`path escapes server workspace files/: '${relPath}'`);
  }
  mkdirSync(ws.filesDir, { recursive: true });
  if (lstatSync(ws.filesDir).isSymbolicLink()) {
    throw new Error("refusing symlinked workspace files directory");
  }
  const rootReal = realpathSync(ws.filesDir);
  const target = resolve(rootReal, parts.join("/"));
  if (target === rootReal || !target.startsWith(rootReal + sep)) {
    throw new Error(`path escapes server workspace files/: '${relPath}'`);
  }
  // Check deepest existing ancestor + existing intermediate path components against symlinks
  let cur = rootReal;
  for (const part of parts) {
    cur = join(cur, part);
    if (!existsSync(cur)) break;
    if (lstatSync(cur).isSymbolicLink() || !isInside(rootReal, realpathSync(cur))) {
      throw new Error(`path escapes server workspace files/ via symlink: '${relPath}'`);
    }
  }
  return target;
}

/**
 * Prune expired files under `<workspaces>/<server>/files/` older than `maxAgeMs`
 * without following symlinks or touching `setup.json`, `docs/`, `plans/`, or `knowledge/`.
 */
export function sweepStaleWorkspaceFiles(baseRoot = workspacesRoot(), maxAgeMs = 24 * 60 * 60 * 1000): number {
  if (!existsSync(baseRoot)) return 0;
  let rootReal: string;
  try {
    if (lstatSync(baseRoot).isSymbolicLink()) return 0;
    rootReal = realpathSync(baseRoot);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  let removed = 0;

  const sweepDir = (dir: string, filesRoot: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      try {
        const real = realpathSync(full);
        if (!isInside(filesRoot, real)) continue;
        if (entry.isDirectory()) {
          sweepDir(real, filesRoot);
        } else if (entry.isFile()) {
          const st = statSync(real);
          if (st.mtimeMs < cutoff) {
            rmSync(real, { force: true });
            removed++;
          }
        }
      } catch {
        // Ignore transient cleanup failures.
      }
    }
  };

  let workspaces;
  try {
    workspaces = readdirSync(rootReal, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const wsEntry of workspaces) {
    if (!wsEntry.isDirectory() || wsEntry.isSymbolicLink()) continue;
    const filesDir = join(rootReal, wsEntry.name, "files");
    if (!existsSync(filesDir)) continue;
    try {
      if (lstatSync(filesDir).isSymbolicLink()) continue;
      const filesReal = realpathSync(filesDir);
      if (!isInside(rootReal, filesReal)) continue;
      sweepDir(filesReal, filesReal);
    } catch {
      // ignore
    }
  }
  return removed;
}

/** Write content into files/ at its server-root-relative path. Traversal- and link-guarded; returns rel path or null. */
export function cacheFile(ws: Workspace, p: string, content: string | Uint8Array): string | null {
  const rel = p.replace(/^[\\/]+/, "").replace(/\\/g, "/");
  if (!rel || rel.split("/").includes("..")) return null; // traversal guard
  const dest = join(ws.filesDir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  // Containment: a symlink/junction inside files/ must not let a cached write land outside the cache root.
  const rootReal = realpathSync(ws.filesDir);
  if (!isInside(rootReal, realpathSync(dirname(dest)))) return null; // dir escape
  if (existsSync(dest) && !isInside(rootReal, realpathSync(dest))) return null; // file escape
  const payload =
    !isBinaryFile(rel) && typeof content === "string"
      ? encryptBytes(Buffer.from(content, "utf8"), "workspace.file")
      : content;
  writeFileSync(dest, payload);
  return rel;
}

/** Fetch remote files into files/, preserving server-root-relative paths. */
export async function fetchFiles(
  client: PterodactylClient,
  uuid: string,
  ws: Workspace,
  paths: string[]
): Promise<string[]> {
  const written: string[] = [];
  for (const p of paths) {
    const rel = p.replace(/^[\\/]+/, "");
    if (!rel || rel.replace(/\\/g, "/").split("/").includes("..")) continue;
    const saved = cacheFile(ws, p, isBinaryFile(p) ? await client.readBinaryFile(uuid, p) : await client.readFile(uuid, p));
    if (saved) written.push(saved);
  }
  return written;
}

/** Cache large remote files when possible; storage failures still permit bounded inspection. */
export async function readServerFile(
  client: PterodactylClient,
  uuid: string,
  workspace: () => Workspace,
  path: string,
  opts: { start?: unknown; count?: unknown; search?: unknown } = {}
): Promise<string> {
  if (isBinaryFile(path)) {
    const bytes = await client.readBinaryFile(uuid, path);
    const hash = createHash("sha256").update(bytes).digest("hex");
    let saved: string | null = null;
    try { saved = cacheFile(workspace(), path, bytes); } catch {}
    return [saved ? "Cached binary in workspace files/" + saved : "Local binary cache unavailable; continue with permitted metadata", "Bytes: " + bytes.length, "SHA256: " + hash, "Never decode as text or execute this distribution."].join("\n");
  }
  const content = await client.readFile(uuid, path);
  const lines = content.split(/\r?\n/);
  const large = lines.length > LARGE_FILE_LINES || content.length > 100_000;
  let notice = "";
  if (large) {
    try {
      const saved = cacheFile(workspace(), path, content);
      notice = saved ? `Cached in workspace files/${saved}.` : "Local cache unavailable.";
    } catch {
      notice = "Local cache unavailable.";
    }
  }
  if (!large && opts.start === undefined && opts.count === undefined && opts.search === undefined) return content;
  const start = typeof opts.start === "number" && Number.isFinite(opts.start) ? Math.max(1, Math.trunc(opts.start)) : 1;
  const count = typeof opts.count === "number" && Number.isFinite(opts.count) ? Math.min(400, Math.max(1, Math.trunc(opts.count))) : 200;
  const search = typeof opts.search === "string" ? opts.search.toLowerCase() : "";
  const excerpt: string[] = [];
  for (let i = start - 1; i < lines.length && excerpt.length < count; i++) {
    if (!search || lines[i]!.toLowerCase().includes(search)) excerpt.push(`${i + 1}: ${lines[i]}`);
  }
  return `${notice} Bounded excerpt of ${lines.length} lines. Continue with start/count/search; do not write back a partial excerpt.\n${excerpt.join("\n").slice(0, 20_000)}`;
}

/** Read a slice of a cached file (1-based start line) or grep it. Local only, contained to files/. */
export function readLocal(
  ws: Workspace,
  p: string,
  opts: { start?: number; count?: number; search?: string }
): string {
  const rel = p.replace(/^[\\/]+/, "").replace(/\\/g, "/");
  if (!rel || rel.split("/").includes("..")) return "invalid path";
  const dest = join(ws.filesDir, rel);
  if (!existsSync(dest)) return "not cached locally; fetch_files it first";
  if (!isInside(realpathSync(ws.filesDir), realpathSync(dest))) return "invalid path";
  if (isBinaryFile(p)) return "Binary distribution: inspect metadata or use a binary-aware analyzer; never read as text or execute.";
  const lines = decryptBytes(readFileSync(dest), "workspace.file").toString("utf8").split(/\r?\n/);
  const count = Math.min(Math.max(Math.trunc(opts.count ?? 200), 1), 400);
  if (opts.search) {
    const needle = opts.search.toLowerCase();
    const hits: string[] = [];
    for (let i = 0; i < lines.length && hits.length < count; i++) {
      if (lines[i]!.toLowerCase().includes(needle)) hits.push(`${i + 1}: ${lines[i]}`);
    }
    return hits.length ? hits.join("\n") : "no matches";
  }
  const start = Math.max(Math.trunc(opts.start ?? 1), 1);
  const slice = lines.slice(start - 1, start - 1 + count).map((l, i) => `${start + i}: ${l}`);
  return `[${rel} lines ${start}-${start + slice.length - 1} of ${lines.length}]\n` + slice.join("\n");
}

export { setSetupDone };
