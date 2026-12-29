import { useEffect, useState } from "react";
import { getContextSettings, saveContextSettings, type ContextSettings } from "../lib/ipc";
import { applyPrefs, DEFAULT_PREFS, loadPrefs, PREFS_KEY, type ClientPrefs } from "../lib/prefs";
import { Modal } from "./ui";

export { applyPrefs, DEFAULT_PREFS, loadPrefs, type ClientPrefs };

const FONTS = ["JetBrains Mono", "Cascadia Code", "Consolas", "Fira Code", "Segoe UI", "Inter", "system-ui"];

export function SettingsModal({
  onClose,
  onContextSaved,
}: {
  onClose: () => void;
  onContextSaved: (c: ContextSettings) => void;
}) {
  const [prefs, setPrefs] = useState<ClientPrefs>(loadPrefs);
  const [ctx, setCtx] = useState<ContextSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const invalidLimit = ctx !== null && (!Number.isInteger(ctx.limit) || ctx.limit < 4096 || ctx.limit > 2_000_000);

  useEffect(() => {
    getContextSettings().then(setCtx).catch(() => setError("Daemon offline — context settings unavailable"));
  }, []);

  // Live preview; Cancel reverts to the stored prefs.
  useEffect(() => applyPrefs(prefs), [prefs]);
  const cancel = () => {
    if (saving) return;
    applyPrefs(loadPrefs());
    onClose();
  };

  const save = async () => {
    if (saving || invalidLimit) return;
    setSaving(true);
    try {
      if (ctx) onContextSaved(await saveContextSettings(ctx));
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const set = <K extends keyof ClientPrefs>(k: K, v: ClientPrefs[K]) => setPrefs((p) => ({ ...p, [k]: v }));

  return (
    <Modal title="Settings" onClose={cancel}>
      <div className="settings-section">Appearance</div>
      <label className="modal-form-group">
        <span className="modal-label">Font</span>
        <select className="modal-input" disabled={saving} value={prefs.fontFamily} onChange={(e) => set("fontFamily", e.target.value)}>
          {FONTS.map((f) => (
            <option key={f}>{f}</option>
          ))}
        </select>
      </label>
      <label className="modal-form-group">
        <span className="modal-label">Font size · {prefs.fontSize}px</span>
        <input
          type="range"
          min={11}
          max={18}
          disabled={saving}
          value={prefs.fontSize}
          onChange={(e) => set("fontSize", Number(e.target.value))}
        />
      </label>
      <div style={{ display: "flex", gap: "16px" }}>
        <label className="modal-form-group">
          <span className="modal-label">Accent</span>
          <input type="color" disabled={saving} value={prefs.accent} onChange={(e) => set("accent", e.target.value)} />
        </label>
        <label className="modal-form-group">
          <span className="modal-label">Background</span>
          <input type="color" disabled={saving} value={prefs.bg} onChange={(e) => set("bg", e.target.value)} />
        </label>
        <button className="btn" disabled={saving} style={{ alignSelf: "flex-end" }} onClick={() => setPrefs(DEFAULT_PREFS)}>
          Reset
        </button>
      </div>

      <div className="settings-section">Context</div>
      {ctx ? (
        <>
          <label className="modal-form-group">
            <span className="modal-label">Context limit (tokens)</span>
            <input
              className="modal-input"
              type="number"
              min={4096}
              max={2000000}
              step={1}
              disabled={saving}
              aria-invalid={invalidLimit}
              aria-describedby={invalidLimit ? "settings-context-error" : undefined}
              value={ctx.limit || ""}
              onChange={(e) => setCtx({ ...ctx, limit: Number(e.target.value) })}
            />
          </label>
          {invalidLimit && (
            <div id="settings-context-error" role="alert" style={{ color: "var(--danger)" }}>
              Enter a whole number from 4,096 to 2,000,000 tokens.
            </div>
          )}
          <label style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <input
              type="checkbox"
              disabled={saving}
              checked={ctx.autoCompact}
              onChange={(e) => setCtx({ ...ctx, autoCompact: e.target.checked })}
            />
            <span>Auto-compact when context reaches {Math.round(ctx.threshold * 100)}%</span>
          </label>
          <input
            type="range"
            min={50}
            max={95}
            disabled={saving || !ctx.autoCompact}
            value={Math.round(ctx.threshold * 100)}
            onChange={(e) => setCtx({ ...ctx, threshold: Number(e.target.value) / 100 })}
            aria-label="Auto-compact threshold"
          />
        </>
      ) : (
        <div style={{ color: "var(--text-dim)" }}>{error ?? "Loading…"}</div>
      )}

      {error && ctx && !saving && <div role="alert" style={{ color: "var(--danger)" }}>{error}</div>}
      <div className="modal-actions">
        <button className="btn" disabled={saving} onClick={cancel}>
          Cancel
        </button>
        <button className="btn primary" disabled={saving || invalidLimit} onClick={save}>
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </Modal>
  );
}
