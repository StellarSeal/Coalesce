import { useEffect, useLayoutEffect, useRef, useState } from "react";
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
  providerCheck,
} from "../lib/ipc";

type CheckState = { status: "idle" | "checking" | "ok" | "fail"; detail: string };

/** Copy an error message to the clipboard. */
function CopyBtn({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="copy-btn"
      title="Copy error to clipboard"
      onClick={() => {
        navigator.clipboard.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1200);
          },
          () => {}
        );
      }}
    >
      {done ? "copied" : "copy"}
    </button>
  );
}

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

/** First-time setup: local agent CLI detection + Pterodactyl panel access points. */
export function OnboardingWizard({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);

  // Modal sizes to the ACTIVE pane (both panes stay mounted for the slide —
  // without this the card keeps the taller pane's height).
  const paneRefs = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const [viewportH, setViewportH] = useState<number | null>(null);
  useLayoutEffect(() => {
    const pane = step === 0 ? paneRefs[0].current : paneRefs[1].current;
    if (pane) setViewportH(pane.offsetHeight);
  });

  // Step 1: agent CLI (OpenCode / Claude Code / Codex / Crush / Goose)
  const [agents, setAgents] = useState<AgentCliInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detectMsg, setDetectMsg] = useState("");
  const [check, setCheck] = useState<CheckState>({ status: "idle", detail: "" });

  // Step 2: Pterodactyl
  const [panelUrl, setPanelUrl] = useState("");
  const [clientKey, setClientKey] = useState("");
  const [appKey, setAppKey] = useState("");
  const [fetched, setFetched] = useState<PteroServerSummary[] | null>(null);
  const [connectMsg, setConnectMsg] = useState("");
  const [connectOk, setConnectOk] = useState<boolean | null>(null);
  const [accessPoints, setAccessPoints] = useState<PteroAccessPoint[]>([]);

  // LLM provider (built-in agent): stored via providerConfig on finish.
  const [llmKey, setLlmKey] = useState("");
  const [llmModel, setLlmModel] = useState("");
  const [llmBaseUrl, setLlmBaseUrl] = useState("");
  const [llmMsg, setLlmMsg] = useState("");
  const refreshAgents = () => {
    setDetectMsg("Scanning machine…");
    detectAgents()
      .then((list) => {
        setAgents(list);
        const installed = list.filter((a) => a.installed);
        setSelectedId((prev) => prev ?? installed[0]?.id ?? null);
        setDetectMsg(
          installed.length > 0
            ? `${installed.length} agent(s) found on this machine`
            : "No agent CLIs found — install one, then Rescan"
        );
      })
      .catch((e) => setDetectMsg(e instanceof Error ? e.message : String(e)));
  };

  useEffect(() => {
    refreshAgents();
  }, []);

  useEffect(() => {
    if (step === 1) {
      listAccessPoints().then(setAccessPoints).catch(() => setAccessPoints([]));
      // stale errors from an earlier visit must not greet the user on entry
      setConnectMsg("");
      setConnectOk(null);
    }
  }, [step]);

  const handleSelectAgent = async () => {
    if (!selectedId) return;
    setBusy(true);
    setCheck({ status: "checking", detail: "" });
    try {
      await selectAgent(selectedId);
      setCheck({ status: "ok", detail: "Agent selected — turns will run through it" });
      setStep(1);
    } catch (e) {
      setCheck({ status: "fail", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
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
        `Connected — ${r.servers.length} server(s) imported` +
          (r.appKeyUsed ? " (application key: full panel list)" : "") +
          (r.clientKeyError ? ` — client list unavailable, using application key` : "") +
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

  const finish = async () => {
    // Store the LLM provider config if the user filled it (built-in agent path).
    // Failures don't block exit — the user can retry from the wizard next boot.
    if (llmKey.trim() && llmModel.trim()) {
      try {
        await providerConfig({
          provider: "openai-compatible",
          apiKey: llmKey.trim(),
          model: llmModel.trim(),
          baseUrl: llmBaseUrl.trim() || null,
        });
      } catch {
        // provider config failure is non-fatal — wizard still exits
      }
    }
    onDone();
  };

  return (
    <div className="modal-overlay">
      <div className="modal-card wizard-modal" style={{ width: step === 0 ? "520px" : "600px" }}>
        <div className="modal-header">
          <div className="modal-title">First-Time Setup</div>
        </div>

        <div className="wizard-steps">
          <span className={`wstep${step === 0 ? " active" : ""}`}>1 · Agent CLI</span>
          <span className="wstep-sep">→</span>
          <span className={`wstep${step === 1 ? " active" : ""}`}>2 · Pterodactyl Panel</span>
        </div>

        <div className="wizard-viewport" style={{ height: viewportH ?? undefined }}>
          <div
            className="wizard-track"
            style={{ transform: step === 0 ? "translateX(0)" : "translateX(-50%)" }}
          >
            <div className="wizard-pane" ref={paneRefs[0]}>
              <div className="wizard-body">
            <p className="wizard-hint">
              Coalesce drives an agent CLI already installed on this machine — it uses the agent's
              own provider keys and tool loop (no duplicate API setup). Pterodactyl access flows
              to the agent through the coalesce MCP bridge.
            </p>

            <div className="preset-grid">
              {agents.map((a, i) => (
                <div
                  key={a.id}
                  className={`preset-card${selectedId === a.id ? " selected" : ""}${
                    a.installed ? "" : " preset-missing"
                  } anim-in`}
                  style={{ animationDelay: `${i * 0.04}s` }}
                  onClick={() => a.installed && setSelectedId(a.id)}
                  title={a.path ?? "not found on PATH"}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      className="status-dot"
                      style={{
                        background: a.installed ? "var(--success)" : "var(--border-strong)",
                        animation: a.installed ? undefined : "none",
                      }}
                    />
                    <span style={{ fontWeight: 700, fontSize: "12px" }}>{a.name}</span>
                  </div>
                  <div style={{ fontSize: "10px", color: "var(--text-dim)" }}>
                    {a.installed ? a.version || "installed" : "not found"}
                  </div>
                </div>
              ))}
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
                {check.detail || detectMsg}
              </span>
              {check.status === "fail" && check.detail && <CopyBtn text={check.detail} />}
            </div>

            <div className="modal-actions">
              <button type="button" style={btnGhost} onClick={refreshAgents} disabled={busy}>
                Rescan
              </button>
              <button
                type="button"
                style={btnPrimary}
                onClick={handleSelectAgent}
                disabled={busy || !selectedId}
              >
                Select &amp; Continue
              </button>
              <button
                type="button"
                style={btnGhost}
                onClick={() => setStep(1)}
                disabled={busy}
                title="Continue without a CLI agent — the built-in agent handles turns via the configured LLM provider"
              >
                Skip — use built-in agent
              </button>
            </div>
              </div>
            </div>

            <div className="wizard-pane" ref={paneRefs[1]}>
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
                onCopy={(e) => e.preventDefault()}
                onCut={(e) => e.preventDefault()}
                onContextMenu={(e) => e.preventDefault()}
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
                onCopy={(e) => e.preventDefault()}
                onCut={(e) => e.preventDefault()}
                onContextMenu={(e) => e.preventDefault()}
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
                {!connectOk && <CopyBtn text={connectMsg} />}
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

            <div className="modal-form-group">
              <label className="modal-label">LLM Provider (built-in agent — skip if using a CLI agent)</label>
              <input
                className="modal-input"
                type="password"
                placeholder="API key (sk-...)"
                value={llmKey}
                onChange={(e) => setLlmKey(e.target.value)}
                onCopy={(e) => e.preventDefault()}
                onCut={(e) => e.preventDefault()}
                onContextMenu={(e) => e.preventDefault()}
              />
              <input
                className="modal-input"
                placeholder="Model (e.g. gpt-4o, seul:/china)"
                value={llmModel}
                onChange={(e) => setLlmModel(e.target.value)}
                style={{ marginTop: "6px" }}
              />
              <input
                className="modal-input"
                placeholder="Base URL (optional — OpenAI-compatible endpoint)"
                value={llmBaseUrl}
                onChange={(e) => setLlmBaseUrl(e.target.value)}
                style={{ marginTop: "6px" }}
              />
              {llmMsg && (
                <span style={{ fontSize: "11px", color: "var(--text-dim)", marginTop: "4px" }}>
                  {llmMsg}
                </span>
              )}
            </div>

            <div className="modal-actions">
              <button type="button" style={btnGhost} onClick={() => setStep(0)}>
                Back
              </button>
              <button type="button" style={btnPrimary} onClick={finish}>
                Finish
              </button>
            </div>
              </form>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
