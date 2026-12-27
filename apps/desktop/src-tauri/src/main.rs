#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod quit_authorization;
mod sidecar;

use quit_authorization::QuitAuthorization;
use sidecar::OwnedKernel;
use std::fs;
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::{thread, time::Duration};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

struct MicrokernelProcess(Mutex<Option<OwnedKernel>>);
struct CloseToTray(AtomicBool);

const TRAY_ID: &str = "nova-main";
const STARTING: &str = "星枢正在启动本机后端";

impl MicrokernelProcess {
    fn take(&self) -> Option<OwnedKernel> {
        self.0.lock().ok().and_then(|mut child| child.take())
    }

    fn is_running(&self) -> bool {
        self.0.lock().is_ok_and(|mut child| child.as_mut().is_some_and(OwnedKernel::is_running))
    }
}

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn destroy_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
        let _ = win.destroy();
    }
}

fn request_app_quit(app: &AppHandle) {
    if app.get_webview_window("main").is_none() || !app.state::<MicrokernelProcess>().is_running() {
        return;
    }
    let auth = app.state::<QuitAuthorization>();
    if let Ok(id) = auth.issue() {
        focus_main_window(app);
        let target = EventTarget::webview_window("main");
        if app.emit_to(target, "nova://request-quit", &id).is_err() {
            auth.cancel(&id);
        }
    }
}

fn interactive() -> bool {
    !std::env::var_os("NOVA_DESKTOP_NONINTERACTIVE").is_some_and(|v| v == "1")
}

fn show_or_check_startup(app: &AppHandle) {
    if app.get_webview_window("main").is_some() {
        focus_main_window(app);
    } else if interactive() && app.tray_by_id(TRAY_ID).is_some() {
        app.dialog().message("正在启动本机后端并加载插件。启动完成后会自动打开星枢窗口。")
            .title(STARTING)
            .show(|_| {});
    }
}

fn startup_failure(error: io::ErrorKind) -> &'static str {
    match error {
        io::ErrorKind::AddrInUse => "本机端口 8675 已被占用。请在确认占用程序后释放端口，再重新打开星枢。",
        io::ErrorKind::NotFound => "随包 Node 或后端文件未找到。请核对安装内容，再重新打开星枢。",
        io::ErrorKind::PermissionDenied => "星枢无法读取安装文件或写入本机数据。请核对目录权限，再重新打开星枢。",
        io::ErrorKind::InvalidData => "本机后端身份校验失败。请核对端口 8675 的占用情况，再重新打开星枢。",
        io::ErrorKind::TimedOut => "星枢未能在等待时间内确认本机后端。请查看本机日志，再重新打开星枢。",
        _ => "本机后端启动失败。请检查端口 8675 和本机应用日志，再重新打开星枢。",
    }
}

fn report_failure(app: &AppHandle, reason: &'static str) {
    eprintln!("{reason}");
    let log_dir = std::env::var_os("LOCALAPPDATA").map(|base| PathBuf::from(base).join("NovaStudio/logs"))
        .or_else(|| app.path().app_local_data_dir().ok().map(|dir| dir.join("logs")));
    if let Some(dir) = log_dir {
        if fs::create_dir_all(&dir).is_ok() {
            if let Ok(mut log) = fs::OpenOptions::new().create(true).append(true).open(dir.join("shell-error.log")) {
                let _ = writeln!(log, "{reason}");
            }
        }
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        destroy_main_window(&handle);
        if !interactive() {
            handle.exit(1);
            return;
        }
        let on_close = handle.clone();
        handle.dialog().message(reason).title("星枢 · Nova Studio").kind(MessageDialogKind::Error)
            .show(move |_| on_close.exit(1));
    });
}

fn create_startup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "显示星枢 Nova Studio", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出星枢...", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(STARTING)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_or_check_startup(app),
            "quit" => request_app_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event {
                show_or_check_startup(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn open_desktop(app: &AppHandle) -> tauri::Result<()> {
    let Some(config) = app.config().app.windows.iter().find(|config| config.label == "main") else {
        return Err(io::Error::other("缺少主窗口配置").into());
    };
    let window = WebviewWindowBuilder::from_config(app, config)?.build()?;
    window.show()?;
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some("星枢 · Nova Studio"));
    }
    let _ = window.set_focus();
    Ok(())
}

fn supervise_kernel(app: AppHandle) {
    let kernel = match OwnedKernel::start(&app) {
        Ok(kernel) => kernel,
        Err(error) => {
            report_failure(&app, startup_failure(error.kind()));
            return;
        }
    };
    let state = app.state::<MicrokernelProcess>();
    if let Ok(mut child) = state.0.lock() {
        *child = Some(kernel);
    } else {
        report_failure(&app, "无法监管本机后端。请重新打开星枢。");
        return;
    }

    let handle = app.clone();
    if app.run_on_main_thread(move || {
        if !handle.state::<MicrokernelProcess>().is_running() {
            return; // The supervisor will report the child exit.
        }
        if open_desktop(&handle).is_err() {
            let owned = handle.state::<MicrokernelProcess>().take();
            tauri::async_runtime::spawn_blocking(move || drop(owned));
            report_failure(&handle, "桌面窗口启动失败。请核对应用文件和 WebView2 Runtime，再重新打开星枢。");
        }
    }).is_err() {
        drop(state.take());
        return;
    }

    loop {
        thread::sleep(Duration::from_millis(125));
        let mut child = match state.0.lock() {
            Ok(child) => child,
            Err(_) => return,
        };
        match child.as_mut() {
            Some(owned) => {
                if owned.is_running() {
                    continue;
                }
            }
            None => return, // Explicit quit took ownership before signalling EOF.
        }
        let stopped = child.take();
        drop(child);
        report_failure(&app, "本机后端已退出，桌面操作已关闭。请查看本机应用日志，再重新打开星枢。");
        drop(stopped);
        return;
    }
}

#[tauri::command]
fn set_close_to_tray(enabled: bool, state: State<'_, CloseToTray>) {
    state.0.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
fn validate_quit_request(
    request_id: String, window: tauri::WebviewWindow, state: State<'_, MicrokernelProcess>,
    auth: State<'_, QuitAuthorization>,
) -> bool {
    window.label() == "main" && state.is_running() && auth.is_pending(&request_id)
}

#[tauri::command]
fn cancel_quit(request_id: String, window: tauri::WebviewWindow, auth: State<'_, QuitAuthorization>) {
    if window.label() == "main" {
        auth.cancel(&request_id);
    }
}

#[tauri::command]
async fn confirm_quit(
    request_id: String, window: tauri::WebviewWindow, state: State<'_, MicrokernelProcess>,
    auth: State<'_, QuitAuthorization>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主窗口可以确认退出".into());
    }
    let owned = {
        let mut child = state.0.lock().map_err(|_| "暂时无法确认本机后端".to_owned())?;
        if !child.as_mut().is_some_and(OwnedKernel::is_running) {
            return Err("本机后端已退出，请重新打开星枢".into());
        }
        auth.consume(&request_id).map_err(str::to_owned)?;
        child.take()
    };
    let app = window.app_handle().clone();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || destroy_main_window(&handle));
    let _ = tauri::async_runtime::spawn_blocking(move || drop(owned)).await;
    app.exit(0);
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .manage(MicrokernelProcess(Mutex::new(None)))
        .manage(CloseToTray(AtomicBool::new(true)))
        .manage(QuitAuthorization::default())
        .invoke_handler(tauri::generate_handler![set_close_to_tray, confirm_quit, cancel_quit, validate_quit_request])
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_or_check_startup(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let handle = app.handle().clone();
            if create_startup_tray(&handle).is_err() {
                report_failure(&handle, "星枢无法打开本机托盘。请检查桌面环境，再重新打开星枢。");
                return Ok(());
            }
            if thread::Builder::new().name("nova-kernel-supervisor".into())
                .spawn(move || supervise_kernel(handle)).is_err()
            {
                report_failure(app.handle(), "无法启动本机后端监控。请重新打开星枢。");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let tray_mode = window.app_handle().state::<CloseToTray>().0.load(Ordering::Relaxed);
                if tray_mode {
                    let _ = window.hide();
                } else {
                    request_app_quit(window.app_handle());
                }
            }
        })
        .build(tauri::generate_context!());
    let Ok(app) = app else {
        eprintln!("星枢桌面组件初始化失败。请核对安装内容和 WebView2 Runtime，再重新打开星枢。");
        std::process::exit(1);
    };
    app.run(|app, event| match event {
        tauri::RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
        tauri::RunEvent::Exit => drop(app.state::<MicrokernelProcess>().take()),
        _ => {}
    });
}
