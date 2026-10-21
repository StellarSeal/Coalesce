import { useState, useEffect } from "react";
import type { ServerProfile } from "@coalesce/shared";
import { readDoc, writeDoc } from "../lib/ipc";

interface DocsViewerModalProps {
  server: ServerProfile;
  docs: string[];
  onClose: () => void;
  onDocUpdated: () => void;
}

export function DocsViewerModal({ server, docs, onClose, onDocUpdated }: DocsViewerModalProps) {
  const [selectedDoc, setSelectedDoc] = useState<string>(docs[0] || "");
  const [content, setContent] = useState<string>("");
  const [isEditing, setIsEditing] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [newDocName, setNewDocName] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (selectedDoc) {
      setLoading(true);
      readDoc(server.uuid, selectedDoc)
        .then((text) => {
          setContent(text || "");
          setIsEditing(false);
        })
        .finally(() => setLoading(false));
    } else {
      setContent("");
    }
  }, [server.uuid, selectedDoc]);

  const handleSave = async () => {
    if (!selectedDoc) return;
    setLoading(true);
    try {
      await writeDoc(server.uuid, selectedDoc, content);
      setIsEditing(false);
      onDocUpdated();
    } finally {
      setLoading(false);
    }
  };

  const handleCreateNew = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDocName) return;
    setLoading(true);
    try {
      const name = await writeDoc(server.uuid, newDocName, "# New Note\n\n");
      setNewDocName("");
      setIsCreating(false);
      onDocUpdated();
      setSelectedDoc(name);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="modal-overlay">
      <div className="modal-card" style={{ width: "720px", height: "540px", maxHeight: "85vh" }}>
        <div className="modal-header">
          <div className="modal-title">Workspace Docs: {server.name}</div>
          <button onClick={onClose} style={{ color: "var(--text-dim)", fontSize: "16px" }}>
            ✕
          </button>
        </div>

        <div style={{ display: "flex", flex: 1, gap: "16px", overflow: "hidden" }}>
          {/* Docs file list sidebar */}
          <div
            style={{
              width: "200px",
              borderRight: "1px solid var(--border-subtle)",
              display: "flex",
              flexDirection: "column",
              gap: "4px",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "4px 8px",
              }}
            >
              <span className="modal-label">Files</span>
              <button
                onClick={() => setIsCreating(!isCreating)}
                style={{ color: "var(--accent)", fontSize: "11px" }}
              >
                + New
              </button>
            </div>

            {isCreating && (
              <form onSubmit={handleCreateNew} style={{ padding: "4px 8px" }}>
                <input
                  className="modal-input"
                  style={{ width: "100%", fontSize: "11px" }}
                  placeholder="note-name"
                  value={newDocName}
                  onChange={(e) => setNewDocName(e.target.value)}
                  autoFocus
                />
              </form>
            )}

            <div style={{ flex: 1, overflowY: "auto" }}>
              {docs.map((d) => (
                <div
                  key={d}
                  className={`sidebar-item ${selectedDoc === d ? "active" : ""}`}
                  style={{ padding: "6px 8px", fontSize: "12px" }}
                  onClick={() => setSelectedDoc(d)}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {d}
                  </span>
                </div>
              ))}
              {docs.length === 0 && (
                <div style={{ padding: "8px", color: "var(--text-dim)", fontSize: "11px" }}>
                  No docs found
                </div>
              )}
            </div>
          </div>

          {/* Doc Content Viewer / Editor */}
          <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "8px",
              }}
            >
              <span style={{ fontWeight: 600 }}>{selectedDoc || "Select a document"}</span>
              {selectedDoc && (
                <div style={{ display: "flex", gap: "8px" }}>
                  {isEditing ? (
                    <>
                      <button
                        onClick={() => setIsEditing(false)}
                        style={{ fontSize: "11px", color: "var(--text-dim)" }}
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleSave}
                        disabled={loading}
                        style={{
                          fontSize: "11px",
                          color: "var(--success)",
                          fontWeight: 600,
                        }}
                      >
                        Save
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => setIsEditing(true)}
                      style={{ fontSize: "11px", color: "var(--accent)" }}
                    >
                      Edit
                    </button>
                  )}
                </div>
              )}
            </div>

            <div style={{ flex: 1, overflowY: "auto", background: "var(--bg-input)", borderRadius: "4px", padding: "10px" }}>
              {loading ? (
                <div style={{ color: "var(--text-dim)" }}>Loading document...</div>
              ) : isEditing ? (
                <textarea
                  style={{
                    width: "100%",
                    height: "100%",
                    background: "transparent",
                    color: "var(--text-main)",
                    resize: "none",
                  }}
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                />
              ) : (
                <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: "12px" }}>
                  {content || (selectedDoc ? "(empty document)" : "No document selected.")}
                </pre>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
