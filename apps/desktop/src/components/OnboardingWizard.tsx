import { useEffect, useState } from "react";
import type { PteroAccessPoint, PteroServerSummary, AgentCliInfo, ServerProfile } from "@coalesce/shared";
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
  listServers,
  upsertServer,
  getSftpConfig,
  saveSftpConfig,
  panelSlug,
  providerConfig,
} from "../lib/ipc";

type CheckState = { status: "idle" | "checking" | "ok" | "fail"; detail: string };
type SetupStep = "runtime" | "bridge" | "sftp";

type Props = { onDone: () => void; agentsOnly?: boolean };

const STEPS: Array<{ id: SetupStep; index: string; label: string }> = [
  { id: "runtime", index: "01", label: "Harness & Models" },
  { id: "bridge", index: "02", label: "Pterodactyl API" },
  { id: "sftp", index: "03", label: "SFTP Credentials" },
];

export function OnboardingWizard({ onDone, agentsOnly = false }: Props) {
  const [step, setStep] = useState<SetupStep>("runtime");
  const [busy, setBusy] = useState(false);

  // Runtime Mode: "cli" or "native"
  const [runtimeMode, setRuntimeMode] = useState<"cli" | "native">("cli");

  // Step 1: Agent CLI & Model
  const [agents, setAgents] = useState<AgentCliInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedModel, setSelectedModel] = useState<string>("");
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
  const [servers, setServers] = useState<ServerProfile[]>([]);

  // Step 3: SFTP Credentials
  const [sftpServerUuid, setSftpServerUuid] = useState("");
  const [sftpHost, setSftpHost] = useState("");
  const [sftpPort, setSftpPort] = useState("2022");
  const [sftpUsername, setSftpUsername] = useState("");
  const [sftpPassword, setSftpPassword] = useState("");
  const [sftpReadOnly, setSftpReadOnly] = useState(true);
  const [sftpSaved, setSftpSaved] = useState(false);
  const [sftpMsg, setSftpMsg] = useState("");
  const [sftpOk, setSftpOk] = useState<boolean | null>(null);

  const loadSftpForServer = async (uuid: string) => {
    if (!uuid) return;
    try {
      const cfg = await getSftpConfig(uuid);
      if (cfg) {
        setSftpHost(cfg.host);
        setSftpPort(String(cfg.port));
        setSftpUsername(cfg.username);
        setSftpReadOnly(cfg.readOnly);
        setSftpSaved(Boolean(cfg.host.trim() && cfg.username.trim()));
      } else {
        setSftpHost("");
        setSftpPort("2022");
        setSftpUsername("");
        setSftpReadOnly(true);
        setSftpSaved(false);
      }
    } catch {
      setSftpSaved(false);
    }
  };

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
      await Promise.all(
        installed.map(async (agent) => {
          try {
            const models = await agentModels(agent.id);
            setModelChecks((prev) => ({ ...prev, [agent.id]: { models } }));
          } catch (e) {
            setModelChecks((prev) => ({ ...prev, [agent.id]: { error: e instanceof Error ? e.message : String(e) } }));
          }
        })
      );
    } catch (e) {
      setDetectMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    void refreshAgents();
    currentAgent()
      .then((cur) => {
        setSelectedId(cur.id);
        setSelectedModel(cur.model ?? "");
      })
      .catch((e) => {
        setCheck({ status: "fail", detail: e instanceof Error ? e.message : String(e) });
      });
    if (!agentsOnly) {
      listAccessPoints().then(setAccessPoints).catch(() => setAccessPoints([]));
      listServers()
        .then((srvs) => {
          setServers(srvs);
          if (srvs[0]) {
            setSftpServerUuid(srvs[0].uuid);
            void loadSftpForServer(srvs[0].uuid);
          }
        })
        .catch(() => setServers([]));
    }
  }, [agentsOnly]);

  const handleSelectAgent = async (id: string) => {
    setSelectedId(id);
    const knownModels = modelChecks[id]?.models;
    const nextModel = id === selectedId ? selectedModel : (knownModels?.[0] ?? "");
    if (id !== selectedId) setSelectedModel(nextModel);
    setBusy(true);
    setCheck({ status: "checking", detail: "Configuring runtime..." });
    try {
      await selectAgent(id, nextModel || undefined);
      setCheck({ status: "ok", detail: `Linked to ${id.toUpperCase()}` });
    } catch (e) {
      setCheck({ status: "fail", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleModelChange = async (model: string) => {
    setSelectedModel(model);
    if (!selectedId || !model.trim()) return;
    try {
      await selectAgent(selectedId, model.trim());
      setCheck({ status: "ok", detail: `Linked to ${selectedId.toUpperCase()} (${model.trim()})` });
    } catch (e) {
      setCheck({ status: "fail", detail: e instanceof Error ? e.message : String(e) });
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
      const [aps, srvs] = await Promise.all([
        listAccessPoints().catch(() => accessPoints),
        listServers().catch(() => servers),
      ]);
      setAccessPoints(aps);
      setServers(srvs);
      if (!sftpServerUuid && srvs[0]) {
        setSftpServerUuid(srvs[0].uuid);
        void loadSftpForServer(srvs[0].uuid);
      }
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

  const persistSftp = async (): Promise<boolean> => {
    if (!sftpServerUuid) {
      setSftpOk(false);
      setSftpMsg("Select a target server first.");
      return false;
    }
    if (!sftpHost.trim() || !sftpUsername.trim()) {
      setSftpOk(false);
      setSftpMsg("SFTP host/IP and username are required.");
      return false;
    }
    if (!sftpSaved && !sftpPassword) {
      setSftpOk(false);
      setSftpMsg("SFTP password is required.");
      return false;
    }
    setBusy(true);
    setSftpMsg("");
    setSftpOk(null);
    try {
      await saveSftpConfig(sftpServerUuid, {
        host: sftpHost.trim(),
        port: Number(sftpPort) || 2022,
        username: sftpUsername.trim(),
        password: sftpPassword || undefined,
        readOnly: sftpReadOnly,
      });
      setSftpPassword("");
      setSftpSaved(true);
      setSftpOk(true);
      setSftpMsg("SFTP credentials saved to OS credential vault.");
      return true;
    } catch (e) {
      setSftpOk(false);
      setSftpMsg(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const nativeReady = runtimeMode === "native" && Boolean(llmKey.trim() && llmModel.trim());
  const nativePartial = runtimeMode === "native" && Boolean(llmKey.trim() || llmModel.trim()) && !nativeReady;
  const cliReady = runtimeMode === "cli" && Boolean(selectedId && selectedModel.trim());
  const runtimeComplete = runtimeMode === "cli" ? cliReady : nativeReady;
  const bridgeComplete = accessPoints.length > 0 && servers.length > 0;
  const sftpHasUnsavedInput = Boolean(sftpServerUuid && sftpHost.trim() && sftpUsername.trim() && sftpPassword.length > 0);
  const sftpComplete = sftpSaved || sftpHasUnsavedInput;
  const allComplete = runtimeComplete && bridgeComplete && sftpComplete;

  const handleNextFromRuntime = async () => {
    if (nativePartial) {
      setCheck({ status: "fail", detail: "Enter both an API key and model identifier." });
      return;
    }
    if (!runtimeComplete) return;
    setBusy(true);
    try {
      if (nativeReady) {
        await providerConfig({
          provider: "openai-compatible",
          apiKey: llmKey.trim(),
          model: llmModel.trim(),
          baseUrl: llmBaseUrl.trim() || null,
        });
        await selectAgent(null);
      } else if (selectedId && selectedModel.trim()) {
        await selectAgent(selectedId, selectedModel.trim());
      }
      setStep("bridge");
    } catch (e) {
      setCheck({ status: "fail", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleFinish = async () => {
    if (!allComplete) return;
    if (!sftpSaved || sftpPassword.length > 0) {
      const ok = await persistSftp();
      if (!ok) return;
    }
    onDone();
  };

  const selectedModels = selectedId ? (modelChecks[selectedId]?.models ?? []) : [];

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
              {agentsOnly
                ? "Installed agents and their configured models."
                : "Complete all 3 steps: harness/model, Pterodactyl API, and SFTP credentials."}
            </p>
          </div>
          {!agentsOnly && (
            <div className="setup-step-progress" aria-label="Setup progress">
              {STEPS.map((s) => {
                const done =
                  (s.id === "runtime" && runtimeComplete) ||
                  (s.id === "bridge" && bridgeComplete) ||
                  (s.id === "sftp" && sftpComplete);
                const active = step === s.id;
                return (
                  <div
                    key={s.id}
                    className={`setup-step-pill ${active ? "active" : ""} ${done ? "done" : ""}`}
                    aria-current={active ? "step" : undefined}
                  >
                    <span className="setup-nav-index">{done ? "✓" : s.index}</span>
                    <span>{s.label}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Hub Body */}
        <div className="setup-hub-body">
          {(agentsOnly || step === "runtime") && (
            <div className="setup-section anim-in">
              {!agentsOnly && (
                <div className="setup-mode-toggle">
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
                </div>
              )}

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
                        <button
                          type="button"
                          className="setup-btn-ghost setup-card-top"
                          disabled={!a.installed || !a.verified || busy || scanning}
                          title={a.installed && !a.verified ? "Unsupported: launch flags not verified for this CLI" : undefined}
                          onClick={() => void handleSelectAgent(a.id)}
                          aria-pressed={selectedId === a.id}
                        >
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
                                <summary>
                                  {modelChecks[a.id].models!.length}{" "}
                                  {a.id === "claude" || a.id === "codex"
                                    ? "public model(s), account access unverified"
                                    : "configured model(s)"}
                                </summary>
                                <ul>{modelChecks[a.id].models!.map((model) => <li key={model}>{model}</li>)}</ul>
                              </details>
                            ) : (
                              <span>Loading configured models...</span>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  {!agentsOnly && selectedId && (
                    <div className="setup-field-group" style={{ marginTop: 12 }}>
                      <label className="setup-field-label" htmlFor="onboard-cli-model">
                        Model for {selectedId.toUpperCase()}
                      </label>
                      {selectedModels.length > 0 ? (
                        <select
                          id="onboard-cli-model"
                          className="setup-field-input"
                          value={selectedModel}
                          onChange={(e) => void handleModelChange(e.target.value)}
                        >
                          <option value="">Select a model</option>
                          {selectedModel && !selectedModels.includes(selectedModel) && (
                            <option value={selectedModel}>{selectedModel} (custom)</option>
                          )}
                          {selectedModels.map((m) => (
                            <option key={m} value={m}>{m}</option>
                          ))}
                        </select>
                      ) : (
                        <input
                          id="onboard-cli-model"
                          className="setup-field-input"
                          type="text"
                          placeholder="Enter model identifier (e.g. sonnet, gpt-5, deepseek-chat)"
                          value={selectedModel}
                          onChange={(e) => void handleModelChange(e.target.value)}
                        />
                      )}
                    </div>
                  )}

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

          {!agentsOnly && step === "bridge" && (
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
                    <label className="setup-field-label" htmlFor="onboard-app-key">
                      Application API Key (ptla_, optional — imports all panel servers as admin)
                    </label>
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
                    onClick={() => void handleConnect()}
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

                {fetched && fetched.length > 0 && (
                  <div className="setup-status-text" style={{ color: "var(--success)" }}>
                    Ready to configure SFTP for {fetched.length} imported server(s).
                  </div>
                )}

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
                          onClick={() => void handleDeleteAp(ap.id)}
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

          {!agentsOnly && step === "sftp" && (
            <div className="setup-section anim-in">
              <div className="setup-bridge-form">
                <div className="setup-field-group">
                  <label className="setup-field-label" htmlFor="onboard-sftp-server">Target Server</label>
                  <select
                    id="onboard-sftp-server"
                    className="setup-field-input"
                    value={sftpServerUuid}
                    onChange={(e) => {
                      const uuid = e.target.value;
                      setSftpServerUuid(uuid);
                      setSftpPassword("");
                      setSftpMsg("");
                      void loadSftpForServer(uuid);
                    }}
                  >
                    {servers.map((srv) => (
                      <option key={srv.uuid} value={srv.uuid}>
                        {srv.name} ({srv.uuid})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="setup-field-row">
                  <div className="setup-field-group" style={{ flex: 2 }}>
                    <label className="setup-field-label" htmlFor="onboard-sftp-host">SFTP Host / IP</label>
                    <input
                      id="onboard-sftp-host"
                      className="setup-field-input"
                      placeholder="sftp.node.example.com or 192.0.2.10"
                      value={sftpHost}
                      onChange={(e) => {
                        setSftpHost(e.target.value);
                        setSftpSaved(false);
                      }}
                    />
                  </div>
                  <div className="setup-field-group" style={{ flex: 1 }}>
                    <label className="setup-field-label" htmlFor="onboard-sftp-port">Port</label>
                    <input
                      id="onboard-sftp-port"
                      className="setup-field-input"
                      type="number"
                      placeholder="2022"
                      value={sftpPort}
                      onChange={(e) => {
                        setSftpPort(e.target.value);
                        setSftpSaved(false);
                      }}
                    />
                  </div>
                </div>
                <div className="setup-field-row">
                  <div className="setup-field-group" style={{ flex: 1 }}>
                    <label className="setup-field-label" htmlFor="onboard-sftp-user">Username</label>
                    <input
                      id="onboard-sftp-user"
                      className="setup-field-input"
                      placeholder="user.serverid"
                      value={sftpUsername}
                      onChange={(e) => {
                        setSftpUsername(e.target.value);
                        setSftpSaved(false);
                      }}
                    />
                  </div>
                  <div className="setup-field-group" style={{ flex: 1 }}>
                    <label className="setup-field-label" htmlFor="onboard-sftp-pass">Password</label>
                    <input
                      id="onboard-sftp-pass"
                      className="setup-field-input"
                      type="password"
                      placeholder={sftpSaved ? "Saved in OS vault (enter to replace)" : "Stored in OS credential vault"}
                      value={sftpPassword}
                      onChange={(e) => setSftpPassword(e.target.value)}
                    />
                  </div>
                </div>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: "var(--fs-label)" }}>
                  <input
                    type="checkbox"
                    checked={sftpReadOnly}
                    onChange={(e) => setSftpReadOnly(e.target.checked)}
                  />
                  Read-only mode (recommended default — blocks staged uploads)
                </label>

                <div className="setup-bridge-actions">
                  <button
                    type="button"
                    className="setup-btn-primary"
                    onClick={() => void persistSftp()}
                    disabled={busy || !sftpServerUuid || !sftpHost.trim() || !sftpUsername.trim() || (!sftpSaved && !sftpPassword)}
                  >
                    {busy ? "Saving..." : "Save SFTP Credentials"}
                  </button>
                  {sftpMsg && (
                    <span
                      className="setup-connect-badge"
                      style={{ color: sftpOk ? "var(--success)" : "var(--danger)" }}
                    >
                      {sftpMsg}
                    </span>
                  )}
                </div>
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
                background: runtimeComplete
                  ? "var(--success)"
                  : nativePartial
                    ? "var(--danger)"
                    : "var(--accent)",
              }}
            />
            <span className="setup-readiness-label">
              {runtimeMode === "cli" && selectedId
                ? `Engine: ${selectedId.toUpperCase()}${selectedModel ? ` (${selectedModel})` : " · model required"}`
                : nativeReady
                  ? `Engine: Coalesce (${llmModel.trim()})`
                  : nativePartial
                    ? "Engine: Key and model required"
                    : "Engine: Pending"}
            </span>
            {!agentsOnly && (
              <>
                <span className="setup-readiness-sep">•</span>
                <span className="setup-readiness-label">
                  {bridgeComplete ? `API: ${accessPoints.length} Panel(s)` : "API: Pending"}
                </span>
                <span className="setup-readiness-sep">•</span>
                <span className="setup-readiness-label">
                  {sftpComplete ? "SFTP: Ready" : "SFTP: Pending"}
                </span>
              </>
            )}
          </div>

          <div className="setup-hub-actions">
            {agentsOnly ? (
              <button type="button" className="setup-btn-launch" onClick={onDone} disabled={busy}>
                Close
              </button>
            ) : step === "runtime" ? (
              <button
                type="button"
                className="setup-btn-launch"
                onClick={() => void handleNextFromRuntime()}
                disabled={busy || !runtimeComplete}
              >
                Next: Pterodactyl API →
              </button>
            ) : step === "bridge" ? (
              <>
                <button
                  type="button"
                  className="setup-btn-ghost"
                  onClick={() => setStep("runtime")}
                  disabled={busy}
                >
                  ← Back
                </button>
                <button
                  type="button"
                  className="setup-btn-launch"
                  onClick={() => setStep("sftp")}
                  disabled={busy || !bridgeComplete}
                >
                  Next: SFTP Credentials →
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="setup-btn-ghost"
                  onClick={() => setStep("bridge")}
                  disabled={busy}
                >
                  ← Back
                </button>
                {allComplete ? (
                  <button
                    type="button"
                    className="setup-btn-launch"
                    onClick={() => void handleFinish()}
                    disabled={busy}
                  >
                    Finish
                  </button>
                ) : (
                  <span className="setup-status-text">
                    Complete SFTP IP, username, and password to finish setup
                  </span>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
