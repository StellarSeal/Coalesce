// Windows Credential Manager bridge via PowerShell CredentialManager module.
// See .agents/docs/bun-daemon-stack.md §4. Requires: Install-Module CredentialManager -Scope CurrentUser
// ponytail: secret transits child-process stdout — acceptable for local single-user daemon;
// upgrade to DPAPI-encrypted file if multi-user.

const TARGET_RE = /^[A-Za-z0-9/_.-]+$/; // blocks PS injection via target/username

function ps(script: string) {
  return Bun.spawnSync(["powershell", "-NoProfile", "-Command", script]);
}

/** Read a generic credential's password. Throws if missing or module absent. */
export function getStoredCredential(target: string): string {
  if (!TARGET_RE.test(target)) throw new Error(`invalid credential target: ${target}`);
  const r = ps(`(Get-StoredCredential -Target '${target}').GetNetworkCredential().Password`);
  if (r.exitCode !== 0) {
    throw new Error(`credential read failed for '${target}': ${r.stderr.toString().trim()}`);
  }
  const secret = r.stdout.toString().trim();
  if (!secret) throw new Error(`no credential stored for '${target}'`);
  return secret;
}

/** Store (or overwrite) a generic credential. One-time setup step. */
export function storeCredential(target: string, username: string, secret: string): void {
  if (!TARGET_RE.test(target) || !TARGET_RE.test(username)) {
    throw new Error("invalid credential target/username");
  }
  const r = ps(
    `New-StoredCredential -Target '${target}' -UserName '${username}' -Password '${secret.replace(/'/g, "''")}' -Persist LocalMachine | Out-Null`
  );
  if (r.exitCode !== 0) {
    throw new Error(`credential write failed for '${target}': ${r.stderr.toString().trim()}`);
  }
}
