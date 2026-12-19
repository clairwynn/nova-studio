use std::fs;
use std::path::Path;

fn watch_dir(dir: &Path) {
    println!("cargo:rerun-if-changed={}", dir.display());
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                watch_dir(&p);
            } else {
                println!("cargo:rerun-if-changed={}", p.display());
            }
        }
    }
}

fn main() {
    let runtime_dir = Path::new("resources/runtime");
    if runtime_dir.exists() {
        watch_dir(runtime_dir);
    } else {
        println!("cargo:rerun-if-changed=resources/runtime");
    }
    tauri_build::build();
}
