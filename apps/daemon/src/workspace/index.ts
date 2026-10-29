// Per-server workspace: workspaces/<slug>/{setup.json, docs/, files/}.
// Created lazily on first use — one folder per server, no overlap.
// files/ preserves server-root-relative paths (fetch_files).

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { Db } from "../db";
import { ensureWorkspace as ensureWorkspaceRow, getWorkspace, setSetupDone } from "../db/queries";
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
  process.env.COALESCE_WORKSPACES ?? join(process.env.APPDATA ?? ".", "coalesce", "workspaces");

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
  if (!existsSync(ws.setupFile)) writeFileSync(ws.setupFile, "{}\n");
  return ws;
}

export function readSetup(ws: Workspace): ServerSetup {
  try {
    return JSON.parse(readFileSync(ws.setupFile, "utf8")) as ServerSetup;
  } catch {
    return {};
  }
}

export function writeSetup(ws: Workspace, setup: ServerSetup): void {
  writeFileSync(ws.setupFile, JSON.stringify(setup, null, 2) + "\n");
}

export function listDocs(ws: Workspace): string[] {
  if (!existsSync(ws.docsDir)) return [];
  return readdirSync(ws.docsDir).filter((f) => f.endsWith(".md")).sort();
}

export function readDoc(ws: Workspace, name: string): string | null {
  const file = join(ws.docsDir, basenameSafe(name));
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

export function writeDoc(ws: Workspace, name: string, content: string): string {
  const safe = basenameSafe(name);
  const file = join(ws.docsDir, safe);
  mkdirSync(ws.docsDir, { recursive: true });
  writeFileSync(file, content);
  return safe;
}

/** Plans live beside docs, not in them: docs are injected into every prompt, plans are not. */
export function writePlan(ws: Workspace, id: string, content: string): string {
  const dir = join(ws.root, "plans");
  mkdirSync(dir, { recursive: true });
  const safe = basenameSafe("plan-" + id);
  writeFileSync(join(dir, safe), content);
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

/** Fetch remote files into files/, preserving server-root-relative paths. Traversal-guarded. */
export async function fetchFiles(
  client: PterodactylClient,
  uuid: string,
  ws: Workspace,
  paths: string[]
): Promise<string[]> {
  const written: string[] = [];
  // Containment: a symlink/junction inside files/ must not let a cached write
  // land outside the cache root (realpath resolves links on both platforms).
  const isInside = (root: string, p: string): boolean => p === root || p.startsWith(root + sep);
  for (const p of paths) {
    const rel = p.replace(/^[\\/]+/, "").replace(/\\/g, "/");
    if (!rel || rel.split("/").includes("..")) continue; // traversal guard
    const dest = join(ws.filesDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    const rootReal = realpathSync(ws.filesDir);
    if (!isInside(rootReal, realpathSync(dirname(dest)))) continue; // dir escape
    if (existsSync(dest) && !isInside(rootReal, realpathSync(dest))) continue; // file escape
    const content = await client.readFile(uuid, p);
    writeFileSync(dest, content);
    written.push(rel);
  }
  return written;
}

export { setSetupDone };
