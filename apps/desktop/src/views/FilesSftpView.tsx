// Files & Native SFTP configuration + TOFU known hosts view.

import { useEffect, useState } from "react";
import type { ServerProfile, SftpConfig, SftpKnownHost } from "@coalesce/shared";
import { deleteSftpConfig, deleteSftpKnownHost, getSftpConfig, listSftpKnownHosts, saveSftpConfig } from "../lib/ipc";
import { validateSftpForm } from "../lib/sftpForm";
import { ConfirmDialog } from "../components/ui";

function connectionFields(config: SftpConfig | null) {
  return {
    host: config?.host ?? "",
    port: String(config?.port ?? 2022),
    username: config?.username ?? "",
    password: "",
    readOnly: config?.readOnly ?? true,
  };
}

export function FilesSftpView({
  server,
  initialConfig,
  initialHosts,
  onOpenDocs,
  onOpenSetup,
}: {
  server: ServerProfile | null;
  initialConfig?: SftpConfig | null;
  initialHosts?: SftpKnownHost[];
  onOpenDocs?: () => void;
  onOpenSetup?: () => void;
}) {
  const uuid = server?.uuid;
  const [saved, setSaved] = useState<SftpConfig | null>(initialConfig ?? null);
  const [draft, setDraft] = useState(() => connectionFields(initialConfig ?? null));
  const [loading, setLoading] = useState(initialConfig === undefined);
  const [busy, setBusy] = useState(false);
  const [knownHosts, setKnownHosts] = useState<SftpKnownHost[]>(initialHosts ?? []);
  const [hostsError, setHostsError] = useState(false);
  const [removing, setRemoving] = useState<"connection" | SftpKnownHost | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function applyConfig(config: SftpConfig | null) {
    setSaved(config);
    setDraft(connectionFields(config));
  }

  useEffect(() => {
    if (!uuid || initialConfig !== undefined) return;
    let cancelled = false;
    setLoading(true);
    applyConfig(null);
    setStatus(null);
    setError(null);
    void getSftpConfig(uuid)
      .then((cfg) => {
        if (cancelled) return;
        if (cfg && cfg.serverUuid !== uuid) throw new Error("Unexpected SFTP server.");
        applyConfig(cfg);
      })
      .catch(() => {
        if (!cancelled) setError("Could not load saved settings. Enter credentials for this server or reopen Files to retry.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [uuid, initialConfig]);

  useEffect(() => {
    if (!uuid || initialHosts !== undefined) return;
    let cancelled = false;
    setHostsError(false);
    void listSftpKnownHosts()
      .then((hosts) => { if (!cancelled) setKnownHosts(hosts); })
      .catch(() => { if (!cancelled) setHostsError(true); });
    return () => { cancelled = true; };
  }, [uuid, initialHosts]);

  if (!server) {
    return (
      <div className="shell-view-scroll">
        <div className="empty-state">
          <div style={{ fontWeight: 600, color: "var(--text-main)" }}>Select a server</div>
          <div>Configure native SFTP credentials and TOFU host pinning per server.</div>
        </div>
      </div>
    );
  }

  const { sameLogin, portValid, complete, changed, input } = validateSftpForm(server.uuid, draft, saved);
  const disabled = loading || busy;
  const canSave = !disabled && complete && changed;

  function edit(fields: Partial<typeof draft>) {
    setDraft((current) => ({ ...current, ...fields }));
    setStatus(null);
    setError(null);
  }

  async function update(action: () => Promise<void>) {
    if (disabled) return;
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="shell-view-scroll">
      <div className="shell-view-header">
        <div>
          <h1 className="shell-view-title">Files & Native SFTP</h1>
          <p className="shell-view-subtitle">{server.name} · Staged verified transfers with TOFU host-key pinning</p>
        </div>
        <div style={{ display: "flex", gap: "var(--s-2)" }}>
          {onOpenSetup && (
            <button type="button" className="btn-secondary" onClick={onOpenSetup}>
              Workspace setup
            </button>
          )}
          {onOpenDocs && (
            <button type="button" className="btn-secondary" onClick={onOpenDocs}>
              Workspace docs
            </button>
          )}
        </div>
      </div>

      <form
        className="surface-card"
        style={{ marginBottom: "var(--s-4)", display: "flex", flexDirection: "column", gap: "var(--s-3)" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!canSave) return;
          void update(async () => {
            applyConfig(await saveSftpConfig(server.uuid, input));
            setStatus("SFTP configuration saved.");
          });
        }}
      >
        <div style={{ fontWeight: 600 }}>SFTP Connection</div>
        {loading && <span role="status">Loading SFTP settings…</span>}
        <div className="view-form-grid-3">
          <label className="view-field">
            <span className="view-label">Host or IP address</span>
            <input
              className="view-input" type="text" aria-label="SFTP Host" required disabled={disabled}
              placeholder="sftp.node.example.com" value={draft.host}
              onChange={(e) => edit({ host: e.target.value })}
            />
          </label>
          <label className="view-field">
            <span className="view-label">Port</span>
            <input
              className="view-input" type="number" aria-label="SFTP Port" required disabled={disabled}
              min={1} max={65535} aria-invalid={!portValid} value={draft.port}
              aria-describedby={portValid ? undefined : "files-sftp-port-error"}
              onChange={(e) => edit({ port: e.target.value })}
            />
          </label>
          <label className="view-field">
            <span className="view-label">Username</span>
            <input
              className="view-input" type="text" aria-label="SFTP Username" required disabled={disabled}
              placeholder="user.serverid" value={draft.username}
              onChange={(e) => edit({ username: e.target.value })}
            />
          </label>
        </div>
        {!portValid && (
          <span role="alert" id="files-sftp-port-error" style={{ color: "var(--danger)" }}>
            Enter a whole port number from 1 to 65535.
          </span>
        )}
        <label className="view-field">
          <span className="view-label">Password</span>
          <input
            className="view-input" type="password" aria-label="SFTP Password" required={!sameLogin}
            disabled={disabled} value={draft.password} aria-describedby="files-sftp-password-hint"
            onChange={(e) => edit({ password: e.target.value })}
          />
          <span id="files-sftp-password-hint" className="view-label">
            {sameLogin ? "Leave blank to keep the password in your OS credential vault."
              : saved ? "Enter the password for the new host, port or username."
              : "Required for a new connection. Stored in your OS credential vault."}
          </span>
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: "var(--fs-label)" }}>
          <input type="checkbox" disabled={disabled} checked={draft.readOnly} onChange={(e) => edit({ readOnly: e.target.checked })} />
          Read-only mode (recommended default — blocks staged uploads)
        </label>
        <div style={{ display: "flex", gap: "var(--s-2)" }}>
          <button type="submit" className="btn-primary" disabled={!canSave}>
            Save SFTP Config
          </button>
          <button
            type="button"
            className="btn-danger"
            disabled={disabled || !saved}
            onClick={() => setRemoving("connection")}
          >
            Remove
          </button>
        </div>
        {error && <span role="alert" style={{ color: "var(--danger)" }}>{error}</span>}
        {status && <span role="status" style={{ color: "var(--success)" }}>{status}</span>}
      </form>

      <div className="surface-card">
        <div style={{ fontWeight: 600, marginBottom: "var(--s-3)" }}>Pinned Known Hosts (TOFU)</div>
        {hostsError ? (
          <div role="alert" style={{ color: "var(--danger)" }}>Could not load pinned host keys. Reopen Files to retry.</div>
        ) : knownHosts.length === 0 ? (
          <div style={{ color: "var(--text-muted)" }}>No SSH host keys pinned yet. Keys are pinned on first verified connection.</div>
        ) : (
          knownHosts.map((kh) => (
            <div
              key={`${kh.host}:${kh.port}`}
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "var(--s-3)", padding: "8px 0", borderBottom: "1px solid var(--border-subtle)" }}
            >
              <div>
                <code className="identifier">{kh.host}:{kh.port}</code> · <span style={{ color: "var(--text-muted)" }}>{kh.algorithm}</span>
                <div style={{ fontSize: "12px", color: "var(--text-dim)" }}>
                  <code className="identifier">{kh.fingerprint}</code>
                </div>
              </div>
              <button
                type="button"
                className="btn-ghost"
                disabled={disabled}
                aria-label={`Reset pinned key for ${kh.host}:${kh.port}`}
                onClick={() => setRemoving(kh)}
              >
                Reset
              </button>
            </div>
          ))
        )}
      </div>
      {removing === "connection" && saved && (
        <ConfirmDialog
          title="Remove SFTP connection?"
          message={`Remove the saved login for ${server.name} (${saved.host}:${saved.port})? You’ll need the password to set it up again. Remote files stay in place.`}
          confirmLabel="Remove connection"
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            void update(async () => {
              await deleteSftpConfig(server.uuid);
              applyConfig(null);
              setStatus("SFTP configuration removed.");
            });
          }}
        />
      )}
      {removing && removing !== "connection" && (
        <ConfirmDialog
          title="Reset pinned SSH key?"
          message={`All connections to ${removing.host}:${removing.port} will trust the next key this host presents. Only reset the pin after verifying the key change with the server administrator.`}
          confirmLabel="Reset key"
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            void update(async () => {
              await deleteSftpKnownHost(removing.host, removing.port);
              setKnownHosts((hosts) => hosts.filter((h) => h.host !== removing.host || h.port !== removing.port));
              setStatus(`Reset the pinned key for ${removing.host}:${removing.port}.`);
            });
          }}
        />
      )}
    </div>
  );
}
