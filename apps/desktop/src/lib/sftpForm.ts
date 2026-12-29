import type { SftpConfig } from "@coalesce/shared";

export function validateSftpForm(
  serverUuid: string,
  draft: { host: string; port: string; username: string; password: string; readOnly: boolean },
  saved: SftpConfig | null,
) {
  const host = draft.host.trim();
  const username = draft.username.trim();
  const port = Number(draft.port);
  const portValid = Number.isInteger(port) && port >= 1 && port <= 65535;
  // The daemon only reuses a password for the original server and login.
  const sameLogin = saved?.serverUuid === serverUuid && saved.host === host
    && saved.port === port && saved.username === username;
  return {
    portValid,
    sameLogin,
    complete: portValid && Boolean(host && username && (sameLogin || draft.password)),
    changed: !sameLogin || Boolean(draft.password) || draft.readOnly !== saved?.readOnly,
    input: { host, port, username, password: draft.password || undefined, readOnly: draft.readOnly },
  };
}
