use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::Manager;

struct DaemonState(Mutex<Option<Child>>);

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

            // Launch daemon child process if bun is available.
            // ponytail: spawns bun daemon from workspace relative path in dev mode
            let ipc_token = uuid::Uuid::new_v4().to_string();
            app.manage(IpcToken(ipc_token.clone()));
            if let Ok(child) = Command::new("bun")
                .args(["run", "../../apps/daemon/src/index.ts"])
                .env("COALESCE_IPC_TOKEN", &ipc_token)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
            {
                let mut child = child;
                if let Some(out) = child.stdout.take() {
                    drain_pipe(out);
                }
                if let Some(err) = child.stderr.take() {
                    drain_pipe(err);
                }
                *app.state::<DaemonState>().0.lock().unwrap() = Some(child);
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
        if let tauri::RunEvent::Exit = event {
            if let Some(mut child) = app_handle.state::<DaemonState>().0.lock().unwrap().take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    });
}
