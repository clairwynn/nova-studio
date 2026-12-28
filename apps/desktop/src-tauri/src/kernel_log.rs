//! Bound desktop logs. Child output can contain user data, paths, URLs and credentials.
//! Store a fixed event name and level instead of copying arbitrary console output.
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 10 * 1024 * 1024;
const KEEP: usize = 5;

struct Writer {
    path: PathBuf,
    limit: u64,
}

impl Writer {
    fn file(&self, n: usize) -> PathBuf {
        if n == 0 { self.path.clone() } else { self.path.with_extension(format!("log.{n}")) }
    }

    fn append(&self, line: &[u8]) -> io::Result<()> {
        if line.len() as u64 > self.limit {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "日志条目过长"));
        }
        if let Ok(info) = self.path.symlink_metadata() {
            if !info.is_file() {
                return Err(io::Error::other("日志目标必须为普通文件"));
            }
            if info.len().saturating_add(line.len() as u64) > self.limit {
                for i in (1..KEEP).rev() {
                    let old = self.file(i - 1);
                    if old.try_exists()? { fs::rename(old, self.file(i))?; }
                }
            }
        }
        OpenOptions::new().create(true).append(true).open(&self.path)?.write_all(line)
    }
}

#[derive(Clone)]
pub struct KernelLog(Arc<Mutex<Writer>>);

impl KernelLog {
    pub fn open(path: PathBuf) -> io::Result<Self> {
        if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
        let writer = Writer { path, limit: MAX_BYTES };
        writer.append(&[])?;
        Ok(Self(Arc::new(Mutex::new(writer))))
    }

    pub fn record(&self, level: &'static str, event: &'static str) {
        let time = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        if let Ok(writer) = self.0.lock() {
            let _ = writer.append(format!("{time} [{level}] {event}\n").as_bytes());
        }
    }

    pub fn output(&self, bytes: &[u8], is_err: bool) {
        let (severity, event) = classify(bytes, is_err);
        self.record(severity, event);
    }

    pub fn drain_errors(&self, child: impl Read) {
        let mut reader = BufReader::new(child);
        let mut part = Vec::with_capacity(4096);
        let mut first = true;
        loop {
            part.clear();
            if !matches!((&mut reader).take(4096).read_until(b'\n', &mut part), Ok(n) if n > 0) { break; }
            if first { self.output(&part, true); }
            first = part.ends_with(b"\n");
        }
    }
}

fn classify(bytes: &[u8], is_err: bool) -> (&'static str, &'static str) {
    let level = if is_err { "error" } else { "info" };
    if bytes.starts_with(b"[stelaxis-server] startup failed") { ("error", "后端启动失败") }
    else if bytes.starts_with(b"[stelaxis-server] shutdown failed") { ("error", "后端退出失败") }
    else if bytes.starts_with(b"[stelaxis-server] reconciled") { ("info", "任务状态已核对") }
    else if bytes.starts_with(b"[stelaxis-server] reconcileActiveRuns") { ("warn", "任务状态核对未完成") }
    else if bytes.starts_with(b"[stelaxis-server] Stelaxis ") { ("info", "本机后端已就绪") }
    else if bytes.starts_with(b"[warn]") { ("warn", "插件警告") }
    else if bytes.starts_with(b"[plugin:") { (level, "插件输出") }
    else if bytes.windows(7).any(|s| s == b"Warning") { ("warn", "运行环境警告") }
    else { (level, "后端输出") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_rotation_preserves_the_last_five_files_across_reopen() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("stelaxis-log-{}-{nonce}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let writer = Writer { path: root.join("kernel.log"), limit: 2 };
        for index in 1..=8 { writer.append(format!("{index}\n").as_bytes()).unwrap(); }
        let _log = KernelLog::open(writer.path.clone()).unwrap();
        assert_eq!(fs::read_dir(&root).unwrap().count(), KEEP);
        for i in 0..KEEP {
            let file = writer.file(i);
            assert_eq!(fs::read_to_string(&file).unwrap(), format!("{}\n", 8 - i));
            fs::remove_file(file).unwrap();
        }
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn never_persists_message_arguments() {
        for message in ["[plugin:example] private", "[warn] private", "[stelaxis-server] startup failed: private"] {
            let (level, event) = classify(message.as_bytes(), true);
            assert!(!event.contains("private"));
            assert!(matches!(level, "error" | "warn"));
        }
    }
}
