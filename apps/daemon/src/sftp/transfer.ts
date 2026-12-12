// Streaming SFTP directory listing, bounded reads, tailing, and SHA-256 verified downloads.

import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, posix } from "node:path";
import type { SftpDirEntry, SftpSession } from "./types";

const DEFAULT_READ_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_TAIL_MAX_BYTES = 256 * 1024; // 256 KiB

/** Normalize a remote POSIX path to start with `/` and reject null bytes. */
export function normalizeRemotePath(remotePath: string): string {
  if (typeof remotePath !== "string" || remotePath.includes("\0")) {
    throw new Error("invalid remote path");
  }
  const normalized = posix.normalize("/" + remotePath.replace(/\\/g, "/"));
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

export async function listRemoteDir(session: SftpSession, remotePath = "/"): Promise<SftpDirEntry[]> {
  const dir = normalizeRemotePath(remotePath);
  const entries = await session.readdir(dir);
  return entries.slice().sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export interface ReadRemoteOptions {
  maxBytes?: number;
  startLine?: number;
  lineCount?: number;
}

export async function readRemoteFileBounded(
  session: SftpSession,
  remotePath: string,
  opts: ReadRemoteOptions = {}
): Promise<{ content: string; truncated: boolean; bytesRead: number; totalSize: number }> {
  const path = normalizeRemotePath(remotePath);
  const maxBytes = Math.max(1, Math.trunc(opts.maxBytes ?? DEFAULT_READ_MAX_BYTES));
  const st = await session.stat(path);
  if (st.isDirectory) throw new Error(`remote path is a directory: ${path}`);

  const chunks: Buffer[] = [];
  let bytesRead = 0;
  let truncated = st.size > maxBytes;

  await new Promise<void>((resolve, reject) => {
    const rs = session.createReadStream(path, {
      start: 0,
      end: Math.max(0, Math.min(st.size, maxBytes) - 1),
    }) as NodeJS.ReadableStream & { destroy?: () => void };

    const done = () => resolve();
    rs.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxBytes - bytesRead;
      if (remaining <= 0) {
        truncated = true;
        rs.destroy?.();
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        bytesRead += remaining;
        truncated = true;
        rs.destroy?.();
        return;
      }
      chunks.push(buf);
      bytesRead += buf.length;
    });
    rs.on("end", done);
    rs.on("close", done);
    rs.on("error", reject);
  });

  let text = Buffer.concat(chunks).toString("utf8");
  if (opts.startLine !== undefined || opts.lineCount !== undefined) {
    const lines = text.split(/\r?\n/);
    const startIdx = Math.max(0, Math.trunc(opts.startLine ?? 1) - 1);
    const count = opts.lineCount !== undefined ? Math.max(1, Math.trunc(opts.lineCount)) : lines.length;
    text = lines.slice(startIdx, startIdx + count).join("\n");
  }
  return { content: text, truncated, bytesRead, totalSize: st.size };
}

/** Stream only the tail window of a remote file (safe for multi-GB Minecraft logs). */
export async function tailRemoteFile(
  session: SftpSession,
  remotePath: string,
  opts: { lines?: number; maxBytes?: number } = {}
): Promise<{ content: string; bytesRead: number; totalSize: number }> {
  const path = normalizeRemotePath(remotePath);
  const maxLines = Math.max(1, Math.min(Math.trunc(opts.lines ?? 200), 5000));
  const maxBytes = Math.max(1, Math.trunc(opts.maxBytes ?? DEFAULT_TAIL_MAX_BYTES));
  const st = await session.stat(path);
  if (st.isDirectory) throw new Error(`remote path is a directory: ${path}`);
  if (st.size === 0) return { content: "", bytesRead: 0, totalSize: 0 };

  const start = Math.max(0, st.size - maxBytes);
  const chunks: Buffer[] = [];
  let bytesRead = 0;

  await new Promise<void>((resolve, reject) => {
    const rs = session.createReadStream(path, { start });
    rs.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      bytesRead += buf.length;
    });
    rs.on("end", () => resolve());
    rs.on("error", reject);
  });

  let text = Buffer.concat(chunks).toString("utf8");
  const lines = text.split(/\r?\n/);
  // Drop partial leading line when we started mid-file.
  if (start > 0 && lines.length > 1) lines.shift();
  text = lines.slice(-maxLines).join("\n");
  return { content: text, bytesRead, totalSize: st.size };
}

export interface DownloadRemoteOptions {
  expectedSha256?: string;
  maxBytes?: number;
  onProgress?: (transferred: number, total: number) => void;
}

/**
 * Download a remote file into localPath via a temporary `.part` file, verifying
 * exact byte length and optional SHA-256 digest before atomic rename.
 */
export async function downloadRemoteFile(
  session: SftpSession,
  remotePath: string,
  localPath: string,
  opts: DownloadRemoteOptions = {}
): Promise<{ localPath: string; remotePath: string; bytes: number; sha256: string }> {
  const path = normalizeRemotePath(remotePath);
  const st = await session.stat(path);
  if (st.isDirectory) throw new Error(`remote path is a directory: ${path}`);
  if (opts.maxBytes !== undefined && st.size > opts.maxBytes) {
    throw new Error(`remote file exceeds maxBytes (${st.size} > ${opts.maxBytes})`);
  }

  mkdirSync(dirname(localPath), { recursive: true });
  const partPath = `${localPath}.coalesce-${randomBytes(6).toString("hex")}.part`;
  const hash = createHash("sha256");
  let bytes = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      const rs = session.createReadStream(path);
      const ws = createWriteStream(partPath);
      let failed = false;

      const fail = (err: Error) => {
        if (failed) return;
        failed = true;
        ws.destroy();
        reject(err);
      };

      rs.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        bytes += buf.length;
        opts.onProgress?.(bytes, st.size);
        if (!ws.write(buf)) {
          rs.pause();
          ws.once("drain", () => rs.resume());
        }
      });
      rs.on("end", () => {
        ws.end();
      });
      rs.on("error", fail);
      ws.on("error", fail);
      ws.on("finish", () => {
        if (!failed) resolve();
      });
    });

    if (bytes !== st.size) {
      throw new Error(`download size mismatch for ${path}: expected ${st.size}, got ${bytes}`);
    }
    const sha256 = hash.digest("hex");
    if (opts.expectedSha256 && sha256 !== opts.expectedSha256.trim().toLowerCase()) {
      throw new Error(`download SHA-256 mismatch for ${path}: expected ${opts.expectedSha256}, got ${sha256}`);
    }
    renameSync(partPath, localPath);
    return { localPath, remotePath: path, bytes, sha256 };
  } catch (err) {
    if (existsSync(partPath)) {
      rmSync(partPath, { force: true });
    }
    throw err;
  }
}

export interface UploadRemoteOptions {
  createParents?: boolean;
  /** Verify remote staged file SHA-256 via streaming readback before swap (default true for <= 50 MiB). */
  verifyHash?: boolean;
  onProgress?: (transferred: number, total: number) => void;
}

export interface UploadRemoteResult {
  localPath: string;
  remotePath: string;
  bytes: number;
  sha256: string;
  swapMethod: "posix_rename" | "backup_swap" | "direct_rename";
}

const DEFAULT_VERIFY_HASH_MAX = 50 * 1024 * 1024;

async function ensureRemoteParents(session: SftpSession, remoteDir: string): Promise<void> {
  const dir = normalizeRemotePath(remoteDir);
  if (dir === "/") return;
  const parts = dir.split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur += `/${part}`;
    try {
      const st = await session.stat(cur);
      if (!st.isDirectory) throw new Error(`remote parent is not a directory: ${cur}`);
    } catch {
      try {
        await session.mkdir(cur);
      } catch {
        // Ignore if created concurrently; next stat/write will fail loudly if truly missing.
      }
    }
  }
}

async function computeRemoteSha256(session: SftpSession, remotePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const rs = session.createReadStream(remotePath);
    rs.on("data", (chunk: Buffer | string) => {
      hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    rs.on("end", () => resolve());
    rs.on("error", reject);
  });
  return hash.digest("hex");
}

/**
 * Upload a local file to a remote path using a staged `.tmp` file, byte-size and
 * optional streaming SHA-256 verification, and a recoverable atomic/backup swap.
 * Never deletes the existing target before the replacement is staged and verified.
 */
export async function uploadRemoteFileStaged(
  session: SftpSession,
  localPath: string,
  remotePath: string,
  opts: UploadRemoteOptions = {}
): Promise<UploadRemoteResult> {
  if (session.readOnly) {
    throw new Error("SFTP session is read-only: 'upload' is not permitted");
  }
  const localStat = statSync(localPath);
  if (!localStat.isFile()) {
    throw new Error(`local path is not a regular file: ${localPath}`);
  }
  const path = normalizeRemotePath(remotePath);
  if (opts.createParents !== false) {
    await ensureRemoteParents(session, posix.dirname(path));
  }

  const nonce = randomBytes(6).toString("hex");
  const tmpPath = `${path}.coalesce-${nonce}.tmp`;
  const hash = createHash("sha256");
  let bytes = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      const rs = createReadStream(localPath);
      const ws = session.createWriteStream(tmpPath, { flags: "w" });
      let failed = false;

      const fail = (err: Error) => {
        if (failed) return;
        failed = true;
        rs.destroy();
        reject(err);
      };

      rs.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        bytes += buf.length;
        opts.onProgress?.(bytes, localStat.size);
        if (!ws.write(buf)) {
          rs.pause();
          ws.once("drain", () => rs.resume());
        }
      });
      rs.on("end", () => {
        ws.end();
      });
      rs.on("error", fail);
      ws.on("error", fail);
      ws.on("finish", () => {
        if (!failed) resolve();
      });
    });

    const sha256 = hash.digest("hex");
    const tmpStat = await session.stat(tmpPath);
    if (tmpStat.size !== localStat.size || bytes !== localStat.size) {
      throw new Error(
        `upload size mismatch for ${path}: local=${localStat.size}, transferred=${bytes}, remote=${tmpStat.size}`
      );
    }

    const shouldVerifyHash = opts.verifyHash ?? localStat.size <= DEFAULT_VERIFY_HASH_MAX;
    if (shouldVerifyHash) {
      const remoteSha = await computeRemoteSha256(session, tmpPath);
      if (remoteSha !== sha256) {
        throw new Error(`upload SHA-256 mismatch for ${path}: local=${sha256}, remote=${remoteSha}`);
      }
    }

    let swapMethod: UploadRemoteResult["swapMethod"] = "direct_rename";
    let swapped = false;

    if (typeof session.posixRename === "function") {
      try {
        await session.posixRename(tmpPath, path);
        swapMethod = "posix_rename";
        swapped = true;
      } catch {
        // Fallback to recoverable backup swap below.
      }
    }

    if (!swapped) {
      let targetExists = false;
      try {
        await session.stat(path);
        targetExists = true;
      } catch {
        targetExists = false;
      }

      if (!targetExists) {
        await session.rename(tmpPath, path);
        swapMethod = "direct_rename";
      } else {
        const bakPath = `${path}.coalesce-bak-${nonce}`;
        await session.rename(path, bakPath);
        try {
          await session.rename(tmpPath, path);
        } catch (swapErr) {
          // Restore the original file before surfacing the error.
          await session.rename(bakPath, path).catch(() => {});
          throw swapErr;
        }
        await session.unlink(bakPath).catch(() => {});
        swapMethod = "backup_swap";
      }
    }

    const finalStat = await session.stat(path);
    if (finalStat.size !== localStat.size) {
      throw new Error(`post-swap size mismatch for ${path}: expected ${localStat.size}, got ${finalStat.size}`);
    }

    return { localPath, remotePath: path, bytes, sha256, swapMethod };
  } catch (err) {
    await session.unlink(tmpPath).catch(() => {});
    throw err;
  }
}
