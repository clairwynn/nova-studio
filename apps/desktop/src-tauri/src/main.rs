#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

struct MicrokernelProcess(Mutex<Option<Child>>);
struct CloseToTray(AtomicBool);

fn is_tcp_open(addr: &str, timeout_ms: u64) -> bool {
    TcpStream::connect_timeout(
        &addr.parse().expect("valid loopback addr"),
        Duration::from_millis(timeout_ms),
    )
    .is_ok()
}

fn is_kernel_listening() -> bool {
    is_tcp_open("127.0.0.1:8675", 120)
}

fn has_server_entry(dir: &PathBuf) -> bool {
    dir.join("apps").join("server").join("dist").join("index.js").exists()
}

fn find_runtime_root(app: &tauri::App) -> Option<(PathBuf, Option<PathBuf>)> {
    if let Ok(env_root) = std::env::var("NOVA_ROOT_DIR") {
        let p = PathBuf::from(env_root);
        if has_server_entry(&p) {
            return Some((p, None));
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        let mut cur = Some(cwd.as_path());
        for _ in 0..5 {
            if let Some(d) = cur {
                candidates.push(d.to_path_buf());
                cur = d.parent();
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..6 {
            if let Some(d) = cur {
                candidates.push(d.to_path_buf());
                cur = d.parent();
            }
        }
    }
    for dir in &candidates {
        if has_server_entry(dir) && dir.join("packages").exists() {
            return Some((dir.clone(), None));
        }
    }

    if let Ok(res_dir) = app.path().resource_dir() {
        let runtime = res_dir.join("runtime");
        if has_server_entry(&runtime) {
            let writable_data = std::env::var("LOCALAPPDATA")
                .map(|base| PathBuf::from(base).join("NovaStudio").join("data"))
                .ok()
                .or_else(|| app.path().app_local_data_dir().ok().map(|d| d.join("data")));
            return Some((runtime, writable_data));
        }
    }

    for dir in candidates {
        if has_server_entry(&dir) {
            return Some((dir, None));
        }
    }
    None
}

fn spawn_microkernel_if_needed(app: &tauri::App) -> Option<Child> {
    if is_kernel_listening() {
        return None;
    }
    let (root, data_dir) = find_runtime_root(app)?;
    let entry = root.join("apps").join("server").join("dist").join("index.js");
    let mut cmd = Command::new("node");
    cmd.arg(entry)
        .current_dir(&root)
        .env("NOVA_ROOT_DIR", &root)
        .env("NOVA_PORT", "8675");

    if let Some(data) = data_dir {
        cmd.env("NOVA_DATA_DIR", data);
    }

    if std::env::var("HTTP_PROXY").is_err()
        && std::env::var("HTTPS_PROXY").is_err()
        && is_tcp_open("127.0.0.1:7890", 80)
    {
        cmd.env("HTTP_PROXY", "http://127.0.0.1:7890")
            .env("HTTPS_PROXY", "http://127.0.0.1:7890")
            .env("ALL_PROXY", "http://127.0.0.1:7890")
            .env("NO_PROXY", "127.0.0.1,localhost");
    }

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn().ok()
}

fn wait_for_kernel_ready(max_wait: Duration) {
    let start = Instant::now();
    while start.elapsed() < max_wait {
        if is_kernel_listening() {
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn stop_microkernel(state: &MicrokernelProcess) {
    if let Ok(mut guard) = state.0.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn request_app_quit(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        let _ = win.emit("nova://request-quit", ());
    } else {
        if let Some(state) = app.try_state::<MicrokernelProcess>() {
            stop_microkernel(&state);
        }
        app.exit(0);
    }
}

#[tauri::command]
fn set_close_to_tray(enabled: bool, state: State<'_, CloseToTray>) {
    state.0.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
fn confirm_quit(app: AppHandle, state: State<'_, MicrokernelProcess>) {
    stop_microkernel(&state);
    app.exit(0);
}

fn main() {
    tauri::Builder::default()
        .manage(MicrokernelProcess(Mutex::new(None)))
        .manage(CloseToTray(AtomicBool::new(true)))
        .invoke_handler(tauri::generate_handler![set_close_to_tray, confirm_quit])
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let spawned = spawn_microkernel_if_needed(app);
            if let Some(child) = spawned {
                if let Some(state) = app.try_state::<MicrokernelProcess>() {
                    if let Ok(mut guard) = state.0.lock() {
                        *guard = Some(child);
                    }
                }
                wait_for_kernel_ready(Duration::from_secs(5));
            }

            let show_item = MenuItem::with_id(app, "show", "显示星枢 Nova Studio", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出星枢...", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("星枢 · Nova Studio")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => request_app_quit(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(win) = tray.app_handle().get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let tray_mode = window
                    .app_handle()
                    .try_state::<CloseToTray>()
                    .map(|s| s.0.load(Ordering::Relaxed))
                    .unwrap_or(true);
                if tray_mode {
                    let _ = window.hide();
                } else {
                    request_app_quit(window.app_handle());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build Nova Studio desktop shell")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app.try_state::<MicrokernelProcess>() {
                    stop_microkernel(&state);
                }
            }
        });
}
