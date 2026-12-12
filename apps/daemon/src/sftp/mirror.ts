// Deterministic, scoped SFTP directory snapshot mirroring with UUID sampling,
// include/exclude regexes, byte/file budgets, dry-run manifest, and path-escape checks.

import { existsSync, mkdirSync, realpathSync, statSync, utimesSync } from "node:fs";
import { join, posix, resolve, sep } from "node:path";
import type { SftpSession } from "./types";
import { downloadRemoteFile, normalizeRemotePath } from "./transfer";

export interface MirrorOptions {
  include?: RegExp[];
  exclude?: RegExp[];
  sampleDirs?: RegExp[];
  /** Sample directories where >=10 files and >=50% start with a UUID (per-player data). */
  sampleUuidDirs?: boolean;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  dryRun?: boolean;
}

export interface MirrorManifestEntry {
  remotePath: string;
  localPath: string;
  size: number;
  action: "download" | "unchanged" | "skipped" | "sampled_skip" | "failed";
  reason?: string;
}

export interface MirrorResult {
  remoteRoot: string;
  localRoot: string;
  dryRun: boolean;
  entries: MirrorManifestEntry[];
  stats: {
    downloaded: number;
    unchanged: number;
    skipped: number;
    sampledDirs: number;
    failed: number;
    totalBytes: number;
  };
}

const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 250 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5000;

function isUnsafeEntryName(name: string): boolean {
  return !name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0");
}

function isInsideRoot(rootResolved: string, candidateResolved: string): boolean {
  return candidateResolved.startsWith(rootResolved + sep);
}

export async function mirrorRemoteDirectory(
  session: SftpSession,
  remoteRootInput: string,
  localRootInput: string,
  opts: MirrorOptions = {}
): Promise<MirrorResult> {
  const remoteRoot = normalizeRemotePath(remoteRootInput);
  const localRoot = resolve(localRootInput);
  const dryRun = opts.dryRun === true;
  const sampleUuidDirs = opts.sampleUuidDirs !== false;
  const include = opts.include ?? [];
  const exclude = opts.exclude ?? [];
  const sampleDirs = opts.sampleDirs ?? [];
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;

  if (!dryRun) mkdirSync(localRoot, { recursive: true });
  const localRootCheck = !dryRun && existsSync(localRoot) ? realpathSync(localRoot) : localRoot;

  const entries: MirrorManifestEntry[] = [];
  const stats = {
    downloaded: 0,
    unchanged: 0,
    skipped: 0,
    sampledDirs: 0,
    failed: 0,
    totalBytes: 0,
  };
  let fileBudgetUsed = 0;

  const walk = async (dir: string): Promise<void> => {
    let list;
    try {
      list = await session.readdir(dir);
    } catch (e) {
      stats.failed++;
      entries.push({
        remotePath: dir,
        localPath: localRoot,
        size: 0,
        action: "failed",
        reason: e instanceof Error ? e.message : String(e),
      });
      return;
    }

    const sorted = list.slice().sort((a, b) => a.name.localeCompare(b.name));
    const filesOnly = sorted.filter((e) => !e.isDirectory);
    const uuidCount = filesOnly.filter((e) => UUID_PREFIX_RE.test(e.name)).length;
    const isSampleDir =
      sampleDirs.some((re) => re.test(dir)) ||
      (sampleUuidDirs && filesOnly.length >= 10 && uuidCount * 2 >= filesOnly.length);

    if (isSampleDir) stats.sampledDirs++;

    // Pick 1 deterministic largest non-empty file when sampling.
    let sampleChosen: string | null = null;
    if (isSampleDir) {
      const candidates = filesOnly
        .filter((e) => !isUnsafeEntryName(e.name) && e.size > 0 && e.size <= maxFileBytes)
        .filter((e) => {
          const rp = `${dir === "/" ? "" : dir}/${e.name}`;
          return !exclude.some((re) => re.test(rp)) && (!include.length || include.some((re) => re.test(rp)));
        })
        .sort((a, b) => (b.size !== a.size ? b.size - a.size : a.name.localeCompare(b.name)));
      sampleChosen = candidates[0]?.name ?? null;
    }

    for (const item of sorted) {
      if (isUnsafeEntryName(item.name)) {
        stats.skipped++;
        entries.push({
          remotePath: `${dir === "/" ? "" : dir}/${item.name}`,
          localPath: "",
          size: item.size,
          action: "skipped",
          reason: "unsafe entry name",
        });
        continue;
      }

      const rp = `${dir === "/" ? "" : dir}/${item.name}`;
      const rel = posix.relative(remoteRoot, rp);
      const lp = resolve(localRootCheck, rel);
      if (!isInsideRoot(localRootCheck, lp)) {
        stats.skipped++;
        entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "skipped", reason: "path escape" });
        continue;
      }

      if (exclude.some((re) => re.test(rp))) {
        stats.skipped++;
        entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "skipped", reason: "excluded" });
        continue;
      }

      if (item.isDirectory) {
        if (isSampleDir) {
          stats.skipped++;
          entries.push({ remotePath: rp, localPath: lp, size: 0, action: "sampled_skip", reason: "sampled dir subdir" });
          continue;
        }
        await walk(rp);
        continue;
      }

      if (include.length && !include.some((re) => re.test(rp))) {
        stats.skipped++;
        entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "skipped", reason: "not included" });
        continue;
      }

      if (isSampleDir && item.name !== sampleChosen) {
        stats.skipped++;
        entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "sampled_skip", reason: "sampled out" });
        continue;
      }

      if (item.size > maxFileBytes) {
        stats.skipped++;
        entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "skipped", reason: "maxFileBytes" });
        continue;
      }

      if (fileBudgetUsed >= maxFiles) {
        stats.skipped++;
        entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "skipped", reason: "maxFiles" });
        continue;
      }

      if (stats.totalBytes + item.size > maxTotalBytes) {
        stats.skipped++;
        entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "skipped", reason: "maxTotalBytes" });
        continue;
      }

      if (existsSync(lp)) {
        const st = statSync(lp);
        if (st.isFile() && st.size === item.size && Math.floor(st.mtimeMs / 1000) >= item.mtime) {
          stats.unchanged++;
          entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "unchanged" });
          continue;
        }
      }

      fileBudgetUsed++;
      stats.totalBytes += item.size;
      if (dryRun) {
        stats.downloaded++;
        entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "download" });
        continue;
      }

      try {
        await downloadRemoteFile(session, rp, lp, { maxBytes: maxFileBytes });
        try {
          utimesSync(lp, item.atime, item.mtime);
        } catch {
          // Best-effort mtime preservation.
        }
        stats.downloaded++;
        entries.push({ remotePath: rp, localPath: lp, size: item.size, action: "download" });
      } catch (e) {
        stats.failed++;
        stats.totalBytes -= item.size;
        entries.push({
          remotePath: rp,
          localPath: lp,
          size: item.size,
          action: "failed",
          reason: e instanceof Error ? e.message : String(e),
        });
      }
    }
  };

  await walk(remoteRoot);
  return { remoteRoot, localRoot, dryRun, entries, stats };
}
