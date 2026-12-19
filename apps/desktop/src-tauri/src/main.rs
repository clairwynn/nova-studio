#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WindowEvent};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

struct MicrokernelProcess(Mutex<Option<Child>>);

fn is_kernel_listening() -> bool {
    TcpStream::connect_timeout(
        &"127.0.0.1:8675".parse().expect("valid loopback addr"),
        Duration::from_millis(180),
    )
    .is_ok()
}

fn find_workspace_root() -> Option<PathBuf> {
    if let Ok(env_root) = std::env::var("NOVA_ROOT_DIR") {
        let p = PathBuf::from(env_root);
        if p.join("apps").join("server").join("dist").join("index.js").exists() {
            return Some(p);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.clone());
        if let Some(p1) = cwd.parent() {
            candidates.push(p1.to_path_buf());
            if let Some(p2) = p1.parent() {
                candidates.push(p2.to_path_buf());
                if let Some(p3) = p2.parent() {
                    candidates.push(p3.to_path_buf());
                }
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..6 {
            if let Some(dir) = cur {
                candidates.push(dir.to_path_buf());
                cur = dir.parent();
            }
        }
    }
    for dir in candidates {
        if dir.join("apps").join("server").join("dist").join("index.js").exists() {
            return Some(dir);
        }
    }
    None
}

fn spawn_microkernel_if_needed() -> Option<Child> {
    if is_kernel_listening() {
        return None;
    }
    let root = find_workspace_root()?;
    let entry = root.join("apps").join("server").join("dist").join("index.js");
    let mut cmd = Command::new("node");
    cmd.arg(entry)
        .current_dir(&root)
        .env("NOVA_ROOT_DIR", &root)
        .env("NOVA_PORT", "8675");

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn().ok()
}

fn stop_microkernel(state: &MicrokernelProcess) {
    if let Ok(mut guard) = state.0.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn main() {
    let spawned = spawn_microkernel_if_needed();

    tauri::Builder::default()
        .manage(MicrokernelProcess(Mutex::new(spawned)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "显示星枢 Nova Studio", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出星枢（停止本地内核）", true, None::<&str>)?;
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
                    "quit" => {
                        if let Some(state) = app.try_state::<MicrokernelProcess>() {
                            stop_microkernel(&state);
                        }
                        app.exit(0);
                    }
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
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Hide to system tray so active cloud jobs remain monitored
                api.prevent_close();
                let _ = window.hide();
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
