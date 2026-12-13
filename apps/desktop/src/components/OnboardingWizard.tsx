import { useEffect, useState } from "react";
import type { PteroAccessPoint, PteroServerSummary, AgentCliInfo } from "@coalesce/shared";
import { CoalesceMark } from "./Icons";
import {
  rescanAgents,
  currentAgent,
  agentModels,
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

type Props = { onDone: () => void; agentsOnly?: boolean };

export function OnboardingWizard({ onDone, agentsOnly = false }: Props) {
  const [activeTab, setActiveTab] = useState<"runtime" | "bridge">("runtime");
  const [busy, setBusy] = useState(false);

  // Runtime Mode: "cli" or "native"
  const [runtimeMode, setRuntimeMode] = useState<"cli" | "native">("cli");

  // Step 1: Agent CLI
  const [agents, setAgents] = useState<AgentCliInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detectMsg, setDetectMsg] = useState("");
  const [scanning, setScanning] = useState(false);
  const [modelChecks, setModelChecks] = useState<Record<string, { models?: string[]; error?: string }>>({});
  const [check, setCheck] = useState<CheckState>({ status: "idle", detail: "" });

  // Native Agent: LLM Provider config
  const [llmKey, setLlmKey] = useState("");
  const [llmModel, setLlmModel] = useState("");
  const [llmBaseUrl, setLlmBaseUrl] = useState("");

  // Step 2: Pterodactyl Bridge
  const [panelUrl, setPanelUrl] = useState("");
  const [clientKey, setClientKey] = useState("");
  const [appKey, setAppKey] = useState("");
  const [fetched, setFetched] = useState<PteroServerSummary[] | null>(null);
  const [connectMsg, setConnectMsg] = useState("");
  const [connectOk, setConnectOk] = useState<boolean | null>(null);
  const [accessPoints, setAccessPoints] = useState<PteroAccessPoint[]>([]);

  const refreshAgents = async () => {
    setScanning(true);
    setCheck({ status: "idle", detail: "" });
    setDetectMsg("Scanning host...");
    setModelChecks({});
    try {
      const list = await rescanAgents();
      setAgents(list);
      const installed = list.filter((a) => a.installed);
      setDetectMsg(installed.length ? installed.length + " runtime(s) detected" : "No external CLIs detected");
      if (!installed.length && !agentsOnly) setRuntimeMode("native");
      await Promise.all(installed.map(async (agent) => {
        try {
          const models = await agentModels(agent.id);
          setModelChecks((prev) => ({ ...prev, [agent.id]: { models } }));
        } catch (e) {
          setModelChecks((prev) => ({ ...prev, [agent.id]: { error: e instanceof Error ? e.message : String(e) } }));
        }
      }));
    } catch (e) {
      setDetectMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    void refreshAgents();
    currentAgent().then((cur) => setSelectedId(cur.id)).catch((e) => {
      setCheck({ status: "fail", detail: e instanceof Error ? e.message : String(e) });
    });
    if (!agentsOnly) listAccessPoints().then(setAccessPoints).catch(() => setAccessPoints([]));
  }, [agentsOnly]);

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
      setConnectMsg(
        appKeyRef && r.appKeyError
          ? `${r.servers.length} server(s) imported (app key failed: ${r.appKeyError})`
          : `${r.servers.length} server(s) imported via bridge`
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
      // offline
    }
  };

  const nativeReady = runtimeMode === "native" && Boolean(llmKey.trim() && llmModel.trim());
  const nativePartial = runtimeMode === "native" && Boolean(llmKey.trim() || llmModel.trim()) && !nativeReady;

  const handleFinish = async () => {
    if (nativePartial) {
      setCheck({ status: "fail", detail: "Enter both an API key and model identifier, or clear both to skip." });
      setActiveTab("runtime");
      return;
    }
    setBusy(true);
    if (nativeReady) {
      try {
        await providerConfig({
          provider: "openai-compatible",
          apiKey: llmKey.trim(),
          model: llmModel.trim(),
          baseUrl: llmBaseUrl.trim() || null,
        });
        await selectAgent(null);
      } catch {
        // non-fatal
      }
    }
    setBusy(false);
    onDone();
  };

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label={agentsOnly ? "Check agents" : "System Initialization"}>
      <div className="setup-hub-card anim-in">
        {/* Hub Header */}
        <div className="setup-hub-header">
          <div className="setup-hub-brand">
            <span className="setup-badge">COALESCE CORE</span>
            <h2 className="setup-hub-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <CoalesceMark size={20} />
              <span>{agentsOnly ? "Check agents" : "System Initialization"}</span>
            </h2>
            <p className="setup-hub-desc">
              {agentsOnly ? "Installed agents and their configured models." : "Connect autonomous runtime engines and Pterodactyl infrastructure."}
            </p>
          </div>
          {!agentsOnly && <div className="setup-nav-tabs">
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
          </div>}
        </div>

        {/* Hub Body */}
        <div className="setup-hub-body">
          {activeTab === "runtime" && (
            <div className="setup-section anim-in">
              {!agentsOnly && <div className="setup-mode-toggle">
                <button
                  type="button"
                  className={`setup-toggle-opt ${runtimeMode === "cli" ? "active" : ""}`}
                  onClick={() => {
                    setRuntimeMode("cli");
                    if (check.status === "fail") setCheck({ status: "idle", detail: "" });
                  }}
                >
                  External CLI Agent
                </button>
                <button
                  type="button"
                  className={`setup-toggle-opt ${runtimeMode === "native" ? "active" : ""}`}
                  onClick={() => {
                    setRuntimeMode("native");
                    if (check.status === "fail") setCheck({ status: "idle", detail: "" });
                  }}
                >
                  Coalesce
                </button>
              </div>}

              {agentsOnly || runtimeMode === "cli" ? (
                <div className="setup-runtime-pane">
                  <div className="setup-grid">
                    {agents.map((a) => (
                      <div
                        key={a.id}
                        className={`setup-runtime-card ${selectedId === a.id ? "selected" : ""} ${
                          !a.installed ? "disabled" : ""
                        }`}

                      >
                        <button type="button" className="setup-btn-ghost setup-card-top" disabled={!a.installed || !a.verified || busy || scanning} title={a.installed && !a.verified ? "Unsupported: launch flags not verified for this CLI" : undefined} onClick={() => void handleSelectAgent(a.id)} aria-pressed={selectedId === a.id}>
                          <span
                            className="status-dot"
                            style={{
                              background: a.installed ? "var(--success)" : "var(--border-strong)",
                              boxShadow: a.installed ? "0 0 8px var(--success)" : "none",
                            }}
                          />
                          <span className="setup-card-name">{a.name}</span>
                        </button>
                        <div className="setup-card-meta">
                          {a.installed ? (a.verified ? a.version || "Active" : "Unsupported") : "Not Found"}
                        </div>
                        {a.installed && (
                          <div aria-live="polite">
                            {modelChecks[a.id]?.error ? (
                              <p role="alert" style={{ color: "var(--danger)" }}>{modelChecks[a.id].error}</p>
                            ) : modelChecks[a.id]?.models && modelChecks[a.id].models!.length === 0 ? (
                              <p role="alert" style={{ color: "var(--danger)" }}>No configured models found for {a.name}.</p>
                            ) : modelChecks[a.id]?.models ? (
                              <details>
                                <summary>{modelChecks[a.id].models!.length} {a.id === "claude" || a.id === "codex" ? "public model(s), account access unverified" : "configured model(s)"}</summary>
                                <ul>{modelChecks[a.id].models!.map((model) => <li key={model}>{model}</li>)}</ul>
                              </details>
                            ) : <span>Loading configured models...</span>}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  <div className="setup-status-bar">
                    <span className="setup-status-text" role="status" aria-live="polite">
                      {check.detail || detectMsg}
                    </span>
                    <button
                      type="button"
                      className="setup-btn-ghost"
                      onClick={() => void refreshAgents()}
                      disabled={busy || scanning}
                    >
                      {scanning ? "Checking agents..." : "Rescan Host"}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="setup-native-pane">
                  <div className="setup-field-group">
                    <label className="setup-field-label" htmlFor="onboard-llm-key">OpenAI-Compatible API Key</label>
                    <input
                      id="onboard-llm-key"
                      className="setup-field-input"
                      type="password"
                      placeholder="sk-..."
                      value={llmKey}
                      onChange={(e) => {
                        setLlmKey(e.target.value);
                        if (check.status === "fail") setCheck({ status: "idle", detail: "" });
                      }}
                    />
                  </div>
                  <div className="setup-field-row">
                    <div className="setup-field-group" style={{ flex: 1 }}>
                      <label className="setup-field-label" htmlFor="onboard-llm-model">Model Identifier</label>
                      <input
                        id="onboard-llm-model"
                        className="setup-field-input"
                        placeholder="e.g. gpt-4o"
                        value={llmModel}
                        onChange={(e) => {
                          setLlmModel(e.target.value);
                          if (check.status === "fail") setCheck({ status: "idle", detail: "" });
                        }}
                      />
                    </div>
                    <div className="setup-field-group" style={{ flex: 1 }}>
                      <label className="setup-field-label" htmlFor="onboard-llm-base">Base URL (Optional)</label>
                      <input
                        id="onboard-llm-base"
                        className="setup-field-input"
                        placeholder="https://api.openai.com/v1"
                        value={llmBaseUrl}
                        onChange={(e) => setLlmBaseUrl(e.target.value)}
                      />
                    </div>
                  </div>
                  {check.status === "fail" && check.detail && (
                    <div className="setup-status-text" role="alert" style={{ color: "var(--danger)" }}>
                      {check.detail}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {!agentsOnly && activeTab === "bridge" && (
            <div className="setup-section anim-in">
              <div className="setup-bridge-form">
                <div className="setup-field-group">
                  <label className="setup-field-label" htmlFor="onboard-panel-url">Pterodactyl Panel Endpoint</label>
                  <input
                    id="onboard-panel-url"
                    className="setup-field-input"
                    placeholder="https://panel.example.com"
                    value={panelUrl}
                    onChange={(e) => setPanelUrl(e.target.value)}
                  />
                </div>
                <div className="setup-field-row">
                  <div className="setup-field-group" style={{ flex: 1 }}>
                    <label className="setup-field-label" htmlFor="onboard-client-key">Client API Key (ptlc_)</label>
                    <input
                      id="onboard-client-key"
                      className="setup-field-input"
                      type="password"
                      placeholder="ptlc_..."
                      value={clientKey}
                      onChange={(e) => setClientKey(e.target.value)}
                    />
                  </div>
                  <div className="setup-field-group" style={{ flex: 1 }}>
                    <label className="setup-field-label" htmlFor="onboard-app-key">Application API Key (ptla_, optional — imports all panel servers as admin)</label>
                    <input
                      id="onboard-app-key"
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
                  (runtimeMode === "cli" ? Boolean(selectedId) : nativeReady)
                    ? "var(--success)"
                    : nativePartial
                      ? "var(--danger)"
                      : "var(--accent)",
              }}
            />
            <span className="setup-readiness-label">
              {runtimeMode === "cli" && selectedId
                ? `Engine: ${selectedId.toUpperCase()} CLI`
                : nativeReady
                  ? `Engine: Coalesce (${llmModel.trim()})`
                  : nativePartial
                    ? "Engine: Key and model required"
                    : "Engine: Select an option"}
            </span>
            {!agentsOnly && <>
            <span className="setup-readiness-sep">•</span>
            <span className="setup-readiness-label">
              {accessPoints.length > 0
                ? `Bridge: ${accessPoints.length} Panel(s) Connected`
                : "Bridge: Pending setup"}
            </span>
            </>}
          </div>

          <div className="setup-hub-actions">
            <button
              type="button"
              className="setup-btn-launch"
              onClick={agentsOnly ? onDone : handleFinish}
              disabled={busy}
            >
              {agentsOnly ? "Close" : "Enter Coalesce →"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
