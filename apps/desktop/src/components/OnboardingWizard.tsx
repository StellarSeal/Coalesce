import { useEffect, useState } from "react";
import type { PteroAccessPoint, PteroServerSummary, ProviderStatus } from "@coalesce/shared";
import {
  providerStatus,
  providerCheck,
  providerConfig,
  storeCredential,
  pteroConnect,
  listAccessPoints,
  addAccessPoint,
  deleteAccessPoint,
  upsertServer,
} from "../lib/ipc";

const PRESETS = [
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o", keyHint: "sk-..." },
  { id: "anthropic", label: "Anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-5", keyHint: "sk-ant-..." },
  { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-4.5", keyHint: "sk-or-..." },
  { id: "ollama", label: "Ollama (local)", baseUrl: "http://localhost:11434/v1", model: "qwen3", keyHint: "no key needed" },
  { id: "custom", label: "Custom (OpenAI-compatible)", baseUrl: "", model: "", keyHint: "base URL + key" },
] as const;

type CheckState = { status: "idle" | "checking" | "ok" | "fail"; detail: string };

const btnGhost = {
  padding: "8px 14px",
  borderRadius: "4px",
  border: "1px solid var(--border-subtle)",
  color: "var(--text-muted)",
} as const;

const btnPrimary = {
  padding: "8px 16px",
  background: "var(--text-main)",
  color: "#000",
  fontWeight: 600,
  borderRadius: "4px",
} as const;

/** First-time setup: agent provider connection + Pterodactyl panel access points. */
export function OnboardingWizard({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);

  // Step 1: provider
  const [presetId, setPresetId] = useState<string>(PRESETS[0].id);
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState<string>(PRESETS[0].model);
  const [baseUrl, setBaseUrl] = useState<string>(PRESETS[0].baseUrl);
  const [status, setStatus] = useState<ProviderStatus | null>(null);
  const [check, setCheck] = useState<CheckState>({ status: "idle", detail: "" });

  // Step 2: Pterodactyl
  const [panelUrl, setPanelUrl] = useState("");
  const [clientKey, setClientKey] = useState("");
  const [appKey, setAppKey] = useState("");
  const [fetched, setFetched] = useState<PteroServerSummary[] | null>(null);
  const [connectMsg, setConnectMsg] = useState("");
  const [connectOk, setConnectOk] = useState<boolean | null>(null);
  const [accessPoints, setAccessPoints] = useState<PteroAccessPoint[]>([]);

  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];

  useEffect(() => {
    providerStatus().then(setStatus).catch(() => setStatus(null));
  }, []);

  useEffect(() => {
    if (step === 1) listAccessPoints().then(setAccessPoints).catch(() => setAccessPoints([]));
  }, [step]);

  const selectPreset = (id: string) => {
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    setPresetId(id);
    setModel(p.model);
    setBaseUrl(p.baseUrl);
    setCheck({ status: "idle", detail: "" });
  };

  const handleCheck = async () => {
    setBusy(true);
    setCheck({ status: "checking", detail: "" });
    try {
      const r = await providerCheck({
        provider: presetId,
        apiKey: apiKey || undefined,
        model,
        baseUrl: baseUrl || null,
      });
      setCheck({ status: r.ok ? "ok" : "fail", detail: r.detail });
    } catch (e) {
      setCheck({ status: "fail", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProvider = async () => {
    setBusy(true);
    try {
      const key = apiKey || (presetId === "ollama" ? "ollama" : "");
      if (!key) throw new Error("API key required for this provider");
      const s = await providerConfig({
        provider: presetId,
        apiKey: key,
        model: model || "gpt-4o",
        baseUrl: baseUrl || null,
      });
      setStatus(s);
      setStep(1);
    } catch (e) {
      setCheck({ status: "fail", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const slug = (url: string): string => {
    try {
      return new URL(url).hostname.replace(/[^a-z0-9.-]/gi, "") || "panel";
    } catch {
      return "panel";
    }
  };

  // Connect → JWT-wrap keys into Credential Manager → verify via daemon → auto-import all servers.
  const handleConnect = async () => {
    setBusy(true);
    setConnectMsg("");
    setConnectOk(null);
    setFetched(null);
    try {
      const url = panelUrl.trim().replace(/\/+$/, "");
      if (!/^https?:\/\//.test(url)) throw new Error("Panel URL must be http(s)");
      if (!clientKey.trim()) throw new Error("Client API key (ptlc_) required");
      const s = slug(url);
      const clientKeyRef = `ptero/${s}/client`;
      const appKeyRef = appKey.trim() ? `ptero/${s}/app` : null;
      await storeCredential(clientKeyRef, clientKey.trim());
      if (appKeyRef) await storeCredential(appKeyRef, appKey.trim());
      const r = await pteroConnect({ panelUrl: url, clientKeyRef, appKeyRef });
      setFetched(r.servers);
      for (const srv of r.servers) {
        await upsertServer({
          name: srv.name,
          panelUrl: url,
          uuid: srv.uuid,
          credentialsRef: clientKeyRef,
          nodeId: srv.nodeId,
        });
      }
      await addAccessPoint({ name: s, panelUrl: url, clientKeyRef, appKeyRef });
      listAccessPoints().then(setAccessPoints).catch(() => {});
      setConnectOk(true);
      setConnectMsg(
        `Connected — ${r.servers.length} server(s) imported` +
          (r.appKeyUsed ? " (application key: full panel list)" : "") +
          (r.appKeyError ? ` — app key issue: ${r.appKeyError}` : "")
      );
    } catch (e) {
      setConnectOk(false);
      setConnectMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAp = async (id: number) => {
    try {
      await deleteAccessPoint(id);
      setAccessPoints((prev) => prev.filter((ap) => ap.id !== id));
    } catch {
      // daemon offline — list refreshes on next step change
    }
  };

  const finish = () => onDone();

  return (
    <div className="modal-overlay">
      <div className="modal-card" style={{ width: "600px" }}>
        <div className="modal-header">
          <div className="modal-title">First-Time Setup</div>
          <button onClick={finish} style={{ color: "var(--text-dim)", fontSize: "16px" }}>
            ✕
          </button>
        </div>

        <div className="wizard-steps">
          <span className={`wstep${step === 0 ? " active" : ""}`}>1 · Agent Provider</span>
          <span className="wstep-sep">→</span>
          <span className={`wstep${step === 1 ? " active" : ""}`}>2 · Pterodactyl Panel</span>
        </div>

        {step === 0 && (
          <form
            className="wizard-body"
            onSubmit={(e) => {
              e.preventDefault();
              handleSaveProvider();
            }}
          >
            <p className="wizard-hint">
              Pick the LLM provider the agent will use. Keys are JWT-wrapped and stored in
              Windows Credential Manager — never plaintext.
            </p>

            <div className="preset-grid">
              {PRESETS.map((p) => (
                <div
                  key={p.id}
                  className={`preset-card${presetId === p.id ? " selected" : ""}`}
                  onClick={() => selectPreset(p.id)}
                >
                  <div style={{ fontWeight: 700, fontSize: "12px" }}>{p.label}</div>
                  <div style={{ fontSize: "10px", color: "var(--text-dim)" }}>{p.keyHint}</div>
                </div>
              ))}
            </div>

            <div className="modal-form-group">
              <label className="modal-label">API Key</label>
              <input
                className="modal-input"
                type="password"
                placeholder={preset.keyHint}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </div>

            <div style={{ display: "flex", gap: "10px" }}>
              <div className="modal-form-group" style={{ flex: 1 }}>
                <label className="modal-label">Model</label>
                <input className="modal-input" value={model} onChange={(e) => setModel(e.target.value)} />
              </div>
              <div className="modal-form-group" style={{ flex: 1 }}>
                <label className="modal-label">Base URL</label>
                <input
                  className="modal-input"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </div>
            </div>

            <div className="status-row">
              {check.status === "checking" ? (
                <span className="spinner" />
              ) : check.status === "ok" ? (
                <span className="status-dot" style={{ background: "var(--success)" }} />
              ) : check.status === "fail" ? (
                <span className="status-dot" style={{ background: "var(--danger)" }} />
              ) : null}
              <span
                style={{
                  color:
                    check.status === "ok"
                      ? "var(--success)"
                      : check.status === "fail"
                        ? "var(--danger)"
                        : "var(--text-dim)",
                }}
              >
                {check.detail ||
                  (status
                    ? `daemon provider: ${status.provider || "none"} (${status.source})`
                    : "status unknown")}
              </span>
            </div>

            <div className="modal-actions">
              <button type="button" style={btnGhost} onClick={finish}>
                Skip
              </button>
              <button type="button" style={btnGhost} onClick={handleCheck} disabled={busy}>
                Check connection
              </button>
              <button type="submit" style={btnPrimary} disabled={busy}>
                Save &amp; Continue
              </button>
            </div>
          </form>
        )}

        {step === 1 && (
          <form
            className="wizard-body"
            onSubmit={(e) => {
              e.preventDefault();
              handleConnect();
            }}
          >
            <p className="wizard-hint">
              Connect a Pterodactyl panel. The client key lists your servers; an application key
              (optional) fetches every server on the panel. Credentials are JWT-wrapped into
              Windows Credential Manager, and the daemon validates the API + MCP bridge path.
            </p>

            <div className="modal-form-group">
              <label className="modal-label">Panel URL</label>
              <input
                className="modal-input"
                placeholder="https://panel.example.com"
                value={panelUrl}
                onChange={(e) => setPanelUrl(e.target.value)}
              />
            </div>

            <div className="modal-form-group">
              <label className="modal-label">Client API Key (ptlc_)</label>
              <input
                className="modal-input"
                type="password"
                placeholder="ptlc_..."
                value={clientKey}
                onChange={(e) => setClientKey(e.target.value)}
              />
            </div>

            <div className="modal-form-group">
              <label className="modal-label">Application API Key (ptla_, optional — full panel list)</label>
              <input
                className="modal-input"
                type="password"
                placeholder="ptla_..."
                value={appKey}
                onChange={(e) => setAppKey(e.target.value)}
              />
            </div>

            <button type="submit" style={btnPrimary} disabled={busy}>
              {busy ? "Connecting..." : "Connect & Fetch Servers"}
            </button>

            {connectMsg && (
              <div className="status-row">
                <span
                  className="status-dot"
                  style={{
                    background: connectOk ? "var(--success)" : "var(--danger)",
                  }}
                />
                <span style={{ color: connectOk ? "var(--success)" : "var(--danger)" }}>
                  {connectMsg}
                </span>
              </div>
            )}

            {fetched && fetched.length > 0 && (
              <div className="modal-form-group">
                <label className="modal-label">Fetched Servers ({fetched.length}) — auto-imported</label>
                <div className="server-list">
                  {fetched.map((s, i) => (
                    <div key={s.uuid} className="server-row" style={{ animationDelay: `${i * 0.03}s` }}>
                      <span>{s.name}</span>
                      <span style={{ color: "var(--text-dim)" }}>
                        {s.uuid.slice(0, 8)}
                        {s.nodeId ? ` · node ${s.nodeId}` : ""}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="modal-form-group">
              <label className="modal-label">Access Points ({accessPoints.length}) — multiple panels supported</label>
              {accessPoints.map((ap) => (
                <div key={ap.id} className="ap-row">
                  <span>
                    {ap.name}{" "}
                    <span style={{ color: "var(--text-dim)", fontSize: "10px" }}>{ap.panelUrl}</span>
                  </span>
                  <button
                    type="button"
                    style={{ color: "var(--danger)", fontSize: "10px" }}
                    onClick={() => handleDeleteAp(ap.id)}
                  >
                    remove
                  </button>
                </div>
              ))}
              {accessPoints.length === 0 && (
                <span style={{ fontSize: "11px", color: "var(--text-dim)" }}>
                  None yet — connect a panel above. Add another any time by changing the URL and
                  connecting again.
                </span>
              )}
            </div>

            <div className="modal-actions">
              <button type="button" style={btnGhost} onClick={() => setStep(0)}>
                Back
              </button>
              <button type="button" style={btnGhost} onClick={finish}>
                Skip for now
              </button>
              <button type="button" style={btnPrimary} onClick={finish}>
                Finish
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
