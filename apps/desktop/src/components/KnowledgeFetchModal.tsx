// Lazy-loaded modal prompting the operator to configure a low-cost worker
// harness/model when a knowledge-fetch or discovery-swarm request is detected.

import { useEffect, useState } from "react";
import type { KnowledgeOrchestratorConfig, KnowledgeOrchestratorStatus } from "@coalesce/shared";

const ALL_SHARDS = ["overview", "plugins", "configs", "economy", "items", "raids", "roadmap"];

export interface KnowledgeFetchModalProps {
  serverName: string;
  reason?: string;
  promptText?: string;
  detectedShards: string[];
  status: KnowledgeOrchestratorStatus;
  busy?: boolean;
  onSaveAndRun: (cfg: KnowledgeOrchestratorConfig, shards: string[]) => void | Promise<void>;
  onSendInChat?: () => void;
  onCancel: () => void;
}

export function KnowledgeFetchModal({
  serverName,
  reason,
  promptText,
  detectedShards,
  status,
  busy = false,
  onSaveAndRun,
  onSendInChat,
  onCancel,
}: KnowledgeFetchModalProps) {
  const readyHarnesses = status.harnesses.filter((h) => h.installed && h.verified && h.readiness === "ready");
  const topSuggestion = status.suggestions.find((s) => s.tier === "low-cost") ?? status.suggestions[0] ?? null;

  const [harnessId, setHarnessId] = useState<string>(
    status.config.harnessId ?? topSuggestion?.harnessId ?? readyHarnesses[0]?.id ?? ""
  );
  const [model, setModel] = useState<string>(
    status.config.model ??
      (topSuggestion && topSuggestion.harnessId === (status.config.harnessId ?? topSuggestion.harnessId)
        ? topSuggestion.model
        : (status.modelsByHarness[status.config.harnessId ?? readyHarnesses[0]?.id ?? ""]?.[0] ?? ""))
  );
  const [autoRoute, setAutoRoute] = useState<boolean>(status.config.autoRoute);
  const [shards, setShards] = useState<string[]>(detectedShards.length ? detectedShards : ALL_SHARDS);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel]);

  const availableModels = harnessId ? (status.modelsByHarness[harnessId] ?? []) : [];
  const lowCostSuggestions = status.suggestions.filter((s) => s.tier === "low-cost").slice(0, 6);
  const displaySuggestions = lowCostSuggestions.length > 0 ? lowCostSuggestions : status.suggestions.slice(0, 6);
  const canSubmit = Boolean(harnessId.trim() && model.trim() && shards.length > 0 && !busy);

  const toggleShard = (id: string) => {
    setShards((prev) => (prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id]));
  };

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Configure Knowledge Fetch Worker">
      <div className="setup-hub-card anim-in" style={{ maxWidth: 620 }}>
        <div className="setup-hub-header">
          <div className="setup-hub-brand">
            <span className="setup-badge">KNOWLEDGE ORCHESTRATOR</span>
            <h2 className="setup-hub-title">Configure Low-Cost Worker Model</h2>
            <p className="setup-hub-desc">
              {reason || "Knowledge fetch detected"} for <strong>{serverName}</strong>. Choose an inexpensive
              harness/model to run read-only discovery shards as candidate docs for review.
            </p>
          </div>
        </div>

        <div className="setup-hub-body" style={{ display: "flex", flexDirection: "column", gap: "var(--s-3)" }}>
          {promptText && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "var(--radius-sm)",
                background: "var(--bg-console)",
                border: "1px solid var(--border-subtle)",
                fontSize: "12px",
                color: "var(--text-muted)",
              }}
            >
              {promptText.length > 180 ? promptText.slice(0, 180) + "…" : promptText}
            </div>
          )}

          {displaySuggestions.length > 0 && (
            <div>
              <div className="setup-section-subtitle" style={{ marginBottom: 6 }}>
                Recommended Low-Cost Models
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {displaySuggestions.map((s) => {
                  const selected = harnessId === s.harnessId && model === s.model;
                  return (
                    <button
                      key={`${s.harnessId}:${s.model}`}
                      type="button"
                      className={selected ? "btn-primary" : "btn-secondary"}
                      title={s.reason}
                      onClick={() => {
                        setHarnessId(s.harnessId);
                        setModel(s.model);
                      }}
                    >
                      <span>{s.harnessName} · {s.model}</span>
                      {s.tier === "low-cost" && (
                        <span className="status-pill status-pill--violet" style={{ marginLeft: 6 }}>
                          low-cost
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="setup-field-row">
            <div className="setup-field-group" style={{ flex: 1 }}>
              <label className="setup-field-label" htmlFor="kf-harness">Harness</label>
              <select
                id="kf-harness"
                className="setup-field-input"
                value={harnessId}
                onChange={(e) => {
                  const next = e.target.value;
                  setHarnessId(next);
                  const list = status.modelsByHarness[next] ?? [];
                  setModel(list[0] ?? "");
                }}
              >
                <option value="">Select a harness</option>
                {readyHarnesses.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name} ({h.transport})
                  </option>
                ))}
              </select>
            </div>

            <div className="setup-field-group" style={{ flex: 1 }}>
              <label className="setup-field-label" htmlFor="kf-model">Model</label>
              {availableModels.length > 0 ? (
                <select
                  id="kf-model"
                  className="setup-field-input"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                >
                  <option value="">Select a model</option>
                  {model && !availableModels.includes(model) && (
                    <option value={model}>{model} (custom)</option>
                  )}
                  {availableModels.map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
              ) : (
                <input
                  id="kf-model"
                  className="setup-field-input"
                  type="text"
                  placeholder="e.g. gemini-2.5-flash-lite or gpt-4o-mini"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
              )}
            </div>
          </div>

          <div>
            <div className="setup-section-subtitle" style={{ marginBottom: 6 }}>
              Discovery Shards ({shards.length})
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {ALL_SHARDS.map((id) => (
                <label
                  key={id}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "13px", color: "var(--text-main)" }}
                >
                  <input
                    type="checkbox"
                    checked={shards.includes(id)}
                    onChange={() => toggleShard(id)}
                  />
                  <span>{id}</span>
                </label>
              ))}
            </div>
          </div>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: "13px", color: "var(--text-muted)" }}>
            <input
              type="checkbox"
              checked={autoRoute}
              onChange={(e) => setAutoRoute(e.target.checked)}
            />
            Auto-route future knowledge fetches with this worker
          </label>
        </div>

        <div className="setup-hub-footer">
          <div className="setup-hub-actions" style={{ gap: 8, width: "100%", justifyContent: "flex-end" }}>
            <button type="button" className="setup-btn-ghost" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
            {onSendInChat && (
              <button type="button" className="btn-secondary" disabled={busy} onClick={onSendInChat}>
                Continue in Current Chat
              </button>
            )}
            <button
              type="button"
              className="setup-btn-launch"
              disabled={!canSubmit}
              onClick={() => void onSaveAndRun({ harnessId: harnessId.trim(), model: model.trim(), autoRoute }, shards)}
            >
              {busy ? "Running…" : "Save & Run Knowledge Fetch"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
