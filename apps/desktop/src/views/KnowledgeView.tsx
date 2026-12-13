// Knowledge Bank view: FTS5 search, status filters, document reader, claim review, and discovery swarm trigger.

import { lazy, Suspense, useEffect, useState } from "react";
import type {
  KnowledgeClaim,
  KnowledgeDocument,
  KnowledgeOrchestratorConfig,
  KnowledgeOrchestratorStatus,
  KnowledgeSearchHit,
  KnowledgeStatus,
  ServerProfile,
  SwarmAuditReport,
} from "@coalesce/shared";
import {
  approveSwarm,
  auditSwarm,
  getKnowledgeOrchestratorConfig,
  listKnowledgeClaims,
  listKnowledgeDocs,
  reviewKnowledgeClaim,
  runDiscoverySwarm,
  saveKnowledgeOrchestratorConfig,
  searchKnowledgeDocs,
  transitionKnowledgeDoc,
} from "../lib/ipc";

const KnowledgeFetchModal = lazy(() =>
  import("../components/KnowledgeFetchModal").then((m) => ({ default: m.KnowledgeFetchModal }))
);

const STATUS_TABS: ("all" | KnowledgeStatus)[] = ["all", "published", "reviewed", "candidate"];

export function KnowledgeView({
  server,
  initialDocs,
}: {
  server: ServerProfile | null;
  initialDocs?: KnowledgeDocument[];
}) {
  const [docs, setDocs] = useState<KnowledgeDocument[]>(initialDocs ?? []);
  const [statusTab, setStatusTab] = useState<"all" | KnowledgeStatus>("all");
  const [query, setQuery] = useState("");
  const [searchHits, setSearchHits] = useState<KnowledgeSearchHit[] | null>(null);
  const [selected, setSelected] = useState<KnowledgeDocument | null>(initialDocs?.[0] ?? null);
  const [claims, setClaims] = useState<KnowledgeClaim[]>([]);
  const [audit, setAudit] = useState<SwarmAuditReport | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [workerStatus, setWorkerStatus] = useState<KnowledgeOrchestratorStatus | null>(null);
  const [showWorkerModal, setShowWorkerModal] = useState(false);

  const loadDocs = async () => {
    if (!server) return;
    const rows = await listKnowledgeDocs(server.uuid, {
      status: statusTab === "all" ? undefined : statusTab,
    });
    setDocs(rows);
    if (selected && !rows.some((d) => d.id === selected.id)) {
      setSelected(rows[0] ?? null);
    } else if (!selected && rows[0]) {
      setSelected(rows[0]);
    }
  };

  useEffect(() => {
    if (initialDocs) return;
    void loadDocs().catch((e) => setMessage(String(e instanceof Error ? e.message : e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server?.uuid, statusTab]);

  useEffect(() => {
    if (initialDocs) return;
    void getKnowledgeOrchestratorConfig().then(setWorkerStatus).catch(() => {});
  }, [initialDocs]);

  useEffect(() => {
    if (!server || !selected) {
      setClaims([]);
      return;
    }
    void listKnowledgeClaims(server.uuid, selected.id)
      .then(setClaims)
      .catch(() => setClaims([]));
  }, [server, selected]);

  if (!server) {
    return (
      <div className="shell-view-scroll">
        <div className="empty-state">
          <div style={{ fontWeight: 600, color: "var(--text-main)" }}>Select a server</div>
          <div>Knowledge banks are isolated per server.</div>
        </div>
      </div>
    );
  }

  const handleSearch = async () => {
    if (!query.trim()) {
      setSearchHits(null);
      return;
    }
    try {
      const hits = await searchKnowledgeDocs(server.uuid, query, { includeCandidates: true });
      setSearchHits(hits);
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    }
  };

  const executeSwarm = async (cfg: KnowledgeOrchestratorConfig, shards?: string[]) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await runDiscoverySwarm(server.uuid, {
        shards,
        harnessId: cfg.harnessId,
        model: cfg.model,
      });
      setMessage(`Discovery swarm created ${res.createdDocIds.length} candidate docs.`);
      setStatusTab("candidate");
      await loadDocs();
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const handleOpenWorkerModal = async () => {
    setBusy(true);
    try {
      const fresh = await getKnowledgeOrchestratorConfig();
      setWorkerStatus(fresh);
      setShowWorkerModal(true);
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const handleSwarm = async () => {
    const cfg = workerStatus?.config;
    if (!cfg?.harnessId || !cfg?.model) {
      await handleOpenWorkerModal();
      return;
    }
    await executeSwarm(cfg);
  };

  const handleAudit = async () => {
    setBusy(true);
    try {
      const report = await auditSwarm(server.uuid);
      setAudit(report);
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const handlePromote = async (doc: KnowledgeDocument, next: KnowledgeStatus) => {
    try {
      const updated = await transitionKnowledgeDoc(server.uuid, doc.id, next);
      setSelected(updated);
      await loadDocs();
    } catch (e) {
      setMessage(String(e instanceof Error ? e.message : e));
    }
  };

  return (
    <div className="shell-view-scroll">
      <div className="shell-view-header">
        <div>
          <h1 className="shell-view-title">Knowledge Bank</h1>
          <p className="shell-view-subtitle">{server.name} · FTS5 search, provenance claims, and candidate review</p>
        </div>
        <div style={{ display: "flex", gap: "var(--s-2)", alignItems: "center", flexWrap: "wrap" }}>
          <span className="status-pill" title="Knowledge-fetch worker harness and model">
            {workerStatus?.config.harnessId && workerStatus.config.model
              ? `Worker: ${workerStatus.config.harnessId} · ${workerStatus.config.model}`
              : "Worker: Not configured"}
          </span>
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => void handleOpenWorkerModal()}>
            Configure
          </button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => void handleAudit()}>
            Audit candidates
          </button>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void handleSwarm()}>
            Run Discovery Swarm
          </button>
        </div>
      </div>

      {message && (
        <div className="surface-card" style={{ marginBottom: "var(--s-3)", color: "var(--accent-text)" }}>
          {message}
        </div>
      )}

      {audit && (
        <div className="surface-card" style={{ marginBottom: "var(--s-4)", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "var(--s-3)" }}>
          <div>
            <strong>Audit:</strong> {audit.passed ? "Passed" : "Blocked"} · {audit.docCount} docs · {audit.blockers.length} blockers · {audit.warnings.length} warnings
          </div>
          {audit.passed && audit.docIds.length > 0 && (
            <button
              type="button"
              className="btn-primary"
              onClick={async () => {
                await approveSwarm(server.uuid, audit.docIds, true);
                setAudit(null);
                await loadDocs();
              }}
            >
              Approve & Publish All
            </button>
          )}
        </div>
      )}

      <div style={{ display: "flex", gap: "var(--s-2)", alignItems: "center", flexWrap: "wrap", marginBottom: "var(--s-4)" }}>
        <input
          type="text"
          aria-label="Search knowledge bank"
          placeholder="Search knowledge (FTS5)..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleSearch();
          }}
          style={{
            minHeight: 32,
            minWidth: 240,
            padding: "0 10px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--border-strong)",
            background: "var(--bg-input)",
            color: "var(--text-main)",
          }}
        />
        <button type="button" className="btn-secondary" onClick={() => void handleSearch()}>
          Search
        </button>
        {STATUS_TABS.map((tab) => (
          <button
            key={tab}
            type="button"
            className={statusTab === tab ? "btn-secondary" : "btn-ghost"}
            onClick={() => {
              setStatusTab(tab);
              setSearchHits(null);
            }}
          >
            {tab}
          </button>
        ))}
      </div>

      {searchHits ? (
        <div className="surface-card">
          <div style={{ fontWeight: 600, marginBottom: "var(--s-2)" }}>Search results ({searchHits.length})</div>
          {searchHits.length === 0 ? (
            <div style={{ color: "var(--text-muted)" }}>No matching documents.</div>
          ) : (
            searchHits.map((hit) => (
              <div key={hit.docId} style={{ padding: "8px 0", borderBottom: "1px solid var(--border-subtle)" }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <strong>{hit.title}</strong>
                  <span className="status-pill status-pill--violet">{hit.status}</span>
                  <span style={{ color: "var(--text-dim)", fontSize: "12px" }}>{hit.path}</span>
                </div>
                <div style={{ color: "var(--text-muted)", fontSize: "13px", marginTop: 4 }}>{hit.snippet}</div>
              </div>
            ))
          )}
        </div>
      ) : docs.length === 0 ? (
        <div className="empty-state">
          <div style={{ fontWeight: 600, color: "var(--text-main)" }}>No knowledge documents</div>
          <div>Run a discovery swarm or propose documents through Coalesce MCP.</div>
        </div>
      ) : (
        <div className="view-split-docs">
          <div className="surface-card" style={{ padding: "var(--s-2)", display: "flex", flexDirection: "column", gap: 4 }}>
            {docs.map((doc) => (
              <button
                key={doc.id}
                type="button"
                className="shell-nav-item"
                title={doc.title}
                aria-current={selected?.id === doc.id ? "page" : undefined}
                onClick={() => setSelected(doc)}
              >
                <span className="shell-nav-label" style={{ whiteSpace: "normal", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden", lineHeight: 1.3, padding: "4px 0" }}>{doc.title}</span>
                <span className="status-pill">{doc.status}</span>
              </button>
            ))}
          </div>

          {selected && (
            <div className="surface-card" style={{ minWidth: 0 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "var(--s-3)", marginBottom: "var(--s-3)" }}>
                <div>
                  <h2 style={{ fontSize: "var(--fs-section)", fontWeight: 600 }}>{selected.title}</h2>
                  <div style={{ fontSize: "12px", color: "var(--text-dim)" }}>
                    <code className="identifier">{selected.path}</code> · {selected.scope} · {selected.classification}
                  </div>
                </div>
                <div style={{ display: "flex", gap: "var(--s-2)" }}>
                  {selected.status === "candidate" && (
                    <button type="button" className="btn-secondary" onClick={() => void handlePromote(selected, "reviewed")}>
                      Mark Reviewed
                    </button>
                  )}
                  {selected.status === "reviewed" && (
                    <button type="button" className="btn-primary" onClick={() => void handlePromote(selected, "published")}>
                      Publish
                    </button>
                  )}
                  {selected.status !== "archived" && (
                    <button type="button" className="btn-ghost" onClick={() => void handlePromote(selected, "archived")}>
                      Archive
                    </button>
                  )}
                </div>
              </div>

              <pre style={{ whiteSpace: "pre-wrap", background: "var(--bg-console)", padding: "var(--s-3)", borderRadius: "var(--radius-sm)", maxWidth: "100%", overflowX: "auto" }}>
                {selected.contentRedacted}
              </pre>

              {claims.length > 0 && (
                <div style={{ marginTop: "var(--s-4)" }}>
                  <div style={{ fontWeight: 600, marginBottom: "var(--s-2)" }}>Extracted Claims ({claims.length})</div>
                  {claims.map((claim) => (
                    <div
                      key={claim.id}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "var(--s-3)",
                        padding: "6px 0",
                        borderBottom: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <span className="status-pill status-pill--violet" style={{ marginRight: 8 }}>
                          {claim.tag}
                        </span>
                        <span>{claim.statement}</span>
                      </div>
                      <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                        <span className="status-pill">{claim.status}</span>
                        {claim.status !== "verified" && (
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={async () => {
                              await reviewKnowledgeClaim(server.uuid, claim.id, "verified");
                              setClaims(await listKnowledgeClaims(server.uuid, selected.id));
                            }}
                          >
                            Verify
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={async () => {
                            await reviewKnowledgeClaim(server.uuid, claim.id, "rejected");
                            setClaims(await listKnowledgeClaims(server.uuid, selected.id));
                          }}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {showWorkerModal && workerStatus && (
        <Suspense fallback={null}>
          <KnowledgeFetchModal
            serverName={server.name}
            detectedShards={["overview", "plugins", "configs", "economy", "items", "raids", "roadmap"]}
            status={workerStatus}
            busy={busy}
            onCancel={() => setShowWorkerModal(false)}
            onSaveAndRun={async (cfg, shards) => {
              try {
                const saved = await saveKnowledgeOrchestratorConfig(cfg);
                setWorkerStatus((prev) => (prev ? { ...prev, config: saved } : prev));
                setShowWorkerModal(false);
                await executeSwarm(saved, shards);
              } catch (e) {
                setMessage(String(e instanceof Error ? e.message : e));
              }
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
