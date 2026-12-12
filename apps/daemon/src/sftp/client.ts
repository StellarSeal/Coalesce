// Native SFTP client built on ssh2 with TOFU host-key pinning, read-only default,
// Pterodactyl sftp_details discovery, and separate credential ref namespace.

import { createHash } from "node:crypto";
import { Client, type SFTPWrapper } from "ssh2";
import type { Db } from "../db";
import { getKnownHost, pinKnownHost } from "../db/queries";
import type { SftpDirEntry, SftpSession, SftpStat } from "./types";

export class HostKeyMismatchError extends Error {
  constructor(
    public readonly host: string,
    public readonly port: number,
    public readonly expectedFingerprint: string,
    public readonly actualFingerprint: string
  ) {
    super(
      `SFTP host key mismatch for ${host}:${port} (expected ${expectedFingerprint}, got ${actualFingerprint}). ` +
        `Refusing connection; clear the pinned host key explicitly if this server was legitimately reinstalled.`
    );
    this.name = "HostKeyMismatchError";
  }
}

export function computeHostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

export type TofuResult =
  | { ok: true; pinnedNew: boolean; fingerprint: string }
  | { ok: false; expectedFingerprint: string; actualFingerprint: string };

/** Trust-on-first-use host-key verification backed by SQLite sftp_known_hosts. */
export function verifyHostKeyTofu(
  db: Db,
  host: string,
  port: number,
  key: Buffer,
  algorithm = "ssh"
): TofuResult {
  const fingerprint = computeHostKeyFingerprint(key);
  const existing = getKnownHost(db, host, port);
  if (!existing) {
    pinKnownHost(db, host, port, algorithm, fingerprint);
    return { ok: true, pinnedNew: true, fingerprint };
  }
  if (existing.fingerprint === fingerprint) {
    return { ok: true, pinnedNew: false, fingerprint };
  }
  return { ok: false, expectedFingerprint: existing.fingerprint, actualFingerprint: fingerprint };
}

/** Extract SFTP host/port/identifier from a Pterodactyl GET /api/client/servers/{uuid} payload. */
export function discoverSftpDetails(
  serverPayload: unknown
): { host: string; port: number; identifier?: string } | null {
  if (!serverPayload || typeof serverPayload !== "object") return null;
  const attrs = (serverPayload as { attributes?: Record<string, unknown> }).attributes;
  if (!attrs || typeof attrs !== "object") return null;
  const details = attrs.sftp_details as { ip?: unknown; port?: unknown } | undefined;
  if (!details || typeof details !== "object") return null;
  const host = typeof details.ip === "string" ? details.ip.trim() : "";
  const port = typeof details.port === "number" ? Math.trunc(details.port) : Number.NaN;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const identifier = typeof attrs.identifier === "string" && attrs.identifier ? attrs.identifier : undefined;
  return { host, port, ...(identifier ? { identifier } : {}) };
}

/** Dedicated credential target namespace for SFTP passwords (distinct from panel API keys). */
export function sftpCredentialRef(serverId: string): string {
  const safe = serverId.replace(/[^a-zA-Z0-9-]/g, "_") || "server";
  return `sftp/${safe}/password`;
}

export interface ConnectSftpOptions {
  db: Db;
  host: string;
  port: number;
  username: string;
  password: string;
  /** Defaults to true (read-only) for safety. */
  readOnly?: boolean;
  readyTimeoutMs?: number;
}

const joinRemote = (dir: string, name: string): string => {
  const base = dir.replace(/\/+$/, "") || "";
  return `${base}/${name}`;
};

function wrapSftp(conn: Client, sftp: SFTPWrapper, readOnly: boolean): SftpSession {
  const assertWritable = (op: string) => {
    if (readOnly) throw new Error(`SFTP session is read-only: '${op}' is not permitted`);
  };
  const ext = sftp as unknown as {
    ext_openssh_rename?: (src: string, dest: string, cb: (err?: Error | null) => void) => void;
  };

  return {
    readOnly,
    readdir(remotePath: string): Promise<SftpDirEntry[]> {
      return new Promise((resolve, reject) => {
        sftp.readdir(remotePath, (err, list) => {
          if (err) return reject(err);
          resolve(
            list.map((e) => ({
              name: e.filename,
              path: joinRemote(remotePath, e.filename),
              isDirectory: (e.attrs.mode & 0o40000) !== 0,
              size: e.attrs.size,
              mtime: e.attrs.mtime,
              atime: e.attrs.atime,
              mode: e.attrs.mode,
            }))
          );
        });
      });
    },
    stat(remotePath: string): Promise<SftpStat> {
      return new Promise((resolve, reject) => {
        sftp.stat(remotePath, (err, st) => {
          if (err) return reject(err);
          resolve({
            size: st.size,
            mtime: st.mtime,
            atime: st.atime,
            mode: st.mode,
            isDirectory: (st.mode & 0o40000) !== 0,
          });
        });
      });
    },
    createReadStream(remotePath: string, opts?: { start?: number; end?: number }): NodeJS.ReadableStream {
      return sftp.createReadStream(remotePath, opts);
    },
    createWriteStream(remotePath: string, opts?: { flags?: "w" | "a" | "wx" | "r+" }): NodeJS.WritableStream {
      assertWritable("write");
      return sftp.createWriteStream(remotePath, opts);
    },
    rename(oldPath: string, newPath: string): Promise<void> {
      assertWritable("rename");
      return new Promise((resolve, reject) => {
        sftp.rename(oldPath, newPath, (err) => (err ? reject(err) : resolve()));
      });
    },
    posixRename:
      typeof ext.ext_openssh_rename === "function"
        ? (oldPath: string, newPath: string): Promise<void> => {
            assertWritable("posixRename");
            return new Promise((resolve, reject) => {
              ext.ext_openssh_rename!(oldPath, newPath, (err) => (err ? reject(err) : resolve()));
            });
          }
        : undefined,
    unlink(remotePath: string): Promise<void> {
      assertWritable("unlink");
      return new Promise((resolve, reject) => {
        sftp.unlink(remotePath, (err) => (err ? reject(err) : resolve()));
      });
    },
    mkdir(remotePath: string): Promise<void> {
      assertWritable("mkdir");
      return new Promise((resolve, reject) => {
        sftp.mkdir(remotePath, (err) => (err ? reject(err) : resolve()));
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        try {
          conn.end();
        } catch {
          // ignore
        }
        resolve();
      });
    },
  };
}

/** Connect to an SFTP server with TOFU host-key pinning and read-only default. */
export function connectSftp(opts: ConnectSftpOptions): Promise<SftpSession> {
  const readOnly = opts.readOnly !== false;
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    let mismatch: HostKeyMismatchError | null = null;

    conn.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
      finish(prompts.map(() => opts.password));
    });

    conn.on("ready", () => {
      conn.sftp((err, sftp) => {
        if (err) {
          conn.end();
          if (!settled) {
            settled = true;
            reject(err);
          }
          return;
        }
        if (!settled) {
          settled = true;
          resolve(wrapSftp(conn, sftp, readOnly));
        }
      });
    });

    conn.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(mismatch ?? new Error(`SFTP connection failed for ${opts.username}@${opts.host}:${opts.port}: ${err.message}`));
      }
    });

    conn.connect({
      host: opts.host,
      port: opts.port,
      username: opts.username,
      password: opts.password,
      tryKeyboard: true,
      readyTimeout: opts.readyTimeoutMs ?? 20_000,
      keepaliveInterval: 10_000,
      keepaliveCountMax: 6,
      hostVerifier: (key: Buffer) => {
        const res = verifyHostKeyTofu(opts.db, opts.host, opts.port, key);
        if (!res.ok) {
          mismatch = new HostKeyMismatchError(opts.host, opts.port, res.expectedFingerprint, res.actualFingerprint);
          return false;
        }
        return true;
      },
    });
  });
}
