// The Windows startup surface has no WebView or dependency on the kernel.
use tauri::{AppHandle, Manager};
use std::sync::Mutex;

#[derive(Default)]
pub struct Splash(Mutex<isize>);

pub fn show(app: &AppHandle) -> std::io::Result<()> {
    if !super::interactive() { return Ok(()); }
    let mut state = app.state::<Splash>().inner().0.lock()
        .map_err(|_| std::io::Error::other("启动窗口不可用"))?;
    *state = native::show()?;
    Ok(())
}

pub fn phase(app: &AppHandle, text: &'static str) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Ok(window) = handle.state::<Splash>().0.lock() {
            if *window != 0 { native::phase(*window, text); }
        }
    });
}

pub fn focus(app: &AppHandle) {
    if let Ok(window) = app.state::<Splash>().0.lock() {
        if *window != 0 { native::focus(*window); }
    }
}

pub fn dismiss(app: &AppHandle, animate: bool) {
    if let Ok(mut window) = app.state::<Splash>().0.lock() {
        let hwnd = std::mem::take(&mut *window);
        if hwnd != 0 { native::dismiss(hwnd, animate); }
    }
}

#[cfg(not(windows))]
mod native {
    pub fn show() -> std::io::Result<isize> { Ok(0) }
    pub fn phase(_: isize, _: &str) {}
    pub fn focus(_: isize) {}
    pub fn dismiss(_: isize, _: bool) {}
}

#[cfg(windows)]
mod native {
    use std::{io, mem, ptr};
    use windows_sys::Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        System::LibraryLoader::GetModuleHandleW,
        UI::Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW},
        UI::WindowsAndMessaging::*,
    };

    const WIDTH: i32 = 440;
    const HEIGHT: i32 = 246;

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(Some(0)).collect()
    }

    fn color(r: u32, g: u32, b: u32) -> u32 { r | (g << 8) | (b << 16) }

    fn contrast_enabled(read_ok: bool, flags: u32) -> bool {
        read_ok && flags & HCF_HIGHCONTRASTON != 0
    }

    fn palette(contrast: bool, dark: bool, system: (u32, u32)) -> (u32, u32, u32, u32) {
        if contrast {
            (system.0, system.1, system.1, system.1)
        } else if dark {
            (color(22, 26, 38), color(245, 247, 252), color(182, 193, 215), color(141, 163, 248))
        } else {
            (color(247, 249, 255), color(23, 31, 53), color(73, 86, 117), color(68, 91, 189))
        }
    }

    #[test]
    fn high_contrast_uses_the_system_pair_in_both_themes() {
        let system = (0x080808, 0x00ffff);
        for dark in [true, false] {
            assert_eq!(palette(true, dark, system), (system.0, system.1, system.1, system.1));
        }
        assert_eq!(palette(false, false, system).0, color(247, 249, 255));
        assert_eq!(palette(false, true, system).0, color(22, 26, 38));
    }

    unsafe fn paint(hwnd: HWND) {
        let mut ps: PAINTSTRUCT = mem::zeroed();
        let hdc = BeginPaint(hwnd, &mut ps);
        let mut rect: RECT = mem::zeroed();
        GetClientRect(hwnd, &mut rect);
        let high_contrast = {
            let mut contrast: HIGHCONTRASTW = mem::zeroed();
            contrast.cbSize = mem::size_of::<HIGHCONTRASTW>() as u32;
            let ok = SystemParametersInfoW(SPI_GETHIGHCONTRAST, contrast.cbSize,
                (&mut contrast as *mut HIGHCONTRASTW).cast(), 0) != 0;
            contrast_enabled(ok, contrast.dwFlags)
        };
        let dark = crate::tray::system_dark().unwrap_or(false);
        let colors = palette(high_contrast, dark,
            (GetSysColor(COLOR_WINDOW), GetSysColor(COLOR_WINDOWTEXT)));
        let mut status = [0u16; 128];
        let length = GetWindowTextW(hwnd, status.as_mut_ptr(), status.len() as i32);
        draw(hdc, &rect, colors, &status[..length as usize]);
        EndPaint(hwnd, &ps);
    }

    unsafe fn draw(hdc: HDC, rect: &RECT, colors: (u32, u32, u32, u32), status: &[u16]) {
        let (background, title, detail, accent) = colors;
        let brush = CreateSolidBrush(background);
        FillRect(hdc, rect, brush);
        DeleteObject(brush);
        let marker = RECT { left: WIDTH / 2 - 14, right: WIDTH / 2 + 14, top: 63, bottom: 66 };
        let brush = CreateSolidBrush(accent);
        FillRect(hdc, &marker, brush);
        DeleteObject(brush);
        SetBkMode(hdc, TRANSPARENT as i32);
        let face = wide("Segoe UI");
        let heading = wide("Stelaxis 3.1");
        for (text, len, y, height, weight, fg) in [
            (&heading[..], (heading.len() - 1) as i32, 83, 44, FW_SEMIBOLD, title),
            (status, status.len() as i32, 150, 22, FW_NORMAL, detail),
        ] {
            let font = CreateFontW(-height, 0, 0, 0, weight as i32, 0, 0, 0,
                DEFAULT_CHARSET.into(), 0, 0, CLEARTYPE_QUALITY.into(), 0, face.as_ptr());
            let prior = SelectObject(hdc, font);
            let mut line = RECT { left: 16, right: WIDTH - 16, top: y, bottom: y + height + 8 };
            SetTextColor(hdc, fg);
            DrawTextW(hdc, text.as_ptr(), len, &mut line, DT_CENTER | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX);
            SelectObject(hdc, prior);
            DeleteObject(font);
        }
    }

    #[test]
    fn paints_title_status_and_marker_on_a_private_bitmap() {
        // Exercise GDI without opening a window or changing the system theme.
        assert!(!contrast_enabled(false, HCF_HIGHCONTRASTON));
        assert!(!contrast_enabled(true, 0));
        assert!(contrast_enabled(true, HCF_HIGHCONTRASTON));
        unsafe {
            let dc = CreateCompatibleDC(ptr::null_mut());
            assert!(!dc.is_null());
            let mut info: BITMAPINFO = mem::zeroed();
            info.bmiHeader.biSize = mem::size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = WIDTH;
            info.bmiHeader.biHeight = -HEIGHT;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            let mut pixels = ptr::null_mut();
            let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut pixels, ptr::null_mut(), 0);
            assert!(!bitmap.is_null() && !pixels.is_null());
            let previous = SelectObject(dc, bitmap);
            let rect = RECT { left: 0, right: WIDTH, top: 0, bottom: HEIGHT };
            let message = wide("正在启动本机后端");
            for dark in [false, true] {
                for flags in [0, HCF_HIGHCONTRASTON] {
                    let colors = palette(contrast_enabled(true, flags), dark, (0x080808, 0x00ffff));
                    draw(dc, &rect, colors, &message[..message.len() - 1]);
                    assert_eq!(GetPixel(dc, 4, 4), colors.0);
                    assert_eq!(GetPixel(dc, WIDTH / 2, 64), colors.3);
                    for (top, bottom) in [(83, 135), (150, 180)] {
                        let ink = (top..bottom).any(|y| (16..WIDTH - 16).any(|x| {
                            let pixel = GetPixel(dc, x, y);
                            pixel != CLR_INVALID && pixel != colors.0
                        }));
                        assert!(ink);
                    }
                }
            }
            SelectObject(dc, previous);
            DeleteObject(bitmap);
            DeleteDC(dc);
        }
    }

    unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match message {
            WM_PAINT => { paint(hwnd); 0 }
            WM_CLOSE => 0,
            WM_SETTINGCHANGE | WM_SYSCOLORCHANGE => {
                InvalidateRect(hwnd, ptr::null(), 0);
                DefWindowProcW(hwnd, message, wparam, lparam)
            }
            _ => DefWindowProcW(hwnd, message, wparam, lparam),
        }
    }

    pub fn show() -> io::Result<isize> {
        let class = wide("StelaxisStartup");
        let title = wide("正在启动本机后端");
        unsafe {
            let instance = GetModuleHandleW(ptr::null());
            let mut spec: WNDCLASSW = mem::zeroed();
            spec.hInstance = instance;
            spec.lpfnWndProc = Some(window_proc);
            spec.lpszClassName = class.as_ptr();
            spec.hCursor = LoadCursorW(ptr::null_mut(), IDC_ARROW);
            if RegisterClassW(&spec) == 0 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(ERROR_CLASS_ALREADY_EXISTS as i32) { return Err(error); }
            }
            let hwnd = CreateWindowExW(WS_EX_TOOLWINDOW, class.as_ptr(), title.as_ptr(), WS_POPUP,
                (GetSystemMetrics(SM_CXSCREEN) - WIDTH) / 2, (GetSystemMetrics(SM_CYSCREEN) - HEIGHT) / 2,
                WIDTH, HEIGHT, ptr::null_mut(), ptr::null_mut(), instance, ptr::null());
            if hwnd.is_null() { return Err(io::Error::last_os_error()); }
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            UpdateWindow(hwnd);
            Ok(hwnd as isize)
        }
    }

    pub fn phase(window: isize, text: &str) {
        unsafe {
            let hwnd = window as HWND;
            SetWindowTextW(hwnd, wide(text).as_ptr());
            InvalidateRect(hwnd, ptr::null(), 0);
        }
    }

    pub fn focus(window: isize) {
        unsafe { SetForegroundWindow(window as HWND); }
    }

    pub fn dismiss(window: isize, animate: bool) {
        unsafe {
            let hwnd = window as HWND;
            let mut motion = 0i32;
            if animate && SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0,
                (&mut motion as *mut i32).cast(), 0) != 0 && motion != 0 {
                AnimateWindow(hwnd, 120, AW_BLEND | AW_HIDE);
            }
            DestroyWindow(hwnd);
        }
    }
}
