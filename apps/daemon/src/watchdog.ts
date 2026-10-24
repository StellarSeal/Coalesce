// Parent watchdog: the daemon must never outlive the desktop app that owns it.
// The Tauri bootstrap passes its PID via COALESCE_PARENT_PID; we poll it because
// the kill-on-close job object is defense in depth, not the only line — an
// orphaned daemon holding the IPC port answers the next install's webview with
// 401s forever.

/** Poll `pid`; call `onDead` once when it exits. Returns a cancel function. */
export function watchParent(pid: number, onDead: () => void, intervalMs = 1000): () => void {
  const timer = setInterval(() => {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (e) {
      // ESRCH: gone. EPERM: exists but not ours to signal — still alive.
      alive = (e as NodeJS.ErrnoException).code === "EPERM";
    }
    if (!alive) {
      clearInterval(timer);
      onDead();
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
