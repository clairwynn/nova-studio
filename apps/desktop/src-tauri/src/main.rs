#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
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

fn strip_win_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(s) = path.to_str() {
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                if rest.len() >= 2 && rest.as_bytes()[1] == b':' {
                    return PathBuf::from(rest);
                }
            }
        }
    }
    path
}

fn is_tcp_open(addr: &str, timeout_ms: u64) -> bool {
    TcpStream::connect_timeout(
        &addr.parse().expect("valid loopback addr"),
        Duration::from_millis(timeout_ms),
    )
    .is_ok()
}

fn is_nova_kernel_healthy() -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(
        &"127.0.0.1:8675".parse().expect("valid loopback addr"),
        Duration::from_millis(200),
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
    if stream
        .write_all(b"GET /api/core/health HTTP/1.1\r\nHost: 127.0.0.1:8675\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.contains("200 OK") && buf.contains("Nova Studio")
}

fn has_server_entry(dir: &PathBuf) -> bool {
    dir.join("apps").join("server").join("dist").join("index.js").exists()
}

fn resolve_writable_data_dir(app: &tauri::App) -> Option<PathBuf> {
    std::env::var("LOCALAPPDATA")
        .map(|base| PathBuf::from(base).join("NovaStudio").join("data"))
        .ok()
        .or_else(|| app.path().app_local_data_dir().ok().map(|d| d.join("data")))
        .map(strip_win_verbatim_prefix)
}

fn find_runtime_root(app: &tauri::App) -> Option<(PathBuf, Option<PathBuf>)> {
    if let Ok(env_root) = std::env::var("NOVA_ROOT_DIR") {
        let p = strip_win_verbatim_prefix(PathBuf::from(env_root));
        if has_server_entry(&p) {
            return Some((p, None));
        }
    }

    // In packaged release builds, prefer the bundled resource_dir/runtime first
    #[cfg(not(debug_assertions))]
    {
        if let Ok(res_dir) = app.path().resource_dir() {
            let runtime = strip_win_verbatim_prefix(res_dir.join("runtime"));
            if has_server_entry(&runtime) {
                return Some((runtime, resolve_writable_data_dir(app)));
            }
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        let mut cur = Some(cwd.as_path());
        for _ in 0..5 {
            if let Some(d) = cur {
                candidates.push(strip_win_verbatim_prefix(d.to_path_buf()));
                cur = d.parent();
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..6 {
            if let Some(d) = cur {
                candidates.push(strip_win_verbatim_prefix(d.to_path_buf()));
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
        let runtime = strip_win_verbatim_prefix(res_dir.join("runtime"));
        if has_server_entry(&runtime) {
            return Some((runtime, resolve_writable_data_dir(app)));
        }
    }

    for dir in candidates {
        if has_server_entry(&dir) {
            return Some((dir, None));
        }
    }
    None
}

fn has_any_proxy_env() -> bool {
    ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]
        .iter()
        .any(|k| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false))
}

fn spawn_microkernel_if_needed(app: &tauri::App) -> Option<Child> {
    if is_nova_kernel_healthy() {
        return None;
    }
    let (root, data_dir) = find_runtime_root(app)?;
    let entry = root.join("apps").join("server").join("dist").join("index.js");
    let mut cmd = Command::new("node");
    cmd.arg(entry)
        .current_dir(&root)
        .stdin(Stdio::piped())
        .env("NOVA_ROOT_DIR", &root)
        .env("NOVA_PORT", "8675")
        .env("NOVA_SHUTDOWN_ON_STDIN_EOF", "1");

    // Persist sidecar logs so startup failures are diagnosable under windows_subsystem = "windows"
    let log_dir = data_dir
        .as_ref()
        .and_then(|d| d.parent().map(|p| p.join("logs")))
        .unwrap_or_else(|| root.join("data").join("logs"));
    if fs::create_dir_all(&log_dir).is_ok() {
        if let Ok(log_file) = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(log_dir.join("kernel.log"))
        {
            if let Ok(err_file) = log_file.try_clone() {
                cmd.stdout(Stdio::from(log_file)).stderr(Stdio::from(err_file));
            }
        }
    }

    if let Some(data) = data_dir {
        cmd.env("NOVA_DATA_DIR", data);
    }

    let disable_auto_proxy = std::env::var("NOVA_DISABLE_AUTO_PROXY")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    if !disable_auto_proxy && !has_any_proxy_env() && is_tcp_open("127.0.0.1:7890", 80) {
        cmd.env("HTTP_PROXY", "http://127.0.0.1:7890")
            .env("HTTPS_PROXY", "http://127.0.0.1:7890")
            .env("ALL_PROXY", "http://127.0.0.1:7890")
            .env("NO_PROXY", "127.0.0.1,localhost,::1");
    }

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn().ok()
}

fn wait_for_kernel_ready(child: &mut Child, max_wait: Duration) {
    let start = Instant::now();
    while start.elapsed() < max_wait {
        if is_nova_kernel_healthy() {
            return;
        }
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn stop_microkernel(state: &MicrokernelProcess) {
    if let Ok(mut guard) = state.0.lock() {
        if let Some(mut child) = guard.take() {
            // Closing stdin signals the Node microkernel to close SSE/tunnels/DB and remove control-token.json.
            drop(child.stdin.take());
            let start = Instant::now();
            while start.elapsed() < Duration::from_millis(2500) {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) => thread::sleep(Duration::from_millis(50)),
                    Err(_) => break,
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn request_app_quit(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        focus_main_window(app);
        let _ = win.emit("nova://request-quit", ());
    } else {
        force_app_quit(app);
    }
}

fn force_app_quit(app: &AppHandle) {
    if let Some(state) = app.try_state::<MicrokernelProcess>() {
        stop_microkernel(&state);
    }
    app.exit(0);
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
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let mut spawned = spawn_microkernel_if_needed(app);
            if let Some(ref mut child) = spawned {
                wait_for_kernel_ready(child, Duration::from_secs(6));
            }
            if let Some(child) = spawned {
                if let Some(state) = app.try_state::<MicrokernelProcess>() {
                    if let Ok(mut guard) = state.0.lock() {
                        *guard = Some(child);
                    }
                }
            }

            let show_item = MenuItem::with_id(app, "show", "显示星枢 Nova Studio", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出星枢...", true, None::<&str>)?;
            let force_quit_item = MenuItem::with_id(app, "force_quit", "强制退出（跳过弹窗）", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item, &force_quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("星枢 · Nova Studio")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => focus_main_window(app),
                    "quit" => request_app_quit(app),
                    "force_quit" => force_app_quit(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        focus_main_window(tray.app_handle());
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
