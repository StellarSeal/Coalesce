import { useEffect, useState } from "react";
import { getContextSettings, saveContextSettings, type ContextSettings } from "../lib/ipc";
import { Modal } from "./ui";

export interface ClientPrefs {
  fontFamily: string;
  fontSize: number;
  accent: string;
  bg: string;
}

export const DEFAULT_PREFS: ClientPrefs = {
  fontFamily: "JetBrains Mono",
  fontSize: 13,
  accent: "#A17AFF",
  bg: "#0a0a0a",
};

const KEY = "coalesce.prefs";

export function loadPrefs(): ClientPrefs {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** Apply prefs as CSS custom properties — the stylesheet already reads these vars. */
export function applyPrefs(p: ClientPrefs) {
  const s = document.documentElement.style;
  s.setProperty("--font-mono", `"${p.fontFamily.replace(/"/g, "")}", ui-monospace, Consolas, monospace`);
  s.setProperty("--accent", p.accent);
  s.setProperty("--accent-muted", `${p.accent}26`);
  s.setProperty("--bg-app", p.bg);
  document.body.style.fontSize = `${p.fontSize}px`;
}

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
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getContextSettings().then(setCtx).catch(() => setError("Daemon offline — context settings unavailable"));
  }, []);

  // Live preview; Cancel reverts to the stored prefs.
  useEffect(() => applyPrefs(prefs), [prefs]);
  const cancel = () => {
    applyPrefs(loadPrefs());
    onClose();
  };

  const save = async () => {
    localStorage.setItem(KEY, JSON.stringify(prefs));
    if (ctx) {
      try {
        onContextSaved(await saveContextSettings(ctx));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    onClose();
  };

  const set = <K extends keyof ClientPrefs>(k: K, v: ClientPrefs[K]) => setPrefs((p) => ({ ...p, [k]: v }));

  return (
    <Modal title="Settings" onClose={cancel}>
      <div className="settings-section">Appearance</div>
      <label className="modal-form-group">
        <span className="modal-label">Font</span>
        <select className="modal-input" value={prefs.fontFamily} onChange={(e) => set("fontFamily", e.target.value)}>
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
          value={prefs.fontSize}
          onChange={(e) => set("fontSize", Number(e.target.value))}
        />
      </label>
      <div style={{ display: "flex", gap: "16px" }}>
        <label className="modal-form-group">
          <span className="modal-label">Accent</span>
          <input type="color" value={prefs.accent} onChange={(e) => set("accent", e.target.value)} />
        </label>
        <label className="modal-form-group">
          <span className="modal-label">Background</span>
          <input type="color" value={prefs.bg} onChange={(e) => set("bg", e.target.value)} />
        </label>
        <button className="btn" style={{ alignSelf: "flex-end" }} onClick={() => setPrefs(DEFAULT_PREFS)}>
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
              step={1024}
              value={ctx.limit}
              onChange={(e) => setCtx({ ...ctx, limit: Number(e.target.value) })}
            />
          </label>
          <label style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <input
              type="checkbox"
              checked={ctx.autoCompact}
              onChange={(e) => setCtx({ ...ctx, autoCompact: e.target.checked })}
            />
            <span>Auto-compact when context reaches {Math.round(ctx.threshold * 100)}%</span>
          </label>
          <input
            type="range"
            min={50}
            max={95}
            disabled={!ctx.autoCompact}
            value={Math.round(ctx.threshold * 100)}
            onChange={(e) => setCtx({ ...ctx, threshold: Number(e.target.value) / 100 })}
            aria-label="Auto-compact threshold"
          />
        </>
      ) : (
        <div style={{ color: "var(--text-dim)" }}>{error ?? "Loading…"}</div>
      )}

      {error && ctx && <div style={{ color: "var(--danger)" }}>{error}</div>}
      <div className="modal-actions">
        <button className="btn" onClick={cancel}>
          Cancel
        </button>
        <button className="btn primary" onClick={save}>
          Save
        </button>
      </div>
    </Modal>
  );
}
