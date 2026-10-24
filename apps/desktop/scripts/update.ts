// Post-build update task: detect an installed Coalesce instance on this system
// and bring it up to the freshly built version. Open-source compatible: no
// dev-machine assumptions - everything resolves from the repo + standard
// Windows install locations. Windows-only (the app ships DPAPI credentials).
//
// Run by `npm run tauri:build` after the bundle completes, or standalone.
// Exits 0 in every non-error outcome (nothing to update is success).

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const DESKTOP_DIR = import.meta.dir.replace(/\\[^\\]+$/, "");
const CONF = JSON.parse(
  await Bun.file(join(DESKTOP_DIR, "src-tauri/tauri.conf.json")).text()
) as { version: string; productName: string };
const CURRENT = CONF.version;
const PRODUCT = CONF.productName; // "Coalesce"

/** Parse "1.2.3" / "2026.10.0" into comparable number tuple. */
export function parseVersion(v: string): number[] {
  return v.split(".").map((p) => Number(p.replace(/\D/g, "")) || 0);
}

export function isOutdated(installed: string, current: string): boolean {
  const a = parseVersion(installed);
  const b = parseVersion(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (b[i] ?? 0) - (a[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/** Installed exe path: Tauri NSIS per-user default is %LOCALAPPDATA%\<productName>
 * (some installers use Programs\<productName> — check both). */
function installedExe(): string | null {
  const local = process.env.LOCALAPPDATA ?? "";
  for (const name of [`${PRODUCT}.exe`, `${PRODUCT.toLowerCase()}.exe`]) {
    // Tauri NSIS default: %LOCALAPPDATA%\<productName>\<exe>
    const p = join(local, PRODUCT, name);
    if (existsSync(p)) return p;
    // Some installers/configs: %LOCALAPPDATA%\Programs\<productName>\<exe>
    const p2 = join(local, "Programs", PRODUCT, name);
    if (existsSync(p2)) return p2;
  }
  // Registry fallback (per-user then per-machine), key = product name.
  for (const hive of ["HKCU", "HKLM"]) {
    for (const key of [PRODUCT, "vn.lucky.coalesce.desktop"]) {
      const out = runOut(
        ["reg", "query", `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${key}`, "/v", "InstallLocation"]
      );
      const m = out.match(/InstallLocation\s+REG_SZ\s+(.+)/);
      if (m) {
        // reg query output quotes the value — strip them or the path is invalid.
        const dir = m[1].trim().replace(/^"|"$/g, "");
        for (const name of [`${PRODUCT}.exe`, `${PRODUCT.toLowerCase()}.exe`]) {
          const p = join(dir, name);
          if (existsSync(p)) return p;
        }
      }
    }
  }
  return null;
}

function runOut(cmd: string[]): string {
  try {
    return Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" }).stdout.toString();
  } catch {
    return "";
  }
}

/** File version of an installed exe via PowerShell (no node-native reader). */
function fileVersion(exe: string): string | null {
  const out = runOut([
    "powershell", "-NoProfile", "-Command",
    `(Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo.FileVersion`,
  ]);
  const v = out.trim();
  return /^\d+(\.\d+)+$/.test(v) ? v : null;
}

/** Newest NSIS installer produced by the build that just ran. */
function builtInstaller(): string | null {
  const dir = join(DESKTOP_DIR, "src-tauri/target/release/bundle/nsis");
  if (!existsSync(dir)) return null;
  const exes = readdirSync(dir).filter((f) => f.endsWith("-setup.exe"));
  if (!exes.length) return null;
  const newest = exes.reduce((a, b) => {
    const sa = statSync(join(dir, a)).mtimeMs;
    const sb = statSync(join(dir, b)).mtimeMs;
    return sa >= sb ? a : b;
  });
  return join(dir, newest);
}

async function main(): Promise<void> {
  console.log(`[update] current build: ${CURRENT}`);
  const exe = installedExe();
  if (!exe) {
    console.log("[update] no installed instance found - run the installer once to install");
    return;
  }
  const installed = fileVersion(exe);
  console.log(`[update] installed instance: ${exe} (file version ${installed ?? "unknown"})`);
  if (!installed || !isOutdated(installed, CURRENT)) {
    console.log("[update] already at (or ahead of) this build - nothing to do");
    return;
  }
  const installer = builtInstaller();
  if (!installer) {
    console.log("[update] outdated install but no built installer found - run tauri:build first");
    process.exitCode = 1;
    return;
  }
  // Stop the running instance (tree kill covers the daemon child) so the
  // installer can replace binaries. Data is safe: db/creds/workspaces live
  // under %APPDATA%\coalesce, untouched by reinstall.
  console.log("[update] stopping running instance...");
  runOut(["taskkill", "/IM", `${PRODUCT}.exe`, "/T", "/F"]);
  console.log(`[update] running silent installer: ${installer}`);
  const proc = Bun.spawn([installer, "/S"], { stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) {
    console.error(`[update] installer exited ${code}`);
    process.exitCode = 1;
    return;
  }
  const after = fileVersion(exe);
  console.log(`[update] installed file version now: ${after ?? "unknown"} (build ${CURRENT})`);
  if (after && isOutdated(after, CURRENT)) {
    console.error("[update] WARNING: still outdated after install - check installer output");
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
