// Native credential store: macOS Keychain; Windows DPAPI (CurrentUser) encrypted files.
// No PowerShell module dependency - ProtectedData ships with .NET / PowerShell 5.1+
// Files live under %APPDATA%\coalesce\creds\<target>.bin; only the current user
// can decrypt. JWT wrapping (secrets.ts) still applies on top of this layer.
//
// I3: spawns are async - the old spawnSync blocked the Bun event loop for
// ~300ms per call and stalled every concurrent request with it.

import { existsSync, rmSync } from "node:fs";

const TARGET_RE = /^[A-Za-z0-9/_.-]+$/; // blocks PS injection via target

// Public targets must not address internal signing keys, data keys, or salts.
// Compare the sanitized file key so aliases cannot bypass this reservation.
export const INTERNAL_JWT_SECRET_TARGET = "coalesce/jwt-secret";
export const INTERNAL_DATA_KEY_TARGET = "coalesce/data-key";
const INTERNAL_JWT_SECRET_FILE = INTERNAL_JWT_SECRET_TARGET.replace(/[/\\]/g, "_").toLowerCase();
const INTERNAL_DATA_KEY_FILE = INTERNAL_DATA_KEY_TARGET.replace(/[/\\]/g, "_").toLowerCase();
const INTERNAL_KNOWLEDGE_SALT_PREFIX = "coalesce_knowledge-salt_";

export function assertPublicCredentialTarget(target: string): void {
  const fileKey = target.replace(/[/\\]/g, "_").toLowerCase();
  if (
    !TARGET_RE.test(target) ||
    fileKey === INTERNAL_JWT_SECRET_FILE ||
    fileKey === INTERNAL_DATA_KEY_FILE ||
    fileKey.startsWith(INTERNAL_KNOWLEDGE_SALT_PREFIX)
  ) {
    throw new Error(`invalid credential target: ${target}`);
  }
}

/** The target has never been stored (no file). Distinct from a failed read:
 * only this may trigger first-run bootstrap - a transient failure must not. */
export class CredentialMissingError extends Error {
  constructor(target: string) {
    super(`no credential stored for '${target}'`);
  }
}

const PS_TIMEOUT_MS = 10_000;
const MISSING_EXIT = 3;

class PsExitError extends Error {
  constructor(readonly code: number, stderr: string) {
    super(`powershell exited ${code}: ${stderr}`);
  }
}

function fileFor(target: string): string {
  if (!TARGET_RE.test(target)) throw new Error(`invalid credential target: ${target}`);
  const safe = target.replace(/[/\\]/g, "_");
  return `${process.env.APPDATA ?? "."}\\coalesce\\creds\\${safe}.bin`;
}

/** Single-quoted PowerShell literal: interior apostrophes double up. */
function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

interface PsResult {
  stdout: string;
  stderr: string;
}

/**
 * Run PowerShell, draining stdout and stderr concurrently while the child
 * runs (an undrained pipe deadlocks the child once the OS buffer fills).
 * A hung child is killed at the deadline; a nonzero exit rejects.
 */
async function ps(script: string, stdinText?: string): Promise<PsResult> {
  const proc = Bun.spawn(["powershell", "-NoProfile", "-Command", script], {
    stdin: stdinText === undefined ? undefined : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, PS_TIMEOUT_MS);
  try {
    const input = (async () => {
      if (stdinText !== undefined) {
        await proc.stdin.write(stdinText);
        await proc.stdin.end();
      }
    })();
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      input,
    ]);
    const code = await proc.exited;
    if (timedOut) throw new Error("powershell deadline exceeded");
    if (code !== 0) throw new PsExitError(code, err.trim());
    return { stdout: out, stderr: err };
  } finally {
    clearTimeout(timer);
  }
}

/** Store (or overwrite) a credential as a DPAPI-encrypted file. */
export async function storeRawCredential(target: string, _username: string, secret: string): Promise<void> {
  if (process.platform === "darwin") {
    if (!TARGET_RE.test(target)) throw new Error(`invalid credential target: ${target}`);
    try {
      await Bun.secrets.set({ service: "vn.lucky.coalesce.credentials", name: target.replace(/[/\\]/g, "_").toLowerCase(), value: secret });
      return;
    } catch {
      throw new Error(`credential write failed for '${target}'`);
    }
  }
  const file = fileFor(target);
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  try {
    await ps(
      `Add-Type -AssemblyName System.Security; $b64=[Console]::In.ReadToEnd().Trim(); ` +
        `$d=[Convert]::FromBase64String($b64); $p=${psQuote(file)}; ` +
        `New-Item -ItemType Directory -Force -Path (Split-Path $p) | Out-Null; ` +
        `[IO.File]::WriteAllBytes($p, [Security.Cryptography.ProtectedData]::Protect($d, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))`,
      b64
    );
  } catch {
    // Diagnostic stderr stays internal - the public error names operation +
    // target only (never the script, payload, or environment).
    throw new Error(`credential write failed for '${target}'`);
  }
}

/** Read a credential back. Throws if missing. */
export async function readRawCredential(target: string): Promise<string> {
  if (process.platform === "darwin") {
    if (!TARGET_RE.test(target)) throw new Error(`invalid credential target: ${target}`);
    let value: string | null;
    try {
      value = await Bun.secrets.get({ service: "vn.lucky.coalesce.credentials", name: target.replace(/[/\\]/g, "_").toLowerCase() });
    } catch {
      throw new Error(`credential read failed for '${target}'`);
    }
    if (value === null) throw new CredentialMissingError(target);
    return value;
  }
  const file = fileFor(target);
  let out: string;
  try {
    out = (
      await ps(
        // Exit 3 = never stored (checked inside the child, behind the spawn boundary).
        `$p=${psQuote(file)}; if (-not (Test-Path -LiteralPath $p)) { exit ${MISSING_EXIT} }; ` +
          `Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($p), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))`
      )
    ).stdout;
  } catch (e) {
    if (e instanceof PsExitError && e.code === MISSING_EXIT) throw new CredentialMissingError(target);
    throw new Error(`credential read failed for '${target}'`);
  }
  const b64 = out.trim();
  if (!b64) throw new Error(`no credential stored for '${target}'`);
  return Buffer.from(b64, "base64").toString("utf8");
}

/** Delete a stored credential. Never permits deleting the internal JWT signing key. */
export async function deleteRawCredential(target: string): Promise<boolean> {
  assertPublicCredentialTarget(target);
  if (process.platform === "darwin") {
    try {
      return await Bun.secrets.delete({
        service: "vn.lucky.coalesce.credentials",
        name: target.replace(/[/\\]/g, "_").toLowerCase(),
      });
    } catch {
      throw new Error(`credential delete failed for '${target}'`);
    }
  }
  const file = fileFor(target);
  if (!existsSync(file)) return false;
  try {
    rmSync(file, { force: true });
    return true;
  } catch {
    throw new Error(`credential delete failed for '${target}'`);
  }
}
