/** Redact obvious credentials before persisting notes or diagnostics as future context. */
export function redact(text: string): string {
  return (
    text
      // Bearer tokens / long opaque keys in prose or commands.
      .replace(/\b(bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, "$1[redacted]")
      // key=value / key: value pairs whose key looks secret-ish.
      .replace(
        /\b([A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key|client[_-]?key|authorization)[A-Za-z0-9_]*)\s*[:=]\s*("?)([^\s"',;]{6,})\2/gi,
        "$1=$2[redacted]$2"
      )
      // Pterodactyl-style keys (ptlc_/ptla_) and long hex blobs.
      .replace(/\bptl[ac]_[A-Za-z0-9]{20,}\b/g, "[redacted]")
      .replace(/\b[A-Fa-f0-9]{40,}\b/g, "[redacted]")
  );
}
