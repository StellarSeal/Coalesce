import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { SftpSession } from "../src/sftp/types";
import {
  downloadRemoteFile,
  listRemoteDir,
  normalizeRemotePath,
  readRemoteFileBounded,
  tailRemoteFile,
} from "../src/sftp/transfer";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

export function createMockSftpSession(root: string, readOnly = true): { session: SftpSession; lastReadStart: () => number | undefined } {
  let readStart: number | undefined;
  const resolveLocal = (remotePath: string) => {
    const clean = posix.normalize("/" + remotePath.replace(/\\/g, "/")).replace(/^\/+/, "");
    return join(root, clean);
  };
  const session: SftpSession = {
    readOnly,
    async readdir(remotePath) {
      const local = resolveLocal(remotePath);
      return readdirSync(local).map((name) => {
        const st = statSync(join(local, name));
        const base = remotePath.replace(/\/+$/, "");
        return {
          name,
          path: `${base}/${name}`,
          isDirectory: st.isDirectory(),
          size: st.size,
          mtime: Math.floor(st.mtimeMs / 1000),
          atime: Math.floor(st.atimeMs / 1000),
          mode: st.mode,
        };
      });
    },
    async stat(remotePath) {
      const st = statSync(resolveLocal(remotePath));
      return {
        size: st.size,
        mtime: Math.floor(st.mtimeMs / 1000),
        atime: Math.floor(st.atimeMs / 1000),
        mode: st.mode,
        isDirectory: st.isDirectory(),
      };
    },
    createReadStream(remotePath, opts) {
      readStart = opts?.start;
      return createReadStream(resolveLocal(remotePath), opts);
    },
    createWriteStream(remotePath, opts) {
      if (readOnly) throw new Error("SFTP session is read-only");
      return createWriteStream(resolveLocal(remotePath), opts);
    },
    async rename(oldPath, newPath) {
      if (readOnly) throw new Error("SFTP session is read-only");
      renameSync(resolveLocal(oldPath), resolveLocal(newPath));
    },
    async unlink(remotePath) {
      if (readOnly) throw new Error("SFTP session is read-only");
      unlinkSync(resolveLocal(remotePath));
    },
    async mkdir(remotePath) {
      if (readOnly) throw new Error("SFTP session is read-only");
      mkdirSync(resolveLocal(remotePath), { recursive: true });
    },
    async close() {},
  };
  return { session, lastReadStart: () => readStart };
}

describe("SFTP streaming reads and downloads", () => {
  test("normalizeRemotePath and listRemoteDir sort directories before files", async () => {
    expect(normalizeRemotePath("plugins//LuckPerms/../config.yml")).toBe("/plugins/config.yml");
    expect(() => normalizeRemotePath("/bad\0path")).toThrow();

    const dir = mkdtempSync(join(tmpdir(), "coalesce-sftp-ls-"));
    mkdirSync(join(dir, "plugins"));
    mkdirSync(join(dir, "logs"));
    writeFileSync(join(dir, "server.properties"), "motd=hi\n");
    writeFileSync(join(dir, "eula.txt"), "eula=true\n");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const { session } = createMockSftpSession(dir);
    const list = await listRemoteDir(session, "/");
    expect(list.map((e) => e.name)).toEqual(["logs", "plugins", "eula.txt", "server.properties"]);
  });

  test("readRemoteFileBounded truncates at maxBytes and supports line slicing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-sftp-read-"));
    writeFileSync(join(dir, "data.txt"), Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join("\n"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const { session } = createMockSftpSession(dir);
    const sliced = await readRemoteFileBounded(session, "/data.txt", { startLine: 5, lineCount: 3 });
    expect(sliced.truncated).toBe(false);
    expect(sliced.content).toBe("line-5\nline-6\nline-7");

    const bounded = await readRemoteFileBounded(session, "/data.txt", { maxBytes: 20 });
    expect(bounded.truncated).toBe(true);
    expect(bounded.bytesRead).toBe(20);
  });

  test("tailRemoteFile seeks into large files without reading from byte 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-sftp-tail-"));
    const lines = Array.from({ length: 5000 }, (_, i) => `log-entry-${String(i + 1).padStart(5, "0")}: TPS=20.0 OK`);
    writeFileSync(join(dir, "latest.log"), lines.join("\n"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const { session, lastReadStart } = createMockSftpSession(dir);
    const tail = await tailRemoteFile(session, "/latest.log", { lines: 3, maxBytes: 1024 });
    expect(lastReadStart()).toBeGreaterThan(0);
    expect(tail.content.split("\n")).toEqual(lines.slice(-3));
  });

  test("downloadRemoteFile preserves exact binary bytes, checks SHA-256, and cleans .part on mismatch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-sftp-dl-"));
    const remoteRoot = join(dir, "remote");
    const localRoot = join(dir, "local");
    mkdirSync(remoteRoot, { recursive: true });
    mkdirSync(localRoot, { recursive: true });

    const jarBytes = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]), // ZIP/JAR magic header
      Buffer.alloc(4096, 0xab),
      Buffer.from([0x00, 0xff, 0x7f, 0x80]),
    ]);
    const expectedSha = createHash("sha256").update(jarBytes).digest("hex");
    writeFileSync(join(remoteRoot, "plugin.jar"), jarBytes);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const { session } = createMockSftpSession(remoteRoot);
    const outPath = join(localRoot, "plugin.jar");
    const ok = await downloadRemoteFile(session, "/plugin.jar", outPath, { expectedSha256: expectedSha });
    expect(ok.bytes).toBe(jarBytes.length);
    expect(ok.sha256).toBe(expectedSha);
    expect(Buffer.compare(readFileSync(outPath), jarBytes)).toBe(0);

    const badOut = join(localRoot, "bad.jar");
    await expect(
      downloadRemoteFile(session, "/plugin.jar", badOut, { expectedSha256: "0".repeat(64) })
    ).rejects.toThrow(/SHA-256 mismatch/);
    expect(existsSync(badOut)).toBe(false);
    expect(readdirSync(localRoot).some((f) => f.endsWith(".part"))).toBe(false);
  });
});
