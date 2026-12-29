import { useState } from "react";
import type { PteroAccessPoint } from "@coalesce/shared";
import { ConfirmDialog } from "./ui";
import {
  addAccessPoint,
  listAccessPoints,
  panelSlug,
  pteroConnect,
  storeCredential,
  upsertServer,
} from "../lib/ipc";

type PanelFormProps = {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onConnected: (panel: PteroAccessPoint, message: string) => void | Promise<void>;
  onCancel?: () => void;
};

export function UnlinkPanelDialog({ panel, onCancel, onConfirm }: {
  panel: PteroAccessPoint;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      title="Unlink panel?"
      message={`Unlink ${panel.panelUrl} from Coalesce? Imported servers stay in your workspace. Coalesce removes saved keys that are no longer in use.`}
      confirmLabel="Unlink panel"
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

export function PanelForm({ busy, setBusy, onConnected, onCancel }: PanelFormProps) {
  const [panelUrl, setPanelUrl] = useState("");
  const [clientKey, setClientKey] = useState("");
  const [appKey, setAppKey] = useState("");
  const [error, setError] = useState("");

  const connect = async () => {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      const url = panelUrl.trim().replace(/\/+$/, "");
      const endpoint = new URL(url);
      if (!/^https?:\/\//.test(url) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw new Error("Enter an HTTP or HTTPS panel URL without credentials, query parameters or fragments.");
      }
      const name = panelSlug(url);
      const clientKeyRef = `ptero/${name}/client`;
      const appKeyRef = appKey.trim() ? `ptero/${name}/app` : null;
      // The vault keys are scoped by hostname. Never replace a connected panel's keys during Add.
      const existing = await listAccessPoints();
      if (existing.some((ap) => ap.clientKeyRef === clientKeyRef || (appKeyRef && ap.appKeyRef === appKeyRef))) {
        throw new Error("This host is already connected. Use Update Keys on the existing panel.");
      }
      await storeCredential(clientKeyRef, clientKey.trim());
      if (appKeyRef) await storeCredential(appKeyRef, appKey.trim());
      const result = await pteroConnect({ panelUrl: url, clientKeyRef, appKeyRef });
      for (const srv of result.servers) {
        await upsertServer({
          name: srv.name,
          panelUrl: url,
          uuid: srv.uuid,
          credentialsRef: clientKeyRef,
          nodeId: srv.nodeId,
        });
      }
      const panel = await addAccessPoint({ name, panelUrl: url, clientKeyRef, appKeyRef });
      setPanelUrl("");
      setClientKey("");
      setAppKey("");
      const count = result.servers.length;
      const warning = result.appKeyError || result.clientKeyError;
      await onConnected(panel, `Connected ${name}. Imported ${count} server${count === 1 ? "" : "s"}.${warning ? " " + warning : ""}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="setup-bridge-form"
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        void connect();
      }}
    >
      <div className="setup-field-group">
        <label className="setup-field-label" htmlFor="onboard-panel-url">Pterodactyl panel URL</label>
        <input
          id="onboard-panel-url"
          className="setup-field-input"
          type="url"
          placeholder="https://panel.example.com"
          value={panelUrl}
          onChange={(e) => setPanelUrl(e.target.value)}
          required
          disabled={busy}
        />
      </div>
      <div className="setup-field-row">
        <div className="setup-field-group">
          <label className="setup-field-label" htmlFor="onboard-client-key">Client API key (ptlc_)</label>
          <input
            id="onboard-client-key"
            className="setup-field-input"
            type="password"
            placeholder="ptlc_..."
            value={clientKey}
            onChange={(e) => setClientKey(e.target.value)}
            required
            disabled={busy}
          />
        </div>
        <div className="setup-field-group">
          <label className="setup-field-label" htmlFor="onboard-app-key">Application API key (optional)</label>
          <input
            id="onboard-app-key"
            className="setup-field-input"
            type="password"
            placeholder="ptla_..."
            value={appKey}
            onChange={(e) => setAppKey(e.target.value)}
            aria-describedby="onboard-app-help"
            disabled={busy}
          />
        </div>
      </div>
      <p className="setup-status-text" id="onboard-app-help">
        The client key imports servers you can access. Add an application key to import all panel servers as an administrator.
      </p>
      {error && <div role="alert" className="setup-connect-badge" style={{ color: "var(--danger)" }}>{error}</div>}
      <div className="setup-hub-actions">
        {onCancel && <button type="button" className="setup-btn-ghost" onClick={onCancel} disabled={busy}>Cancel</button>}
        <button type="submit" className="setup-btn-primary" disabled={busy || !panelUrl.trim() || !clientKey.trim()}>
          {busy ? "Connecting…" : "Connect panel"}
        </button>
      </div>
    </form>
  );
}
