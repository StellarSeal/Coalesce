// Windows-native credential store: DPAPI (CurrentUser) encrypted files.
// No PowerShell module dependency — ProtectedData ships with .NET / PowerShell 5.1+.
// Files live under %APPDATA%\coalesce\creds\<target>.bin; only the current user
// can decrypt. JWT wrapping (secrets.ts) still applies on top of this layer.

const TARGET_RE = /^[A-Za-z0-9/_.-]+$/; // blocks PS injection via target

function fileFor(target: string): string {
  if (!TARGET_RE.test(target)) throw new Error(`invalid credential target: ${target}`);
  const safe = target.replace(/[/\\]/g, "_");
  return `${process.env.APPDATA ?? "."}\\coalesce\\creds\\${safe}.bin`;
}

function ps(script: string) {
  return Bun.spawnSync(["powershell", "-NoProfile", "-Command", script]);
}

/** Store (or overwrite) a credential as a DPAPI-encrypted file. */
export function storeRawCredential(target: string, _username: string, secret: string): void {
  const file = fileFor(target);
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  const r = ps(
    `Add-Type -AssemblyName System.Security; $d=[Convert]::FromBase64String('${b64}'); $p='${file}'; ` +
      `New-Item -ItemType Directory -Force -Path (Split-Path $p) | Out-Null; ` +
      `[IO.File]::WriteAllBytes($p, [Security.Cryptography.ProtectedData]::Protect($d, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))`
  );
  if (r.exitCode !== 0) {
    throw new Error(`credential write failed for '${target}': ${r.stderr.toString().trim()}`);
  }
}

/** Read a credential back. Throws if missing. */
export function readRawCredential(target: string): string {
  const file = fileFor(target);
  const r = ps(
    `Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes('${file}'), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))`
  );
  if (r.exitCode !== 0) {
    throw new Error(`credential read failed for '${target}': ${r.stderr.toString().trim()}`);
  }
  const b64 = r.stdout.toString().trim();
  if (!b64) throw new Error(`no credential stored for '${target}'`);
  return Buffer.from(b64, "base64").toString("utf8");
}
