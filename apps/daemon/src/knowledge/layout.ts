// Workspace layout helpers for per-server Coalesce knowledge banks.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export interface KnowledgeLayout {
  root: string;
  docsDir: string;
  datasetsDir: string;
  candidatesDir: string;
  indexPath: string;
  opsLogPath: string;
  saltPath: string;
}

const DEFAULT_INDEX = `# Server Knowledge Bank

Curated operational knowledge for this server. Use claim tags to preserve provenance:

- \`[observed]\` — directly observed from server files, console, or API output.
- \`[owner]\` — confirmed by the server owner/operator.
- \`[inferred]\` — derived or hypothesized from indirect evidence.

## Layout

- \`docs/\` — curated Markdown documentation.
- \`datasets/\` — structured CSV and JSON reference tables.
- \`candidates/\` — unreviewed drafts awaiting operator promotion.
- \`ops-log.md\` — append-only log of consequential write operations.
`;

const DEFAULT_OPS_LOG = `# Operations Log

Append-only record of consequential server write actions and knowledge promotions.
`;

/**
 * Ensure the per-server `knowledge/` directory layout exists inside `workspacePath`.
 * Idempotent: never overwrites existing index, ops-log, or `.salt` files.
 */
export function ensureKnowledgeLayout(workspacePath: string): KnowledgeLayout {
  const root = resolve(workspacePath, "knowledge");
  const docsDir = join(root, "docs");
  const datasetsDir = join(root, "datasets");
  const candidatesDir = join(root, "candidates");
  const indexPath = join(root, "index.md");
  const opsLogPath = join(root, "ops-log.md");
  const saltPath = join(root, ".salt");

  mkdirSync(docsDir, { recursive: true });
  mkdirSync(datasetsDir, { recursive: true });
  mkdirSync(candidatesDir, { recursive: true });

  if (!existsSync(indexPath)) {
    writeFileSync(indexPath, DEFAULT_INDEX, "utf8");
  }
  if (!existsSync(opsLogPath)) {
    writeFileSync(opsLogPath, DEFAULT_OPS_LOG, "utf8");
  }
  if (!existsSync(saltPath)) {
    writeFileSync(saltPath, randomBytes(32).toString("hex") + "\n", { encoding: "utf8", mode: 0o600 });
  }

  return { root, docsDir, datasetsDir, candidatesDir, indexPath, opsLogPath, saltPath };
}

/**
 * Read the local pseudonymization salt for a knowledge layout, creating it if missing.
 */
export function readKnowledgeSalt(layout: KnowledgeLayout): string {
  if (!existsSync(layout.saltPath)) {
    writeFileSync(layout.saltPath, randomBytes(32).toString("hex") + "\n", { encoding: "utf8", mode: 0o600 });
  }
  return readFileSync(layout.saltPath, "utf8").trim();
}

/**
 * Resolve a relative path strictly inside `layout.root`.
 * Rejects null bytes, absolute paths, drive-letter paths, and `..` escapes.
 */
export function safeKnowledgePath(layout: KnowledgeLayout, relPath: string): string {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new Error("knowledge path must be a non-empty relative path");
  }
  if (relPath.includes("\0")) {
    throw new Error("knowledge path contains null byte");
  }
  const normalizedInput = relPath.replaceAll("\\", "/").trim();
  if (
    normalizedInput.startsWith("/") ||
    isAbsolute(relPath) ||
    /^[a-zA-Z]:/.test(normalizedInput)
  ) {
    throw new Error(`knowledge path must be relative: '${relPath}'`);
  }
  const rootResolved = resolve(layout.root);
  const target = resolve(rootResolved, normalizedInput);
  const rel = relative(rootResolved, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`knowledge path escapes knowledge root: '${relPath}'`);
  }
  return target;
}
