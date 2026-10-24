use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::Manager;

struct DaemonState(Mutex<Option<Child>>);

/// Set once graceful shutdown starts; a second ExitRequested is the final exit.
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

/// Random per-app-run IPC credential. Passed to the daemon child through its
/// environment and to the webview through `get_ipc_token` — never a file, URL,
/// or committed config.
struct IpcToken(String);

#[tauri::command]
fn ping(name: &str) -> String {
    format!("pong {name}")
}

#[tauri::command]
fn get_ipc_token(token: tauri::State<IpcToken>) -> String {
    token.0.clone()
}

#[tauri::command]
fn set_secret(key: String, secret: String) -> Result<(), String> {
    keyring::Entry::new("Coalesce", &key)
        .map_err(|e| e.to_string())?
        .set_password(&secret)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_secret(key: String) -> Result<Option<String>, String> {
    match keyring::Entry::new("Coalesce", &key)
        .map_err(|e| e.to_string())?
        .get_password()
    {
        Ok(s) => Ok(Some(s)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Drain a child pipe on a background thread. Piped stdout/stderr that nobody
/// reads fills the OS pipe buffer and deadlocks the daemon once it logs enough.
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(DaemonState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            ping,
            set_secret,
            get_secret,
            get_ipc_token
        ])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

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

            // Launch the daemon child. Installed apps run the bundled sidecar
            // (bundle.externalBin -> coalesce-daemon.exe beside the app exe);
            // dev falls back to bun on the daemon source.
            let ipc_token = uuid::Uuid::new_v4().to_string();
            app.manage(IpcToken(ipc_token.clone()));
            let sidecar = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|d| d.join("coalesce-daemon.exe")))
                .filter(|p| p.exists());
            // bun resolves `run <path>` against the workspace root, not the cwd -
            // pass an absolute path so the daemon boots from any cwd. npm-global
            // installs ship a bun.cmd shim, not bun.exe - fall back to it too.
            let daemon_src = concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../daemon/src/index.ts"
            );
            let child = match sidecar {
                Some(bin) => Command::new(bin)
                    .env("COALESCE_IPC_TOKEN", &ipc_token)
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .creation_flags(0x08000000) // CREATE_NO_WINDOW — hide daemon terminal
                    .spawn(),
                None => Command::new("bun")
                    .args(["run", daemon_src])
                    .env("COALESCE_IPC_TOKEN", &ipc_token)
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .creation_flags(0x08000000) // CREATE_NO_WINDOW
                    .spawn()
                    .or_else(|_| {
                        Command::new("bun.cmd")
                            .args(["run", daemon_src])
                            .env("COALESCE_IPC_TOKEN", &ipc_token)
                            .stdout(Stdio::piped())
                            .stderr(Stdio::piped())
                            .creation_flags(0x08000000) // CREATE_NO_WINDOW
                            .spawn()
                    }),
            };
            if let Ok(mut child) = child {
                if let Some(out) = child.stdout.take() {
                    drain_pipe(out);
                }
                if let Some(err) = child.stderr.take() {
                    drain_pipe(err);
                }
                *app.state::<DaemonState>().0.lock().unwrap() = Some(child);
            } else {
                log::warn!("daemon spawn failed: bun/bun.cmd not runnable on PATH");
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                window.hide().ok();
                api.prevent_close();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested { api, .. } = event {
            // Re-entry after the guard is set is the worker's own exit - allow it.
            if SHUTTING_DOWN.swap(true, Ordering::SeqCst) {
                return;
            }
            api.prevent_exit();
            let handle = app_handle.clone();
            let token = app_handle.state::<IpcToken>().0.clone();
            let port: u16 = std::env::var("COALESCE_IPC_PORT")
                .ok()
                .and_then(|p| p.parse().ok())
                .unwrap_or(8787);
            // Take the child under a short lock; never hold state guards in the worker.
            let mut child = app_handle.state::<DaemonState>().0.lock().unwrap().take();
            std::thread::spawn(move || {
                if let Some(child) = child.as_mut() {
                    graceful_shutdown_worker(child, &token, port);
                }
                handle.exit(0); // re-enters ExitRequested; guard set -> final exit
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
            asked = true;
            let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
            if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) {
                let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
                // The token travels only in the Authorization header - never a log line.
                let req = format!(
                    "POST /shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(req.as_bytes());
                // The daemon may exit before flushing a response - ignore it entirely.
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_request_is_wellformed_and_deadline_bounded() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // A child that ignores the shutdown request: the deadline must kill it.
        let mut child = Command::new("cmd")
            .args(["/c", "ping -n 10 127.0.0.1 > nul"])
            .spawn()
            .unwrap();
        let start = Instant::now();
        let req = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            String::from_utf8_lossy(&buf).to_string()
        });
        graceful_shutdown_worker(&mut child, "secret-token", port);
        let elapsed = start.elapsed();
        let req = req.join().unwrap();
        assert!(req.contains("POST /shutdown HTTP/1.1"));
        assert!(req.contains("Authorization: Bearer secret-token"));
        assert!(elapsed < Duration::from_secs(4)); // 2s deadline + kill margin
        assert!(child.try_wait().unwrap().is_some()); // fallback kill reaped
    }
}
