use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Theme, image::Image};
use super::{TRAY_ID, STARTING, request_app_quit, show_or_check_startup};

#[cfg(windows)]
pub(crate) fn system_dark() -> Option<bool> {
    use winreg::{RegKey, enums::HKEY_CURRENT_USER};
    let desktop = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize").ok()?;
    let light: u32 = desktop.get_value("SystemUsesLightTheme").ok()?;
    Some(light == 0)
}

#[cfg(not(windows))]
fn system_dark() -> Option<bool> { None }

#[cfg(windows)]
fn watch_system_theme(app: AppHandle) {
    use std::ptr;
    use winreg::{RegKey, enums::{HKEY_CURRENT_USER, KEY_NOTIFY}};
    use windows_sys::Win32::System::Registry::{RegNotifyChangeKeyValue, REG_NOTIFY_CHANGE_LAST_SET};
    let _ = std::thread::Builder::new().name("stelaxis-tray-theme".into()).spawn(move || {
        let Ok(key) = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", KEY_NOTIFY)
        else { return; };
        loop {
            let status = unsafe {
                RegNotifyChangeKeyValue(key.raw_handle() as _, 0, REG_NOTIFY_CHANGE_LAST_SET, ptr::null_mut(), 0)
            };
            if status != 0 { break; }
            let handle = app.clone();
            if app.run_on_main_thread(move || {
                if let Some(dark) = system_dark() {
                    refresh(&handle, if dark { Theme::Dark } else { Theme::Light });
                }
            }).is_err() { break; }
        }
    });
}

fn icon(fallback: Option<Theme>) -> tauri::Result<Image<'static>> {
    let dark = system_dark().unwrap_or(matches!(fallback, Some(Theme::Dark)));
    let bytes: &'static [u8] = if dark { include_bytes!("../icons/tray-dark.png") }
        else { include_bytes!("../icons/tray-light.png") };
    Image::from_bytes(bytes)
}

pub fn refresh(app: &AppHandle, theme: Theme) {
    if let (Some(tray), Ok(image)) = (app.tray_by_id(TRAY_ID), icon(Some(theme))) {
        let _ = tray.set_icon(Some(image));
    }
}

pub fn create_startup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "显示 Stelaxis 3.1 候选版", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 Stelaxis 3.1 候选版…", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
    let tray = TrayIconBuilder::with_id(TRAY_ID)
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
    let handle = tray.icon(icon(None)?).build(app)?;
    if !super::interactive() { handle.set_visible(false)?; }
    #[cfg(windows)]
    if super::interactive() { watch_system_theme(app.clone()); }
    Ok(())
}
