/** Redact obvious credentials before persisting notes, logs, or diagnostics as future context. */
export function redact(text: string): string {
  if (!text) return text;
  return (
    text
      // 1. PEM private keys (multiline, bounded non-greedy to stay linear)
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{1,16384}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
        "[redacted-private-key]"
      )
      // 2. Database / broker / cache connection URIs (including optional jdbc: prefix and user-less :pass@)
      .replace(
        /\b((?:jdbc:)?(?:mysql|mariadb|postgres|postgresql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/(?:[^/\s:@]+)?):([^@\s"']+)@/gi,
        "$1:[redacted]@"
      )
      // 3. Discord & Slack webhook URLs
      .replace(
        /\b(https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/)[A-Za-z0-9_-]{20,}/gi,
        "$1[redacted]"
      )
      .replace(
        /\b(https:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9/_-]{20,}/gi,
        "$1[redacted]"
      )
      // 4. Bearer / Basic Authorization headers in prose, YAML, or curl commands
      .replace(/\b((?:bearer|basic)\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, "$1[redacted]")
      // 5. YAML / TOML / .properties / env key=value or key: value (bounded key prefix/suffix {0,40}; no bare `pwd`)
      .replace(
        /(^|[\s,{])([A-Za-z0-9_.-]{0,40}(?:token|secret|password|passwd|db[_.-]?pass|api[_-]?key|client[_-]?key|app[_-]?key|private[_-]?key|forwarding[_-]?secret|rcon[_.-]?password|authorization)[A-Za-z0-9_.-]{0,40})\s*([:=])\s*(['"]?)([^\s'",;#\r\n]{6,})\4/gim,
        "$1$2$3$4[redacted]$4"
      )
      // 6. JSON double-quoted (and escaped-quote) secret fields (bounded {0,40} prefix/suffix)
      .replace(
        /(\\*")([A-Za-z0-9_.-]{0,40}(?:token|secret|password|passwd|db[_.-]?pass|api[_-]?key|client[_-]?key|app[_-]?key|private[_-]?key|forwarding[_-]?secret|rcon[_.-]?password|authorization)[A-Za-z0-9_.-]{0,40})\1\s*:\s*\1([^"\\]{6,})\1/gi,
        "$1$2$1:$1[redacted]$1"
      )
      // 7. Well-known provider token prefixes (OpenAI/Anthropic sk-, GitHub ghp_/github_pat_, Slack xoxb-, Google AIza, Pterodactyl ptlc_/ptla_)
      .replace(
        /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{35}|ptl[ac]_[A-Za-z0-9]{20,})\b/g,
        "[redacted]"
      )
      // 8. Long hex digests/keys (>= 40 hex chars; leaves 32-hex & 36-char hyphenated UUIDs intact)
      .replace(/\b[A-Fa-f0-9]{40,}\b/g, "[redacted]")
  );
}
