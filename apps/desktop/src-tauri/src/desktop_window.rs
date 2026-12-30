use tauri::{AppHandle, Manager, WebviewWindowBuilder};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Default)]
pub struct FirstPaint(pub AtomicBool);

fn rewrite_csp(policy: &str, port: u16) -> String {
    policy
        .replace("http://127.0.0.1:8675", &format!("http://127.0.0.1:{port}"))
        .replace("ws://127.0.0.1:8675", &format!("ws://127.0.0.1:{port}"))
}

pub fn open(app: &AppHandle, port: u16) -> tauri::Result<()> {
    let Some(config) = app.config().app.windows.iter().find(|window| window.label == "main") else {
        return Err(std::io::Error::other("缺少主窗口配置").into());
    };
    let initialization = format!(
        "if (window === window.top) Object.defineProperty(window, '__STELAXIS_API_PORT__', {{ value: {port} }});"
    );
    let window = WebviewWindowBuilder::from_config(app, config)?
        .initialization_script(initialization)
        .on_web_resource_request(move |_request, response| {
            // The manifest CSP stays deny-by-default if the response hook does
            // not run. Rewrite only its named loopback HTTP and WS sources.
            use tauri::http::{header::CONTENT_SECURITY_POLICY, HeaderValue};
            let headers = response.headers_mut();
            if let Some(value) = headers.get(CONTENT_SECURITY_POLICY).and_then(|value| value.to_str().ok()) {
                let policy = rewrite_csp(value, port);
                if let Ok(value) = HeaderValue::from_str(&policy) { headers.insert(CONTENT_SECURITY_POLICY, value); }
            }
        })
        .build()?;
    if super::interactive() { super::placement::restore(&window); }
    Ok(())
}

#[tauri::command]
pub fn desktop_first_paint(window: tauri::WebviewWindow) -> Result<(), String> {
    let app = window.app_handle().clone();
    if window.label() != "main" || !app.state::<super::MicrokernelProcess>().is_running() {
        return Err("本机后端不可用".into());
    }
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if handle.state::<FirstPaint>().0.load(Ordering::Acquire)
            || !handle.state::<super::MicrokernelProcess>().is_running() { return; }
        if super::interactive() && window.show().is_err() {
            super::report_failure(&handle, "无法显示 Stelaxis 主窗口。请重新打开 Stelaxis。");
            return;
        }
        handle.state::<FirstPaint>().0.store(true, Ordering::Release);
        super::splash::dismiss(&handle, true);
        if let Some(tray) = handle.tray_by_id(super::TRAY_ID) {
            let _ = tray.set_tooltip(Some("Stelaxis"));
        }
        if super::interactive() {
            super::placement::observe(&handle);
            let _ = window.set_focus();
        }
    }).map_err(|error| error.to_string())
}

pub fn startup_failure(error: std::io::ErrorKind) -> &'static str {
    match error {
        std::io::ErrorKind::AddrInUse => "本机后端无法绑定环回端口。请查看本机日志，再重新打开 Stelaxis。",
        std::io::ErrorKind::NotFound => "随包 Node 或后端文件未找到。请核对安装内容，再重新打开 Stelaxis。",
        std::io::ErrorKind::PermissionDenied => "Stelaxis 无法读取安装文件或写入本机数据。请核对目录权限，再重新打开 Stelaxis。",
        std::io::ErrorKind::InvalidData => "本机后端身份校验失败。请查看本机日志，再重新打开 Stelaxis。",
        std::io::ErrorKind::TimedOut => "Stelaxis 未能在等待时间内确认本机后端。请查看本机日志，再重新打开 Stelaxis。",
        _ => "本机后端启动失败。请查看本机应用日志，再重新打开 Stelaxis。",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_all_loopback_csp_directives_for_dynamic_port() {
        let base = "default-src 'self'; script-src 'self' http://127.0.0.1:8675; img-src 'self' http://127.0.0.1:8675; connect-src 'self' http://127.0.0.1:8675 ws://127.0.0.1:8675";
        let updated = rewrite_csp(base, 49152);
        assert!(!updated.contains("8675"));
        assert!(updated.contains("script-src 'self' http://127.0.0.1:49152"));
        assert!(updated.contains("img-src 'self' http://127.0.0.1:49152"));
        assert!(updated.contains("connect-src 'self' http://127.0.0.1:49152 ws://127.0.0.1:49152"));
    }
}
