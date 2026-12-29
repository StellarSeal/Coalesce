import { useEffect, useRef, useState, type ReactNode } from "react";

/** Shared modal shell: Escape / backdrop click closes, focus lands inside. */
export function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  // Ref: callers pass inline closures; effect must run once (focus would jump per render).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const card = cardRef.current;
    const focusables = () =>
      [...(card?.querySelectorAll<HTMLElement>("input, textarea, select, button, [href]") ?? [])].filter(
        (el) => !(el as HTMLButtonElement).disabled
      );
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
      if (e.key !== "Tab") return;
      // Focus trap: Tab cycles inside the dialog.
      const f = focusables();
      if (f.length === 0) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    // Destructive dialogs start on Cancel so a repeated Enter is harmless.
    (card?.querySelector<HTMLElement>("[data-initial-focus]") ??
      card?.querySelector<HTMLElement>("input, textarea, select") ??
      card?.querySelector<HTMLElement>("button.primary") ??
      focusables()[0])?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      prev?.focus?.(); // restore focus to the opener
    };
  }, []);
  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && closeRef.current()}>
      <div
        ref={cardRef}
        className={`modal-card${wide ? " wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="modal-header">
          <span className="modal-title">{title}</span>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = "Delete",
  danger = true,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal title={title} onClose={onCancel}>
      <div style={{ color: "var(--text-muted)", overflowWrap: "anywhere" }}>{message}</div>
      <div className="modal-actions">
        <button className="btn" data-initial-focus={danger ? "" : undefined} onClick={onCancel}>
          Cancel
        </button>
        <button className={`btn primary${danger ? " danger" : ""}`} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}

export function PromptDialog({
  title,
  initial,
  maxLength = 100,
  onSubmit,
  onCancel,
}: {
  title: string;
  initial: string;
  maxLength?: number;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const v = value.trim();
  return (
    <Modal title={title} onClose={onCancel}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (v) onSubmit(v);
        }}
        style={{ display: "flex", flexDirection: "column", gap: "12px" }}
      >
        <input
          className="modal-input"
          value={value}
          maxLength={maxLength}
          onChange={(e) => setValue(e.target.value)}
          onFocus={(e) => e.target.select()}
        />
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!v}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

export interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
}

/** Floating right-click menu; closes on outside click, Escape, scroll or blur. */
export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onClose = () => closeRef.current();
    const close = (e: Event) => {
      if (e instanceof MouseEvent && ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    ref.current?.querySelector<HTMLElement>("button")?.focus();
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  // Keep the menu on-screen near the right/bottom edges.
  const left = Math.min(x, window.innerWidth - 180);
  const top = Math.min(y, window.innerHeight - items.length * 30 - 12);
  return (
    <div ref={ref} className="context-menu" role="menu" style={{ left, top }}>
      {items.map((it) => (
        <button
          key={it.label}
          role="menuitem"
          className={`context-menu-item${it.danger ? " danger" : ""}`}
          onClick={() => {
            onClose();
            it.onSelect();
          }}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

/** Non-blocking error/info toast replacing window.alert. */
export function Toast({ message, onClose }: { message: string; onClose: () => void }) {
  useEffect(() => {
    const t = setTimeout(onClose, 6000);
    return () => clearTimeout(t);
  }, [message, onClose]);
  return (
    <div className="toast" role="alert">
      <span>{message}</span>
      <button className="icon-btn" aria-label="Dismiss" onClick={onClose}>
        ✕
      </button>
    </div>
  );
}
