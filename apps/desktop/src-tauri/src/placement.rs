//! Keep the normal rectangle separate from a maximized or minimized window.
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{mpsc, Mutex, OnceLock};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    normal: Bounds,
    maximized: bool,
}

#[derive(Default)]
pub struct Cache {
    saved: Mutex<Option<Saved>>,
    writer: OnceLock<mpsc::Sender<Save>>,
}

struct Save {
    path: PathBuf,
    value: Saved,
    done: mpsc::SyncSender<()>,
}

impl Bounds {
    fn valid(self) -> bool {
        (360..=65535).contains(&self.width) && (240..=65535).contains(&self.height)
    }

    fn overlap(self, other: Bounds) -> i64 {
        let length = |p: i32, w: u32, q: i32, v: u32| {
            let (a,b) = (i64::from(p), i64::from(q));
            ((a+i64::from(w)).min(b+i64::from(v)) - a.max(b)).max(0)
        };
        length(self.x,self.width,other.x,other.width) * length(self.y,self.height,other.y,other.height)
    }

    fn visible(self, areas: &[Bounds]) -> Option<Bounds> {
        if !self.valid() { return None; }
        let best = areas.iter().copied().filter(|a| a.valid()).max_by_key(|a| self.overlap(*a))?;
        if self.overlap(best) == 0 { return None; }
        let width = self.width.min(best.width);
        let height = self.height.min(best.height);
        Some(Bounds {
            x: self.x.clamp(best.x, best.x.saturating_add((best.width - width) as i32)),
            y: self.y.clamp(best.y, best.y.saturating_add((best.height - height) as i32)),
            width, height,
        })
    }
}

fn file(app: &AppHandle) -> Option<PathBuf> {
    let home = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).filter(|p| p.is_absolute())
        .map(|p| p.join("Stelaxis")).or_else(|| app.path().app_local_data_dir().ok())?;
    Some(home.join("data/window-state.json"))
}

fn read(app: &AppHandle) -> Option<Saved> {
    let path = file(app)?;
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > 2048 { return None; }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

pub fn restore(window: &WebviewWindow) {
    let app = window.app_handle();
    let Some(saved) = read(app) else { return; };
    let Ok(displays) = window.available_monitors() else { return; };
    let areas: Vec<_> = displays.iter().map(|display| {
        let area = display.work_area();
        Bounds { x: area.position.x, y: area.position.y, width: area.size.width, height: area.size.height }
    }).collect();
    let Some(bounds) = saved.normal.visible(&areas) else { return; };
    if window.set_position(PhysicalPosition::new(bounds.x,bounds.y)).is_err() ||
       window.set_size(PhysicalSize::new(bounds.width,bounds.height)).is_err() { return; }
    if let Ok(mut state) = app.state::<Cache>().saved.lock() {
        *state = Some(Saved { normal: bounds, maximized: saved.maximized });
    }
    if saved.maximized { let _ = window.maximize(); }
}

pub fn observe(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return; };
    if window.is_minimized().unwrap_or(true) || !window.is_visible().unwrap_or(false) { return; }
    let Ok(maximized) = window.is_maximized() else { return; };
    let Ok(pos) = window.outer_position() else { return; };
    let Ok(size) = window.inner_size() else { return; };
    let current = Bounds { x: pos.x, y: pos.y, width: size.width, height: size.height };
    if !current.valid() { return; }
    let cache = app.state::<Cache>();
    let Ok(mut state) = cache.saved.lock() else { return; };
    let normal = if maximized { state.as_ref().map_or(current, |s| s.normal) } else { current };
    *state = Some(Saved { normal, maximized });
}

// Drag and resize events touch memory only. Write on tray close or ordinary exit.
pub fn persist(app: &AppHandle) -> Option<mpsc::Receiver<()>> {
    observe(app);
    let path = file(app)?;
    let cache = app.state::<Cache>();
    let value = cache.saved.lock().ok().and_then(|saved| *saved)?;
    let writer = cache.writer.get_or_init(|| {
        let (send, receive) = mpsc::channel::<Save>();
        let _ = std::thread::Builder::new().name("stelaxis-window-placement".into()).spawn(move || {
            for save in receive {
                write(&save.path, save.value);
                let _ = save.done.try_send(());
            }
        });
        send
    });
    let (done, wait) = mpsc::sync_channel(1);
    writer.send(Save { path, value, done }).ok()?;
    Some(wait)
}

fn write(path: &std::path::Path, saved: Saved) {
    let Ok(data) = serde_json::to_vec(&saved) else { return; };
    let Some(folder) = path.parent() else { return; };
    if fs::create_dir_all(folder).is_err() { return; }
    let mut nonce = [0u8; 16];
    if getrandom::fill(&mut nonce).is_err() { return; }
    let pending = path.with_extension(format!("{:032x}.tmp", u128::from_ne_bytes(nonce)));
    let Ok(mut stream) = fs::OpenOptions::new().write(true).create_new(true).open(&pending) else { return; };
    let result = stream.write_all(&data).and_then(|_| stream.sync_data());
    drop(stream);
    if result.is_err() || fs::rename(&pending, path).is_err() {
        let _ = fs::remove_file(pending);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_negative_screen_and_clamp_to_current_work_area() {
        let primary = Bounds { x: 0, y: 0, width: 1600, height: 860 };
        let left = Bounds { x: -1440, y: -100, width: 1440, height: 900 };
        let saved = Bounds { x: -1530, y: -200, width: 1100, height: 980 };
        assert_eq!(saved.visible(&[primary, left]), Some(Bounds {
            x: -1440, y: -100, width: 1100, height: 900,
        }));
        assert!(saved.visible(&[primary]).is_none());
        assert_eq!(primary.visible(&[primary]), Some(primary));
    }

    #[test]
    fn corrupt_or_extreme_placement_falls_back_to_default() {
        let normal = Bounds { x: 0, y: 0, width: 1920, height: 1080 };
        assert!(normal.visible(&[]).is_none());
        for b in [Bounds { x: i32::MIN, ..normal }, Bounds { x: i32::MAX, ..normal },
                  Bounds { width: u32::MAX, ..normal }, Bounds { height: 0, ..normal }] {
            assert!(b.visible(&[normal]).is_none());
        }
    }
}
