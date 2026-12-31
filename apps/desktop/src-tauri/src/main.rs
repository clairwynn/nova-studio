#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod desktop_window;
mod kernel_health;
mod kernel_log;
mod placement;
mod quit_authorization;
mod sidecar;
mod splash;
mod startup_watch;
mod tray;

use quit_authorization::QuitAuthorization;
use sidecar::{OwnedKernel, StartupPhase};
use startup_watch::FirstPaint;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::{thread, time::{Duration, Instant}};
use tray::create_startup_tray;
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

struct MicrokernelProcess(Mutex<Option<OwnedKernel>>);
struct CloseToTray(AtomicBool);

const TRAY_ID: &str = "stelaxis-main";
const STARTING: &str = "Stelaxis 3.1 候选版正在启动本机后端";

fn profile_dir(app: &AppHandle) -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from).filter(|path| path.is_absolute())
        .map(|base| base.join(&app.config().identifier))
        .or_else(|| app.path().app_local_data_dir().ok())
}

impl MicrokernelProcess {
    fn take(&self) -> Option<OwnedKernel> {
        self.0.lock().ok().and_then(|mut child| child.take())
    }

    fn is_running(&self) -> bool {
        self.0.lock().is_ok_and(|mut child| child.as_mut().is_some_and(OwnedKernel::is_running))
    }
}

fn focus_main_window(app: &AppHandle) {
    if !interactive() || !app.state::<FirstPaint>().visible() { return; }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn destroy_main_window(app: &AppHandle) -> Option<std::sync::mpsc::Receiver<()>> {
    let saved = if interactive() { placement::persist(app) } else { None };
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
        let _ = win.destroy();
    }
    saved
}

fn request_app_quit(app: &AppHandle) {
    if !app.state::<FirstPaint>().visible() || !app.state::<MicrokernelProcess>().is_running() {
        return;
    }
    let auth = app.state::<QuitAuthorization>();
    if let Ok(id) = auth.issue() {
        focus_main_window(app);
        let target = EventTarget::webview_window("main");
        if app.emit_to(target, "stelaxis://request-quit", &id).is_err() {
            auth.cancel(&id);
        }
    }
}

fn interactive() -> bool {
    !std::env::var_os("STELAXIS_DESKTOP_NONINTERACTIVE").is_some_and(|v| v == "1")
}

fn show_or_check_startup(app: &AppHandle) {
    if app.state::<FirstPaint>().visible() {
        focus_main_window(app);
    } else if interactive() {
        splash::focus(app);
    }
}

fn report_failure(app: &AppHandle, reason: &'static str) {
    if !app.state::<FirstPaint>().claim_report() { return; }
    eprintln!("{reason}");
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        splash::dismiss(&handle, false);
        let _ = destroy_main_window(&handle);
        if !interactive() {
            handle.exit(1);
            return;
        }
        let on_close = handle.clone();
        handle.dialog().message(reason).title("Stelaxis 3.1 Candidate").kind(MessageDialogKind::Error)
            .show(move |_| on_close.exit(1));
    });
    let log_dir = profile_dir(app).map(|dir| dir.join("logs"));
    if let Some(dir) = log_dir {
        tauri::async_runtime::spawn_blocking(move || {
            if let Ok(log) = kernel_log::KernelLog::open(dir.join("shell-error.log")) {
                log.record("error", reason);
            }
        });
    }
}

fn supervise_kernel(app: AppHandle) {
    let mut child = None;
    let port = match OwnedKernel::start(&app, &mut child, |phase| {
        splash::phase(&app, match phase {
            StartupPhase::Launching => "正在启动本机后端并加载插件",
            StartupPhase::Verifying => "正在核对本机后端身份",
        });
    }) {
        Ok(port) => port,
        Err(error) => {
            report_failure(&app, desktop_window::startup_failure(error.kind()));
            drop(child);
            return;
        }
    };
    splash::phase(&app, "正在打开工作台");
    let state = app.state::<MicrokernelProcess>();
    let mut owned = child;
    if let Ok(mut child) = state.0.lock() {
        *child = owned.take();
    } else {
        report_failure(&app, "无法监管本机后端。请重新打开 Stelaxis。");
        return;
    }

    let requested = Instant::now();
    let handle = app.clone();
    if app.run_on_main_thread(move || {
        if !handle.state::<MicrokernelProcess>().is_running() {
            return; // The supervisor will report the child exit.
        }
        if desktop_window::open(&handle, port).is_err() && handle.state::<FirstPaint>().fail_open() {
            desktop_window::fail(&handle, "桌面窗口启动失败。请核对应用文件和 WebView2 Runtime，再重新打开 Stelaxis。");
        }
    }).is_err() {
        drop(state.take());
        return;
    }

    let paint = app.state::<FirstPaint>();
    loop {
        thread::sleep(Duration::from_millis(125));
        let mut child = match state.0.lock() {
            Ok(child) => child,
            Err(_) => return,
        };
        match child.as_mut() {
            Some(owned) => {
                if owned.is_running() {
                    if !interactive() { continue; }
                    let Some(reason) = paint.timeout(requested, Instant::now()) else { continue; };
                    let stopped = child.take();
                    drop(child);
                    report_failure(&app, reason);
                    drop(stopped);
                    return;
                }
            }
            None => return, // Explicit quit took ownership before signalling EOF.
        }
        let stopped = child.take();
        drop(child);
        report_failure(&app, "本机后端已退出，桌面操作已关闭。请查看本机应用日志，再重新打开 Stelaxis。");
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
            return Err("本机后端已退出，请重新打开 Stelaxis".into());
        }
        auth.consume(&request_id).map_err(str::to_owned)?;
        child.take()
    };
    let app = window.app_handle().clone();
    let handle = app.clone();
    let (save, receive) = std::sync::mpsc::sync_channel(1);
    let _ = app.run_on_main_thread(move || { let _ = save.try_send(destroy_main_window(&handle)); });
    let _ = tauri::async_runtime::spawn_blocking(move || {
        if let Ok(Some(writer)) = receive.recv_timeout(Duration::from_secs(1)) {
            let _ = writer.recv_timeout(Duration::from_secs(1));
        }
        drop(owned);
    }).await;
    app.exit(0);
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .manage(MicrokernelProcess(Mutex::new(None)))
        .manage(placement::Cache::default())
        .manage(splash::Splash::default())
        .manage(FirstPaint::default())
        .manage(CloseToTray(AtomicBool::new(true)))
        .manage(QuitAuthorization::default())
        .invoke_handler(tauri::generate_handler![set_close_to_tray, confirm_quit, cancel_quit, validate_quit_request, desktop_window::desktop_first_paint])
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_or_check_startup(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let handle = app.handle().clone();
            if splash::show(&handle).is_err() {
                eprintln!("无法显示原生启动窗口，继续加载工作台");
            }
            if create_startup_tray(&handle).is_err() {
                report_failure(&handle, "Stelaxis 无法打开本机托盘。请检查桌面环境，再重新打开 Stelaxis。");
                return Ok(());
            }
            if thread::Builder::new().name("stelaxis-kernel-supervisor".into())
                .spawn(move || supervise_kernel(handle)).is_err()
            {
                report_failure(app.handle(), "无法启动本机后端监控。请重新打开 Stelaxis。");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if interactive() && window.label() == "main" {
                match event {
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                        placement::observe(window.app_handle());
                    }
                    WindowEvent::CloseRequested { .. } => { let _ = placement::persist(window.app_handle()); }
                    _ => {}
                }
            }
            if let WindowEvent::ThemeChanged(theme) = event { tray::refresh(window.app_handle(), *theme); }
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
        eprintln!("Stelaxis 桌面组件初始化失败。请核对安装内容和 WebView2 Runtime，再重新打开 Stelaxis。");
        std::process::exit(1);
    };
    app.run(|app, event| match event {
        tauri::RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
        tauri::RunEvent::Exit => drop(app.state::<MicrokernelProcess>().take()),
        _ => {}
    });
}
