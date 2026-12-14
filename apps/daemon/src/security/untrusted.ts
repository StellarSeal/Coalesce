// Structural spotlighting wrapper for untrusted data retrieved from remote game servers
// (logs, plugin configs, console output) to mitigate indirect prompt injection.

import { randomBytes } from "node:crypto";

/**
 * Wrap untrusted remote server output in uniquely nonced delimiter tags and
 * neutralize embedded closing tags inside the payload.
 */
export function wrapUntrustedServerData(source: string, content: string): string {
  const safeSource = (source || "remote").replace(/[^A-Za-z0-9_./:-]/g, "_").slice(0, 120);
  const nonce = randomBytes(3).toString("hex");
  const escaped = content.replace(/<\/untrusted_server_data/gi, "&lt;/untrusted_server_data");
  return `<untrusted_server_data source="${safeSource}" nonce="${nonce}">\n${escaped}\n</untrusted_server_data>`;
}
