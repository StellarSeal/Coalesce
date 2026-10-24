// Production Windows bundles. Never run the installer or stop an installed app.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

const desktop = resolve(import.meta.dir, "..");
const repo = resolve(desktop, "../..");
const tauri = join(desktop, "src-tauri");

/** Publish only the bundles from this build; leave other releases untouched. */
export async function publishInstallers(bundleRoot: string, output: string, version: string, started: number): Promise<string[]> {
  const files = [
    join(bundleRoot, "nsis", `Coalesce_${version}_x64-setup.exe`),
    join(bundleRoot, "msi", `Coalesce_${version}_x64_en-US.msi`),
  ];
  // Validate both before publishing either (never substitute a stale bundle).
  for (const file of files) {
    const st = statSync(file);
    if (!st.isFile() || st.size === 0 || st.mtimeMs < started) throw new Error(`Missing or stale installer: ${file}`);
  }
  mkdirSync(output, { recursive: true });
  const hashes: string[] = [];
  const published: string[] = [];
  for (const file of files) {
    const name = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
    const dest = join(output, name);
    copyFileSync(file, dest);
    hashes.push(`${createHash("sha256").update(await Bun.file(dest).arrayBuffer().then((b) => Buffer.from(b))).digest("hex")}  ${name}`);
    published.push(dest);
  }
  writeFileSync(join(output, `Coalesce_${version}_SHA256SUMS.txt`), hashes.join("\n") + "\n");
  return published;
}

async function command(argv: string[], cwd = desktop) {
  const proc = Bun.spawn(argv, { cwd, stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`${argv[0]} exited ${code}`);
}

async function main() {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Installer build requires Windows x64");
  const output = join(repo, "installer");
  mkdirSync(output, { recursive: true });
  // Isolated sidecars avoid overwriting executables held open by local MCP clients.
  const scratch = mkdtempSync(join(output, ".build-"));
  try {
    const conf = await Bun.file(join(tauri, "tauri.conf.json")).json() as { version: string };
    const started = Date.now();
    await command(["node", join(repo, "node_modules/typescript/bin/tsc"), "--noEmit"]);
    await command(["node", join(repo, "node_modules/typescript/bin/tsc"), "--noEmit"], join(repo, "apps/daemon"));
    for (const [name, entry] of [["coalesce-daemon", "index.ts"], ["coalesce-mcp", "mcp/server.ts"]]) {
      await command([process.execPath, "build", "--compile", join(repo, "apps/daemon/src", entry), "--outfile", join(scratch, `${name}-x86_64-pc-windows-msvc.exe`)]);
    }
    const config = join(scratch, "tauri-build.json");
    writeFileSync(config, JSON.stringify({
      bundle: { externalBin: ["coalesce-daemon", "coalesce-mcp"].map((name) => join(scratch, name).replaceAll("\\", "/")) },
    }));
    await command([process.execPath, "run", "tauri", "build", "--bundles", "nsis,msi", "--config", config]);
    for (const file of await publishInstallers(join(tauri, "target/release/bundle"), output, conf.version, started)) console.log(`Installer: ${file}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
