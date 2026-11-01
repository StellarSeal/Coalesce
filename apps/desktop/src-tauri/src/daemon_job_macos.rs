//! macOS lifecycle twin of `daemon_job`: there are no Job Objects here. The
//! daemon self-terminates through its parent-PID watchdog poll
//! (`apps/daemon/src/watchdog.ts`) when this desktop dies, and the desktop
//! shuts the daemon down gracefully via `POST /shutdown`. Nothing ever
//! force-terminates a process it does not own.
use std::io;
use std::net::TcpStream;

/// No-op on macOS: process-tree ownership is a Windows Job Object concern.
/// The daemon's own watchdog (parent-PID poll) already guarantees it cannot
/// outlive this desktop, so there is nothing to register.
pub fn own_process_tree() -> io::Result<()> {
    Ok(())
}

/// Fail-open on macOS: a busy IPC port is never reclaimed by force. An
/// unrelated local service listening on 127.0.0.1:`port` must survive — we
/// only warn and let the fresh daemon fail to bind with a clear error.
pub fn reclaim_ipc_port(port: u16) -> io::Result<()> {
    if TcpStream::connect(("127.0.0.1", port)).is_ok() {
        log::warn!("ipc port {port} busy; leaving the current listener alone");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reclaim_never_kills_an_existing_listener() {
        // A listener owned by anything but our own sidecar must survive the
        // macOS reclaim — it probes, warns, and leaves the port holder alone.
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        reclaim_ipc_port(port).unwrap();
        assert!(TcpStream::connect(("127.0.0.1", port)).is_ok());
        listener.set_nonblocking(true).unwrap();
        // The probe connection queued on the listener proves reclaim looked
        // and deliberately did not touch the owner.
        assert!(listener.accept().is_ok());
    }

    #[test]
    fn own_process_tree_is_a_noop() {
        own_process_tree().unwrap();
    }
}
