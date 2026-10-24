import { useEffect, useState } from "react";
import type { PteroAccessPoint, PteroServerSummary, AgentCliInfo } from "@coalesce/shared";
import {
  detectAgents,
  selectAgent,
  storeCredential,
  pteroConnect,
  listAccessPoints,
  addAccessPoint,
  deleteAccessPoint,
  upsertServer,
  panelSlug,
  providerConfig,
} from "../lib/ipc";

type CheckState = { status: "idle" | "checking" | "ok" | "fail"; detail: string };

export function OnboardingWizard({ onDone }: { onDone: () => void }) {
  const [activeTab, setActiveTab] = useState<"runtime" | "bridge">("runtime");
  const [busy, setBusy] = useState(false);

  // Runtime Mode: "cli" or "native"
  const [runtimeMode, setRuntimeMode] = useState<"cli" | "native">("cli");

  // Step 1: Agent CLI
  const [agents, setAgents] = useState<AgentCliInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detectMsg, setDetectMsg] = useState("");
  const [check, setCheck] = useState<CheckState>({ status: "idle", detail: "" });

  // Native Agent: LLM Provider config
  const [llmKey, setLlmKey] = useState("");
  const [llmModel, setLlmModel] = useState("seul:/china");
  const [llmBaseUrl, setLlmBaseUrl] = useState("http://localhost:20128/v1");

  // Step 2: Pterodactyl Bridge
  const [panelUrl, setPanelUrl] = useState("http://115.146.123.238");
  const [clientKey, setClientKey] = useState("");
  const [appKey, setAppKey] = useState("");
  const [fetched, setFetched] = useState<PteroServerSummary[] | null>(null);
  const [connectMsg, setConnectMsg] = useState("");
  const [connectOk, setConnectOk] = useState<boolean | null>(null);
  const [accessPoints, setAccessPoints] = useState<PteroAccessPoint[]>([]);

  const refreshAgents = () => {
    setDetectMsg("Scanning host...");
    detectAgents()
      .then((list) => {
        setAgents(list);
        const installed = list.filter((a) => a.installed);
        if (installed.length > 0) {
          setSelectedId((prev) => prev ?? installed[0].id);
          setDetectMsg(`${installed.length} runtime(s) detected`);
        } else {
          setDetectMsg("No external CLIs detected — use built-in agent");
          setRuntimeMode("native");
        }
      })
      .catch((e) => setDetectMsg(e instanceof Error ? e.message : String(e)));
  };

  useEffect(() => {
    refreshAgents();
    listAccessPoints().then(setAccessPoints).catch(() => setAccessPoints([]));
  }, []);

  const handleSelectAgent = async (id: string) => {
    setSelectedId(id);
    setBusy(true);
    setCheck({ status: "checking", detail: "Configuring runtime..." });
    try {
      await selectAgent(id);
      setCheck({ status: "ok", detail: `Linked to ${id.toUpperCase()}` });
    } catch (e) {
      setCheck({ status: "fail", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async () => {
    setBusy(true);
    setConnectMsg("");
    setConnectOk(null);
    setFetched(null);
    try {
      const url = panelUrl.trim().replace(/\/+$/, "");
      if (!/^https?:\/\//.test(url)) throw new Error("Panel URL must be http(s)");
      if (!clientKey.trim()) throw new Error("Client API key (ptlc_) required");
      const s = panelSlug(url);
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
      setConnectMsg(`${r.servers.length} server(s) imported via bridge`);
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
      // offline
    }
  };

  const handleFinish = async () => {
    setBusy(true);
    if (runtimeMode === "native" && llmKey.trim() && llmModel.trim()) {
      try {
        await providerConfig({
          provider: "openai-compatible",
          apiKey: llmKey.trim(),
          model: llmModel.trim(),
          baseUrl: llmBaseUrl.trim() || null,
        });
      } catch {
        // non-fatal
      }
    }
    setBusy(false);
    onDone();
  };

  return (
    <div className="modal-overlay">
      <div className="setup-hub-card anim-in">
        {/* Hub Header */}
        <div className="setup-hub-header">
          <div className="setup-hub-brand">
            <span className="setup-badge">COALESCE CORE</span>
            <h2 className="setup-hub-title">System Initialization</h2>
            <p className="setup-hub-desc">
              Connect autonomous runtime engines and Pterodactyl infrastructure.
            </p>
          </div>
          <div className="setup-nav-tabs">
            <button
              type="button"
              className={`setup-nav-tab ${activeTab === "runtime" ? "active" : ""}`}
              onClick={() => setActiveTab("runtime")}
            >
              <span className="setup-nav-index">01</span>
              <span>Agent Runtime</span>
            </button>
            <button
              type="button"
              className={`setup-nav-tab ${activeTab === "bridge" ? "active" : ""}`}
              onClick={() => setActiveTab("bridge")}
            >
              <span className="setup-nav-index">02</span>
              <span>Pterodactyl Bridge</span>
              {accessPoints.length > 0 && (
                <span className="setup-tab-pill">{accessPoints.length}</span>
              )}
            </button>
          </div>
        </div>

        {/* Hub Body */}
        <div className="setup-hub-body">
          {activeTab === "runtime" && (
            <div className="setup-section anim-in">
              <div className="setup-mode-toggle">
                <button
                  type="button"
                  className={`setup-toggle-opt ${runtimeMode === "cli" ? "active" : ""}`}
                  onClick={() => setRuntimeMode("cli")}
                >
                  External CLI Agent
                </button>
                <button
                  type="button"
                  className={`setup-toggle-opt ${runtimeMode === "native" ? "active" : ""}`}
                  onClick={() => setRuntimeMode("native")}
                >
                  Built-in Autonomous Agent
                </button>
              </div>

              {runtimeMode === "cli" ? (
                <div className="setup-runtime-pane">
                  <div className="setup-grid">
                    {agents.map((a) => (
                      <div
                        key={a.id}
                        className={`setup-runtime-card ${selectedId === a.id ? "selected" : ""} ${
                          !a.installed ? "disabled" : ""
                        }`}
                        onClick={() => a.installed && handleSelectAgent(a.id)}
                      >
                        <div className="setup-card-top">
                          <span
                            className="status-dot"
                            style={{
                              background: a.installed ? "var(--success)" : "var(--border-strong)",
                              boxShadow: a.installed ? "0 0 8px var(--success)" : "none",
                            }}
                          />
                          <span className="setup-card-name">{a.name}</span>
                        </div>
                        <div className="setup-card-meta">
                          {a.installed ? a.version || "Active" : "Not Found"}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="setup-status-bar">
                    <span className="setup-status-text">
                      {check.detail || detectMsg}
                    </span>
                    <button
                      type="button"
                      className="setup-btn-ghost"
                      onClick={refreshAgents}
                      disabled={busy}
                    >
                      Rescan Host
                    </button>
                  </div>
                </div>
              ) : (
                <div className="setup-native-pane">
                  <div className="setup-field-group">
                    <label className="setup-field-label">OpenAI-Compatible API Key</label>
                    <input
                      className="setup-field-input"
                      type="password"
                      placeholder="sk-..."
                      value={llmKey}
                      onChange={(e) => setLlmKey(e.target.value)}
                    />
                  </div>
                  <div className="setup-field-row">
                    <div className="setup-field-group" style={{ flex: 1 }}>
                      <label className="setup-field-label">Model Identifier</label>
                      <input
                        className="setup-field-input"
                        placeholder="e.g. seul:/china, gpt-4o"
                        value={llmModel}
                        onChange={(e) => setLlmModel(e.target.value)}
                      />
                    </div>
                    <div className="setup-field-group" style={{ flex: 1 }}>
                      <label className="setup-field-label">Base URL (Optional)</label>
                      <input
                        className="setup-field-input"
                        placeholder="http://localhost:20128/v1"
                        value={llmBaseUrl}
                        onChange={(e) => setLlmBaseUrl(e.target.value)}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === "bridge" && (
            <div className="setup-section anim-in">
              <div className="setup-bridge-form">
                <div className="setup-field-group">
                  <label className="setup-field-label">Pterodactyl Panel Endpoint</label>
                  <input
                    className="setup-field-input"
                    placeholder="https://panel.example.com"
                    value={panelUrl}
                    onChange={(e) => setPanelUrl(e.target.value)}
                  />
                </div>
                <div className="setup-field-row">
                  <div className="setup-field-group" style={{ flex: 1 }}>
                    <label className="setup-field-label">Client API Key (ptlc_)</label>
                    <input
                      className="setup-field-input"
                      type="password"
                      placeholder="ptlc_..."
                      value={clientKey}
                      onChange={(e) => setClientKey(e.target.value)}
                    />
                  </div>
                  <div className="setup-field-group" style={{ flex: 1 }}>
                    <label className="setup-field-label">Application Key (ptla_, optional)</label>
                    <input
                      className="setup-field-input"
                      type="password"
                      placeholder="ptla_..."
                      value={appKey}
                      onChange={(e) => setAppKey(e.target.value)}
                    />
                  </div>
                </div>

                <div className="setup-bridge-actions">
                  <button
                    type="button"
                    className="setup-btn-primary"
                    onClick={handleConnect}
                    disabled={busy || !clientKey.trim()}
                  >
                    {busy ? "Establishing Link..." : "Sync Panel Infrastructure"}
                  </button>
                  {connectMsg && (
                    <span
                      className="setup-connect-badge"
                      style={{ color: connectOk ? "var(--success)" : "var(--danger)" }}
                    >
                      {connectMsg}
                    </span>
                  )}
                </div>

                {accessPoints.length > 0 && (
                  <div className="setup-linked-list">
                    <span className="setup-section-subtitle">Connected Nodes & Panels</span>
                    {accessPoints.map((ap) => (
                      <div key={ap.id} className="setup-linked-item">
                        <span className="setup-linked-name">{ap.name}</span>
                        <span className="setup-linked-url">{ap.panelUrl}</span>
                        <button
                          type="button"
                          className="setup-btn-remove"
                          onClick={() => handleDeleteAp(ap.id)}
                        >
                          Unlink
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Hub Footer */}
        <div className="setup-hub-footer">
          <div className="setup-readiness-indicator">
            <span
              className="status-dot"
              style={{
                background:
                  selectedId || (runtimeMode === "native" && llmKey)
                    ? "var(--success)"
                    : "var(--accent)",
              }}
            />
            <span className="setup-readiness-label">
              {runtimeMode === "cli" && selectedId
                ? `Engine: ${selectedId.toUpperCase()} CLI`
                : runtimeMode === "native" && llmKey
                  ? `Engine: Built-in (${llmModel || "configured"})`
                  : "Engine: Select an option"}
            </span>
            <span className="setup-readiness-sep">•</span>
            <span className="setup-readiness-label">
              {accessPoints.length > 0
                ? `Bridge: ${accessPoints.length} Panel(s) Connected`
                : "Bridge: Pending setup"}
            </span>
          </div>

          <div className="setup-hub-actions">
            <button
              type="button"
              className="setup-btn-launch"
              onClick={handleFinish}
              disabled={busy}
            >
              Enter Coalesce &rarr;
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
