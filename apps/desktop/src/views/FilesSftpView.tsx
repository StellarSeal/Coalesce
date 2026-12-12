// Files & Native SFTP configuration + TOFU known hosts view.

import { useEffect, useState } from "react";
import type { ServerProfile, SftpConfig, SftpKnownHost } from "@coalesce/shared";
import { deleteSftpConfig, deleteSftpKnownHost, getSftpConfig, listSftpKnownHosts, saveSftpConfig } from "../lib/ipc";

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
  const [host, setHost] = useState(initialConfig?.host ?? "");
  const [port, setPort] = useState(String(initialConfig?.port ?? 2022));
  const [username, setUsername] = useState(initialConfig?.username ?? "");
  const [password, setPassword] = useState("");
  const [readOnly, setReadOnly] = useState(initialConfig ? initialConfig.readOnly : true);
  const [knownHosts, setKnownHosts] = useState<SftpKnownHost[]>(initialHosts ?? []);
  const [status, setStatus] = useState<string | null>(null);

  const load = () => {
    void listSftpKnownHosts().then(setKnownHosts).catch(() => {});
    if (!server) return;
    void getSftpConfig(server.uuid)
      .then((cfg) => {
        if (!cfg) {
          setHost("");
          setPort("2022");
          setUsername("");
          setReadOnly(true);
          return;
        }
        setHost(cfg.host);
        setPort(String(cfg.port));
        setUsername(cfg.username);
        setReadOnly(cfg.readOnly);
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (initialConfig !== undefined || initialHosts !== undefined) return;
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server?.uuid]);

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

  const handleSave = async () => {
    setStatus(null);
    try {
      await saveSftpConfig(server.uuid, {
        host,
        port: Number(port) || 2022,
        username,
        password: password || undefined,
        readOnly,
      });
      setPassword("");
      setStatus("SFTP configuration saved securely.");
    } catch (e) {
      setStatus(String(e instanceof Error ? e.message : e));
    }
  };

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

      {status && (
        <div className="surface-card" style={{ marginBottom: "var(--s-4)", color: "var(--accent-text)" }}>
          {status}
        </div>
      )}

      <div className="surface-card" style={{ marginBottom: "var(--s-4)", display: "flex", flexDirection: "column", gap: "var(--s-3)" }}>
        <div style={{ fontWeight: 600 }}>SFTP Connection</div>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 2fr", gap: "var(--s-3)" }}>
          <input
            type="text"
            aria-label="SFTP Host"
            placeholder="sftp.node.example.com"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            style={{ minHeight: 34, padding: "0 10px", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-strong)", background: "var(--bg-input)" }}
          />
          <input
            type="number"
            aria-label="SFTP Port"
            placeholder="2022"
            value={port}
            onChange={(e) => setPort(e.target.value)}
            style={{ minHeight: 34, padding: "0 10px", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-strong)", background: "var(--bg-input)" }}
          />
          <input
            type="text"
            aria-label="SFTP Username"
            placeholder="user.serverid"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            style={{ minHeight: 34, padding: "0 10px", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-strong)", background: "var(--bg-input)" }}
          />
        </div>
        <input
          type="password"
          aria-label="SFTP Password"
          placeholder="Password (stored in OS credential vault, leave blank to keep existing)"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          style={{ minHeight: 34, padding: "0 10px", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-strong)", background: "var(--bg-input)" }}
        />
        <label style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: "var(--fs-label)" }}>
          <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
          Read-only mode (recommended default — blocks staged uploads)
        </label>
        <div style={{ display: "flex", gap: "var(--s-2)" }}>
          <button type="button" className="btn-primary" onClick={() => void handleSave()}>
            Save SFTP Config
          </button>
          <button
            type="button"
            className="btn-danger"
            onClick={async () => {
              await deleteSftpConfig(server.uuid);
              load();
              setStatus("SFTP configuration removed.");
            }}
          >
            Remove
          </button>
        </div>
      </div>

      <div className="surface-card">
        <div style={{ fontWeight: 600, marginBottom: "var(--s-3)" }}>Pinned Known Hosts (TOFU)</div>
        {knownHosts.length === 0 ? (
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
                onClick={async () => {
                  await deleteSftpKnownHost(kh.host, kh.port);
                  load();
                }}
              >
                Reset
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
