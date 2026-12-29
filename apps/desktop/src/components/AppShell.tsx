import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ServerProfile } from "@coalesce/shared";
import { NAV_ITEMS, viewForAltDigit, type AppViewId } from "../lib/navigation";
import { CoalesceMark, NavIcon, StatusDot } from "./Icons";

const PRIMARY_ITEMS = NAV_ITEMS.filter((i) => i.group === "primary");
const OPS_ITEMS = NAV_ITEMS.filter((i) => i.group === "operations");
const FOOTER_ITEMS = NAV_ITEMS.filter((i) => i.group === "footer");

export interface AppShellProps {
  activeView: AppViewId;
  onSelectView: (view: AppViewId) => void;
  servers: ServerProfile[];
  activeServer: ServerProfile | null;
  onSelectServer: (server: ServerProfile) => void;
  daemonOnline: boolean;
  runningCount: number;
  pendingApprovalCount: number;
  onOpenSettings?: () => void;
  shortcutsDisabled?: boolean;
  inert?: boolean;
  children: ReactNode;
}

export function AppShell({
  activeView,
  onSelectView,
  servers,
  activeServer,
  onSelectServer,
  daemonOnline,
  runningCount,
  pendingApprovalCount,
  onOpenSettings,
  shortcutsDisabled = false,
  inert,
  children,
}: AppShellProps) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const paletteRef = useRef<HTMLDivElement | null>(null);

  const closePalette = () => {
    setPaletteOpen(false);
    const prev = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prev && typeof prev.focus === "function") {
      requestAnimationFrame(() => prev.focus());
    }
  };

  const openPalette = () => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPaletteOpen(true);
    setPaletteQuery("");
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (shortcutsDisabled || document.querySelector('.modal-card[aria-modal="true"]')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (paletteOpen) closePalette();
        else openPalette();
        return;
      }
      if (e.key === "Escape") {
        if (paletteOpen) {
          e.preventDefault();
          closePalette();
        } else if (drawerOpen) {
          e.preventDefault();
          setDrawerOpen(false);
        }
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const target = viewForAltDigit(e.key);
        if (target) {
          e.preventDefault();
          onSelectView(target);
          setDrawerOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paletteOpen, drawerOpen, shortcutsDisabled, onSelectView]);


  const filteredItems = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase();
    if (!q) return NAV_ITEMS;
    return NAV_ITEMS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.id.includes(q)
    );
  }, [paletteQuery]);

  const renderNavBtn = (item: (typeof NAV_ITEMS)[number]) => {
    const isActive = activeView === item.id;
    const badgeCount =
      item.id === "agent"
        ? pendingApprovalCount > 0
          ? pendingApprovalCount
          : runningCount > 0
            ? runningCount
            : 0
        : 0;
    return (
      <button
        key={item.id}
        type="button"
        className="shell-nav-item"
        aria-current={isActive ? "page" : undefined}
        title={`${item.label} (${item.shortcut})`}
        onClick={() => {
          onSelectView(item.id);
          setDrawerOpen(false);
        }}
      >
        <NavIcon name={item.icon} />
        <span className="shell-nav-label">{item.label}</span>
        {badgeCount > 0 && <span className="shell-nav-badge">{badgeCount}</span>}
      </button>
    );
  };

  return (
    <div className="shell-root" inert={inert} aria-hidden={inert}>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>

      <div className="shell-brand">
        <CoalesceMark size={22} />
        <span className="shell-brand-name">Coalesce</span>
      </div>

      <header className="shell-topbar">
        <div className="shell-topbar-left">
          <button
            type="button"
            className="shell-menu-toggle"
            aria-label="Toggle navigation menu"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            ☰
          </button>
          <select
            aria-label="Active server"
            className="shell-server-select"
            value={activeServer?.uuid ?? ""}
            onChange={(e) => {
              const found = servers.find((s) => s.uuid === e.target.value);
              if (found) onSelectServer(found);
            }}
          >
            {servers.length === 0 ? (
              <option value="">No servers configured</option>
            ) : (
              servers.map((s) => (
                <option key={s.uuid} value={s.uuid}>
                  {s.name}
                </option>
              ))
            )}
          </select>
          {activeServer?.environment && (
            <span className="status-pill status-pill--violet">{activeServer.environment}</span>
          )}
        </div>

        <div className="shell-topbar-right">
          <span className={`status-pill ${daemonOnline ? "status-pill--success" : "status-pill--danger"}`}>
            <StatusDot tone={daemonOnline ? "success" : "danger"} />
            {daemonOnline ? "Online" : "Offline"}
          </span>
          <button
            type="button"
            className="btn-ghost"
            aria-label="Open command search"
            onClick={openPalette}
          >
            <span>Jump</span>
            <span className="kbd-hint">Ctrl+K</span>
          </button>
          {onOpenSettings && (
            <button type="button" className="btn-ghost" onClick={onOpenSettings}>
              Settings
            </button>
          )}
        </div>
      </header>

      <nav
        aria-label="Primary navigation"
        className={`shell-rail${drawerOpen ? " shell-rail--open" : ""}`}
      >
        <div className="shell-nav-group">{PRIMARY_ITEMS.map(renderNavBtn)}</div>
        <div className="shell-nav-group">{OPS_ITEMS.map(renderNavBtn)}</div>
        <div className="shell-nav-footer">{FOOTER_ITEMS.map(renderNavBtn)}</div>
      </nav>

      <main id="main-content" className="shell-main" tabIndex={-1}>
        {children}
      </main>

      <footer className="shell-statusbar">
        <div className="shell-status-group">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <StatusDot tone={daemonOnline ? "success" : "danger"} />
            {daemonOnline ? "Daemon connected" : "Daemon disconnected"}
          </span>
          <span className="metric">{runningCount} running</span>
        </div>
        <div className="shell-status-group">
          <button
            type="button"
            className="shell-status-btn"
            onClick={() => onSelectView("agent")}
          >
            <StatusDot tone={pendingApprovalCount > 0 ? "warning" : "offline"} />
            <span className="metric">
              {pendingApprovalCount} {pendingApprovalCount === 1 ? "approval" : "approvals"}
            </span>
          </button>
        </div>
      </footer>

      {paletteOpen && (
        <div
          className="shell-palette-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Command palette"
          onClick={(e) => {
            if (e.target === e.currentTarget) closePalette();
          }}
        >
          <div
          ref={paletteRef}
          className="shell-palette"
          onKeyDown={(e) => {
            if (e.key !== "Tab" || !paletteRef.current) return;
            const focusables = Array.from(
              paletteRef.current.querySelectorAll<HTMLElement>(
                'input, button, [tabindex]:not([tabindex="-1"])'
              )
            ).filter((el) => !el.hasAttribute("disabled"));
            if (focusables.length === 0) return;
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (e.shiftKey && document.activeElement === first) {
              e.preventDefault();
              last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
              e.preventDefault();
              first.focus();
            }
          }}
        >
            <input
              type="text"
              className="shell-palette-input"
              placeholder="Jump to view..."
              autoFocus
              value={paletteQuery}
              onChange={(e) => setPaletteQuery(e.target.value)}
            />
            <div className="shell-palette-list">
              {filteredItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="shell-palette-item"
                  onClick={() => {
                    onSelectView(item.id);
                    closePalette();
                  }}
                >
                  <NavIcon name={item.icon} />
                  <span style={{ flex: 1 }}>
                    <div style={{ color: "var(--text-main)", fontWeight: 500 }}>{item.label}</div>
                    <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                      {item.description}
                    </div>
                  </span>
                  <span className="kbd-hint">{item.shortcut}</span>
                </button>
              ))}
              {filteredItems.length === 0 && (
                <div style={{ padding: "16px", color: "var(--text-muted)", textAlign: "center" }}>
                  No matching views
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
