#[cfg(windows)]
mod daemon_job;
/// macOS lifecycle twin of `daemon_job`: no Job Objects, no forced port reclaim.
#[cfg(target_os = "macos")]
#[path = "daemon_job_macos.rs"]
mod daemon_job;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::{Child, Command, Stdio};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::Manager;

struct DaemonState(Mutex<Option<Child>>);

/// Exit requests remain blocked until the cleanup worker finishes.
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);
static SHUTDOWN_COMPLETE: AtomicBool = AtomicBool::new(false);

// None permits exit; Some says whether this request must start cleanup.
fn shutdown_gate(started: &AtomicBool, complete: &AtomicBool) -> Option<bool> {
    if complete.load(Ordering::SeqCst) {
        None
    } else {
        Some(!started.swap(true, Ordering::SeqCst))
    }
}

/// Random per-app-run IPC credential. Passed to the daemon child through its
/// environment and to the webview through `get_ipc_token` — never a file, URL,
/// or committed config.
struct IpcToken(String);

/// CREATE_NO_WINDOW — hide the daemon terminal. Windows-only flag; other
/// platforms have no console window to hide in the first place.
#[cfg(windows)]
fn hide_window(cmd: &mut Command) {
    cmd.creation_flags(0x0800_0000);
}

#[cfg(not(windows))]
fn hide_window(_cmd: &mut Command) {}

/// Spawn the daemon child with its IPC credential and watchdog parent PID,
/// piped stdio (drained on background threads), and no console window on
/// Windows. `COALESCE_PARENT_PID` lets the daemon's watchdog poll this
/// desktop and self-terminate when it dies.
fn daemon_command(
    program: impl AsRef<std::ffi::OsStr>,
    args: &[&str],
    ipc_token: &str,
    parent_pid: &str,
) -> std::io::Result<Child> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .env("COALESCE_IPC_TOKEN", ipc_token)
        .env("COALESCE_PARENT_PID", parent_pid)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut cmd);
    cmd.spawn()
}

#[tauri::command]
fn ping(name: &str) -> String {
    format!("pong {name}")
}

/// Fixed loopback IPC port; overridable via env for parallel test runs.
fn ipc_port() -> u16 {
    std::env::var("COALESCE_IPC_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8787)
}

#[tauri::command]
fn get_ipc_token(token: tauri::State<IpcToken>) -> String {
    token.0.clone()
}

#[tauri::command]
fn get_ipc_port() -> u16 {
    ipc_port()
}

#[tauri::command]
async fn set_secret(key: String, secret: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        keyring::Entry::new("Coalesce", &key)
            .map_err(|e| e.to_string())?
            .set_password(&secret)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_secret(key: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        match keyring::Entry::new("Coalesce", &key)
            .map_err(|e| e.to_string())?
            .get_password()
        {
            Ok(s) => Ok(Some(s)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Drain a child pipe on a background thread. Piped stdout/stderr that nobody
/// reads fills the OS pipe buffer and deadlocks the daemon once it logs enough.
/// Lines go to the app log (a rotating file under the OS log dir in every build).
fn drain_pipe<R: Read + Send + 'static>(mut pipe: R) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    for line in String::from_utf8_lossy(&buf[..n]).lines() {
                        if !line.trim().is_empty() {
                            log::info!(target: "daemon", "{line}");
                        }
                    }
                }
            }
        }
    });
}

/// Delay before restart after `restarts` consecutive quick crashes: 1s doubling to 30s.
fn restart_backoff(restarts: u32) -> Duration {
    Duration::from_secs(1u64 << restarts.min(5)).min(Duration::from_secs(30))
}

/// Start the daemon child: installed apps run the bundled sidecar
/// (bundle.externalBin -> coalesce-daemon beside the app exe, .exe on Windows);
/// dev falls back to bun on the daemon source.
fn spawn_daemon(ipc_token: &str) -> Option<Child> {
    // A stale daemon from a previous run (orphaned child, replaced
    // install) still holding the IPC port would answer this webview
    // with 401s forever — reclaim the port before spawning ours.
    if let Err(e) = daemon_job::reclaim_ipc_port(ipc_port()) {
        log::warn!("ipc port reclaim failed: {e}");
    }
    let sidecar_name = if cfg!(windows) {
        "coalesce-daemon.exe"
    } else {
        "coalesce-daemon"
    };
    let sidecar = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join(sidecar_name)))
        .filter(|p| p.exists());
    // Daemon watchdog: the daemon polls this PID and self-terminates
    // when the desktop dies, so it can never orphan on the IPC port.
    let parent_pid = std::process::id().to_string();
    // bun resolves `run <path>` against the workspace root, not the cwd -
    // pass an absolute path so the daemon boots from any cwd. npm-global
    // installs ship a bun.cmd shim, not bun.exe - fall back to it too.
    let daemon_src = concat!(env!("CARGO_MANIFEST_DIR"), "/../../daemon/src/index.ts");
    let child = match &sidecar {
        Some(bin) => daemon_command(bin, &[], ipc_token, &parent_pid),
        None => daemon_command("bun", &["run", daemon_src], ipc_token, &parent_pid)
            .or_else(|_| daemon_command("bun.cmd", &["run", daemon_src], ipc_token, &parent_pid)),
    };
    match child {
        Ok(mut child) => {
            if let Some(out) = child.stdout.take() {
                drain_pipe(out);
            }
            if let Some(err) = child.stderr.take() {
                drain_pipe(err);
            }
            log::info!("daemon started (pid {})", child.id());
            Some(child)
        }
        Err(e) => {
            log::warn!("daemon spawn failed: {e}");
            None
        }
    }
}

/// Keep the daemon alive for the app's lifetime: restart it with backoff when
/// it exits unexpectedly. Shutdown takes the child out of the slot and sets
/// SHUTTING_DOWN, which ends this loop. The IPC token stays the same, so the
/// webview reconnects without re-authenticating.
fn supervise_daemon(handle: tauri::AppHandle, ipc_token: String) {
    let state = handle.state::<DaemonState>();
    let mut restarts: u32 = 0;
    loop {
        let started = Instant::now();
        {
            // Serialize reclaim/spawn/store with cleanup, only on workers.
            let mut slot = state.0.lock().unwrap();
            if SHUTTING_DOWN.load(Ordering::SeqCst) {
                return;
            }
            *slot = spawn_daemon(&ipc_token);
        }
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let mut slot = state.0.lock().unwrap();
            if SHUTTING_DOWN.load(Ordering::SeqCst) {
                return;
            }
            match slot.as_mut().map(|c| c.try_wait()) {
                Some(Ok(None)) => continue,
                Some(Ok(Some(status))) => log::warn!("daemon exited unexpectedly ({status}); restarting"),
                Some(Err(e)) => log::warn!("daemon status unknown ({e}); restarting"),
                None => {}
            }
            *slot = None;
            break;
        }
        if started.elapsed() > Duration::from_secs(60) {
            restarts = 0;
        }
        let until = Instant::now() + restart_backoff(restarts);
        restarts = restarts.saturating_add(1);
        while Instant::now() < until {
            if SHUTTING_DOWN.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    daemon_job::own_process_tree().expect("cannot own desktop process tree safely");
    let app = tauri::Builder::default()
        .manage(DaemonState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            ping,
            set_secret,
            get_secret,
            get_ipc_token,
            get_ipc_port
        ])
        .setup(|app| {
            // Launch and supervise the daemon child off the UI thread first so it
            // boots in parallel with log plugin and tray initialization.
            let ipc_token = uuid::Uuid::new_v4().to_string();
            app.manage(IpcToken(ipc_token.clone()));
            let handle = app.handle().clone();
            std::thread::spawn(move || supervise_daemon(handle, ipc_token));

            // Every build keeps a bounded log file (daemon output included) under
            // the OS log dir; release builds otherwise kept no diagnostics at all.
            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(log::LevelFilter::Info)
                    .max_file_size(5_000_000)
                    .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
                    .build(),
            )?;

            // Setup system tray
            let show = MenuItem::with_id(app, "show", "Show Coalesce", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit Coalesce", true, None::<&str>)?;

            let menu = Menu::with_items(app, &[&show, &quit])?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, id| match id.id.0.as_str() {
                    "quit" => app.exit(0),
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            w.show().ok();
                            w.set_focus().ok();
                        }
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = e
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            if w.is_visible().unwrap_or(false) {
                                w.hide().ok();
                            } else {
                                w.show().ok();
                                w.set_focus().ok();
                            }
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                window.app_handle().exit(0);
                api.prevent_close();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested { api, .. } = event {
            // Only completed cleanup permits exit; repeated Quit cannot bypass it.
            let Some(start_cleanup) = shutdown_gate(&SHUTTING_DOWN, &SHUTDOWN_COMPLETE) else {
                return;
            };
            api.prevent_exit();
            if !start_cleanup {
                return;
            }
            let handle = app_handle.clone();
            let token = app_handle.state::<IpcToken>().0.clone();
            let port: u16 = ipc_port();
            std::thread::spawn(move || {
                // Wait for in-flight startup off the UI thread before taking its child.
                let mut child = handle.state::<DaemonState>().0.lock().unwrap().take();
                if let Some(child) = child.as_mut() {
                    graceful_shutdown_worker(child, &token, port);
                }
                SHUTDOWN_COMPLETE.store(true, Ordering::SeqCst);
                handle.exit(0);
            });
        }
    });
}

/// Ask the daemon to exit via POST /shutdown (WAL checkpoint + clean close),
/// bounded by a 2s total deadline; kill is the fallback. Runs on a background
/// thread - the UI thread never waits on the child or the socket.
fn graceful_shutdown_worker(child: &mut Child, token: &str, port: u16) {
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut asked = false;
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return; // exited on its own (graceful or otherwise)
        }
        if !asked {
            let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
            if let Ok(mut stream) = TcpStream::connect_timeout(
                &addr,
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(100)),
            ) {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                if stream
                    .set_write_timeout(Some(remaining.min(Duration::from_millis(100))))
                    .is_err()
                {
                    continue;
                }
                // The token travels only in the Authorization header - never a log line.
                let req = format!(
                    "POST /shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                asked = stream.write_all(req.as_bytes()).is_ok();
                // The daemon may exit before flushing a response - ignore it entirely.
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let kill_deadline = Instant::now() + Duration::from_millis(500);
    while Instant::now() < kill_deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_backoff_doubles_then_caps() {
        let secs: Vec<u64> = (0..8).map(|n| restart_backoff(n).as_secs()).collect();
        assert_eq!(secs, vec![1, 2, 4, 8, 16, 30, 30, 30]);
        assert_eq!(restart_backoff(u32::MAX), Duration::from_secs(30));
    }

    #[test]
    fn repeated_quit_waits_for_cleanup() {
        let started = AtomicBool::new(false);
        let complete = AtomicBool::new(false);
        assert_eq!(shutdown_gate(&started, &complete), Some(true));
        for _ in 0..10 {
            assert_eq!(shutdown_gate(&started, &complete), Some(false));
        }
        complete.store(true, Ordering::SeqCst);
        assert_eq!(shutdown_gate(&started, &complete), None);
    }

    #[test]
    fn shutdown_child() {
        let Ok(mode) = std::env::var("COALESCE_SHUTDOWN_TEST") else {
            return;
        };
        if mode == "ignore" {
            loop {
                std::thread::sleep(Duration::from_secs(1));
            }
        }
        // Delayed listener proves startup connection failures are retried.
        std::thread::sleep(Duration::from_millis(300));
        let port = std::env::var("COALESCE_SHUTDOWN_TEST_PORT").unwrap();
        let listener = std::net::TcpListener::bind(format!("127.0.0.1:{port}")).unwrap();
        listener.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok((mut stream, _)) = listener.accept() {
                stream
                    .set_read_timeout(Some(Duration::from_secs(1)))
                    .unwrap();
                let mut request = String::new();
                stream.read_to_string(&mut request).unwrap();
                assert!(request.starts_with("POST /shutdown HTTP/1.1"));
                assert!(request.contains("Authorization: Bearer secret-token"));
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("shutdown request missing");
    }

    #[test]
    fn shutdown_retries_then_exits_gracefully_or_kills_within_deadline() {
        for mode in ["graceful", "ignore"] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            drop(listener);
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "tests::shutdown_child", "--nocapture"])
                .env("COALESCE_SHUTDOWN_TEST", mode)
                .env("COALESCE_SHUTDOWN_TEST_PORT", port.to_string())
                .spawn()
                .unwrap();
            let start = Instant::now();
            graceful_shutdown_worker(&mut child, "secret-token", port);
            assert!(start.elapsed() < Duration::from_secs(3));
            let status = child.try_wait().unwrap().expect("child still running");
            if mode == "graceful" {
                assert!(status.success());
            } else {
                assert!(!status.success());
            }
        }
    }
}
