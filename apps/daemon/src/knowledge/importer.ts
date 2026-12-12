// Non-destructive importer for .stellabot-style knowledge directories (Markdown/JSON/CSV).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import type {
  KnowledgeClassification,
  KnowledgeFormat,
  KnowledgeScope,
  KnowledgeStatus,
} from "@coalesce/shared";
import type { Db } from "../db";
import { upsertKnowledgeDocument } from "./bank";
import { ensureKnowledgeLayout, readKnowledgeSalt } from "./layout";

const SKIP_DIRS_DEFAULT = new Set(["__pycache__", ".git", "node_modules", ".sftp"]);
const SKIP_FILES_LOWER = new Set([".salt", "credentials.json", ".env", "secrets.json"]);

export interface ImportKnowledgeOptions {
  serverUuid: string;
  serverId?: string;
  sourceDir: string;
  workspacePath?: string;
  dryRun?: boolean;
  defaultStatus?: KnowledgeStatus;
  defaultClassification?: KnowledgeClassification;
  maxFileBytes?: number;
  sourceRef?: string;
  includeWorkDirs?: boolean;
}

export interface ImportedItem {
  sourceRelPath: string;
  docPath: string;
  format: KnowledgeFormat;
  scope: KnowledgeScope;
  title: string;
  bytes: number;
  docId?: string;
}

export interface SkippedItem {
  sourceRelPath: string;
  reason: string;
}

export interface ImportKnowledgeReport {
  sourceDir: string;
  dryRun: boolean;
  imported: ImportedItem[];
  skipped: SkippedItem[];
  errors: { sourceRelPath: string; error: string }[];
}

function formatForExt(ext: string): KnowledgeFormat | null {
  switch (ext.toLowerCase()) {
    case ".md":
    case ".markdown":
      return "markdown";
    case ".json":
      return "json";
    case ".csv":
      return "csv";
    default:
      return null;
  }
}

function inferScope(relPath: string): KnowledgeScope {
  const lower = relPath.toLowerCase();
  if (lower.includes("ops-log") || lower.includes("ops_log")) return "ops_log";
  if (lower.includes("raid") || lower.includes("boss")) return "raids";
  if (lower.includes("item")) return "items";
  if (lower.includes("econom") || lower.includes("shop") || lower.includes("auction")) return "economy";
  if (lower.includes("plugin")) return "plugins";
  if (lower.includes("config")) return "configs";
  if (lower.includes("event")) return "events";
  if (lower.includes("player")) return "players";
  if (lower.includes("roadmap") || lower.includes("plan") || lower.includes("triage")) return "roadmap";
  return "imported";
}

function inferTitle(relPath: string, format: KnowledgeFormat, content: string): string {
  if (format === "markdown") {
    const match = /^#\s+(.+)$/m.exec(content);
    if (match?.[1]?.trim()) return match[1].trim().slice(0, 120);
  }
  const base = basename(relPath, extname(relPath));
  return base.replaceAll(/[-_]+/g, " ").trim() || relPath;
}

function walkSorted(
  root: string,
  current: string,
  includeWorkDirs: boolean,
  files: string[],
  skipped: SkippedItem[]
): void {
  const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(current, entry.name);
    const rel = relative(root, full).replaceAll("\\", "/");
    if (entry.isSymbolicLink()) {
      skipped.push({ sourceRelPath: rel, reason: "symlink skipped" });
      continue;
    }
    if (entry.isDirectory()) {
      const lower = entry.name.toLowerCase();
      if (SKIP_DIRS_DEFAULT.has(lower) || (!includeWorkDirs && lower === "work")) {
        skipped.push({ sourceRelPath: rel, reason: "excluded directory" });
        continue;
      }
      walkSorted(root, full, includeWorkDirs, files, skipped);
      continue;
    }
    if (entry.isFile()) {
      files.push(full);
    }
  }
}

/**
 * Non-destructively import Markdown, JSON, and CSV files from an existing
 * `.stellabot`-style knowledge directory into Coalesce's knowledge bank.
 * Never modifies or deletes source files.
 */
export function importKnowledgeDirectory(db: Db, opts: ImportKnowledgeOptions): ImportKnowledgeReport {
  if (!existsSync(opts.sourceDir)) {
    throw new Error(`source directory does not exist: '${opts.sourceDir}'`);
  }
  const maxFileBytes = opts.maxFileBytes ?? 1_048_576;
  const dryRun = opts.dryRun === true;
  const includeWorkDirs = opts.includeWorkDirs === true;
  const salt = opts.workspacePath && !dryRun ? readKnowledgeSalt(ensureKnowledgeLayout(opts.workspacePath)) : undefined;

  const files: string[] = [];
  const skipped: SkippedItem[] = [];
  const imported: ImportedItem[] = [];
  const errors: { sourceRelPath: string; error: string }[] = [];

  walkSorted(opts.sourceDir, opts.sourceDir, includeWorkDirs, files, skipped);

  for (const fullPath of files) {
    const rel = relative(opts.sourceDir, fullPath).replaceAll("\\", "/");
    const fileLower = basename(rel).toLowerCase();
    if (SKIP_FILES_LOWER.has(fileLower)) {
      skipped.push({ sourceRelPath: rel, reason: "sensitive/excluded filename" });
      continue;
    }
    const format = formatForExt(extname(rel));
    if (!format) {
      skipped.push({ sourceRelPath: rel, reason: "unsupported extension" });
      continue;
    }
    let size = 0;
    try {
      size = statSync(fullPath).size;
    } catch (e) {
      errors.push({ sourceRelPath: rel, error: String((e as Error).message || e) });
      continue;
    }
    if (size > maxFileBytes) {
      skipped.push({ sourceRelPath: rel, reason: `exceeds maxFileBytes (${size} > ${maxFileBytes})` });
      continue;
    }
    try {
      const content = readFileSync(fullPath, "utf8");
      const scope = inferScope(rel);
      const title = inferTitle(rel, format, content);
      const prefix = format === "markdown" ? "docs" : "datasets";
      const docPath = `${prefix}/${rel}`;
      if (dryRun) {
        imported.push({ sourceRelPath: rel, docPath, format, scope, title, bytes: size });
        continue;
      }
      const doc = upsertKnowledgeDocument(db, {
        serverUuid: opts.serverUuid,
        serverId: opts.serverId ?? opts.serverUuid,
        path: docPath,
        title,
        format,
        scope,
        classification: opts.defaultClassification ?? "operator_internal",
        status: opts.defaultStatus ?? "candidate",
        content,
        sourceRef: opts.sourceRef ?? "import",
        sourcePath: rel,
        createdBy: "importer",
        salt,
      });
      imported.push({ sourceRelPath: rel, docPath, format, scope, title, bytes: size, docId: doc.id });
    } catch (e) {
      errors.push({ sourceRelPath: rel, error: String((e as Error).message || e) });
    }
  }

  return { sourceDir: opts.sourceDir, dryRun, imported, skipped, errors };
}
