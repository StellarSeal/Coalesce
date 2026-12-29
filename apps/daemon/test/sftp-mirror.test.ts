import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { pinKnownHost, upsertServer } from "../src/db/queries";
import { loadConfig } from "../src/config";
import { startIpcServer } from "../src/ipc/server";
import * as secrets from "../src/security/secrets";
import type { SftpSession } from "../src/sftp/types";
import { mirrorRemoteDirectory } from "../src/sftp/mirror";
import { createMockSftpSession } from "./sftp-transfer.test";

const prevDevNoAuth = process.env.COALESCE_DEV_NO_AUTH;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  if (prevDevNoAuth === undefined) delete process.env.COALESCE_DEV_NO_AUTH;
  else process.env.COALESCE_DEV_NO_AUTH = prevDevNoAuth;
});

function makeRemoteFixture() {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-sftp-mir-"));
  const remote = join(dir, "remote");
  const local = join(dir, "local");
  mkdirSync(join(remote, "plugins", "LuckPerms"), { recursive: true });
  mkdirSync(join(remote, "logs"), { recursive: true });
  mkdirSync(join(remote, "world", "playerdata", "nested"), { recursive: true });

  writeFileSync(join(remote, "server.properties"), "motd=Hello\n");
  writeFileSync(join(remote, "plugins", "LuckPerms", "config.yml"), "storage: h2\n");
  writeFileSync(join(remote, "plugins", "big.jar"), Buffer.alloc(4096, 0x11));
  writeFileSync(join(remote, "logs", "latest.log"), "ok\n");

  // 12 UUID playerdata files — one is distinctly largest so deterministic sampling picks it.
  for (let i = 0; i < 12; i++) {
    const uuid = `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111.dat`;
    writeFileSync(join(remote, "world", "playerdata", uuid), Buffer.alloc(i === 5 ? 500 : 100 + i, 0x22));
  }
  writeFileSync(join(remote, "world", "playerdata", "nested", "skip.dat"), "nested");

  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, remote, local };
}

describe("SFTP deterministic scoped snapshot mirroring", () => {
  test("dryRun returns deterministic manifest without writing anything to disk", async () => {
    const { remote, local } = makeRemoteFixture();
    const { session } = createMockSftpSession(remote);
    const res = await mirrorRemoteDirectory(session, "/", local, { dryRun: true, sampleUuidDirs: true });
    expect(res.dryRun).toBe(true);
    expect(res.stats.downloaded).toBeGreaterThan(0);
    expect(res.stats.sampledDirs).toBe(1);
    expect(existsSync(local)).toBe(false);
  });

  test("include/exclude regexes and maxFileBytes/maxTotalBytes budgets filter accurately", async () => {
    const { remote, local } = makeRemoteFixture();
    const { session } = createMockSftpSession(remote);
    const res = await mirrorRemoteDirectory(session, "/", local, {
      include: [/\.(yml|properties|jar)$/],
      exclude: [/logs/],
      maxFileBytes: 1024,
      maxTotalBytes: 1000,
    });
    const downloaded = res.entries.filter((e) => e.action === "download").map((e) => e.remotePath);
    expect(downloaded).toContain("/plugins/LuckPerms/config.yml");
    expect(downloaded).toContain("/server.properties");
    expect(downloaded).not.toContain("/plugins/big.jar");
    expect(res.entries.find((e) => e.remotePath === "/plugins/big.jar")?.reason).toBe("maxFileBytes");
  });

  test("sampleUuidDirs picks 1 deterministic largest file and skips subdirs; second run is unchanged", async () => {
    const { remote, local } = makeRemoteFixture();
    const { session } = createMockSftpSession(remote);

    const first = await mirrorRemoteDirectory(session, "/", local, { sampleUuidDirs: true });
    expect(first.stats.sampledDirs).toBe(1);
    const playerFiles = readdirSync(join(local, "world", "playerdata"));
    expect(playerFiles).toEqual(["00000005-1111-4111-8111-111111111111.dat"]);

    const second = await mirrorRemoteDirectory(session, "/", local, { sampleUuidDirs: true });
    expect(second.stats.downloaded).toBe(0);
    expect(second.stats.unchanged).toBe(first.stats.downloaded);
  });

  test("skips unsafe path-escape entry names without writing outside localRoot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-sftp-esc-"));
    const local = join(dir, "local");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const evilSession: SftpSession = {
      readOnly: true,
      async readdir() {
        return [
          { name: "../evil.txt", path: "/../evil.txt", isDirectory: false, size: 4, mtime: 1, atime: 1, mode: 0o100644 },
        ];
      },
      async stat() {
        throw new Error("should never stat unsafe entry");
      },
      createReadStream() {
        throw new Error("should never read unsafe entry");
      },
      createWriteStream() {
        throw new Error("ro");
      },
      async rename() {},
      async unlink() {},
      async mkdir() {},
      async close() {},
    };

    const res = await mirrorRemoteDirectory(evilSession, "/", local);
    expect(res.stats.downloaded).toBe(0);
    expect(res.stats.skipped).toBe(1);
    expect(res.entries[0].reason).toBe("unsafe entry name");
    expect(existsSync(join(dir, "evil.txt"))).toBe(false);
  });

  test("SFTP config and known-hosts IPC routes default readOnly=true and manage pinned keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-sftp-ipc-"));
    process.env.COALESCE_DEV_NO_AUTH = "1";
    const db = initDb(join(dir, "test.db"));
    upsertServer(db, {
      name: "Alpha",
      panelUrl: "https://panel.example.test",
      uuid: "srv-1",
      serverId: "canon-1",
      credentialsRef: "ptero/p1/client",
    });
    pinKnownHost(db, "node1.example.test", 2022, "ssh-ed25519", "SHA256:abc123");

    const config = loadConfig({ ...process.env, COALESCE_IPC_PORT: "19898" } as Record<string, string>);
    const server = startIpcServer(config, { db, shutdown: () => {} });
    const base = `http://127.0.0.1:${config.ipcPort}`;
    cleanups.push(async () => {
      await server.stop(true);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const store = spyOn(secrets, "storeSecret").mockResolvedValue(undefined);
    const remove = spyOn(secrets, "deleteSecret").mockResolvedValue(true);
    cleanups.push(() => { store.mockRestore(); remove.mockRestore(); });
    const put = (patch: Record<string, unknown>) => fetch(`${base}/servers/srv-1/sftp`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "node1.example.test", port: 2022, username: "admin.srv1", ...patch }),
    });
    expect((await put({})).status).toBe(400);
    const putRes = await put({ password: "fixture-only" });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { data: { readOnly: boolean; credentialsRef: string; password?: string } };
    expect(putBody.data.readOnly).toBe(true);
    const firstRef = putBody.data.credentialsRef;
    expect(firstRef).toMatch(/^sftp\/[^/]+\/password$/);
    expect(putBody.data.password).toBeUndefined();
    expect(store).toHaveBeenCalledWith(firstRef, "fixture-only");
    for (const patch of [
      { host: "other.example.test" }, { port: 22 }, { username: "other" }, { port: 2022.5 },
      { port: "2022" }, { password: 42 }, { readOnly: "false" },
    ]) {
      expect((await put(patch)).status).toBe(400);
    }
    const toggle = await put({ readOnly: false });
    expect(await toggle.json()).toMatchObject({ data: { readOnly: false, credentialsRef: firstRef } });
    expect(store).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    store.mockRejectedValueOnce(new Error("vault unavailable"));
    expect((await put({ host: "other.example.test", password: "replacement" })).status).toBe(503);

    const getRes = await fetch(`${base}/servers/srv-1/sftp`);
    expect(getRes.status).toBe(200);
    expect(((await getRes.json()) as { data: { host: string } }).data.host).toBe("node1.example.test");
    const started = Promise.withResolvers<string>();
    const delayed = Promise.withResolvers<void>();
    store.mockImplementationOnce(async (ref) => {
      started.resolve(ref);
      await delayed.promise;
    });
    const stale = put({ host: "stale.example.test", password: "old-edit" });
    const staleRef = await started.promise;
    const replaced = await put({ host: "other.example.test", password: "replacement" });
    expect(replaced.status).toBe(200);
    const nextRef = ((await replaced.json()) as { data: { credentialsRef: string } }).data.credentialsRef;
    expect(nextRef).not.toBe(firstRef);
    expect(store).toHaveBeenCalledWith(nextRef, "replacement");
    expect(remove).toHaveBeenCalledWith(firstRef);
    delayed.resolve();
    expect((await stale).status).toBe(409);
    expect(remove).toHaveBeenCalledWith(staleRef);
    expect(remove).not.toHaveBeenCalledWith(nextRef);
    const active = await fetch(`${base}/servers/srv-1/sftp`);
    expect(await active.json()).toMatchObject({ data: { host: "other.example.test", credentialsRef: nextRef } });

    const hostsRes = await fetch(`${base}/sftp/known-hosts`);
    expect(hostsRes.status).toBe(200);
    expect(((await hostsRes.json()) as { data: { host: string }[] }).data.length).toBe(1);

    const delHostRes = await fetch(`${base}/sftp/known-hosts`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "node1.example.test", port: 2022 }),
    });
    expect(delHostRes.status).toBe(204);

    const delCfgRes = await fetch(`${base}/servers/srv-1/sftp`, { method: "DELETE" });
    expect(delCfgRes.status).toBe(204);
    expect(remove).toHaveBeenCalledWith(nextRef);
  });
});
