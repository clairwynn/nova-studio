//! Bound desktop logs and project child output onto known diagnostic codes.
use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 10 * 1024 * 1024;
const KEEP: usize = 5;

struct Writer {
    path: PathBuf,
    limit: u64,
    file: Option<File>,
    bytes: u64,
}

impl Writer {
    fn file(&self, n: usize) -> PathBuf {
        if n == 0 { self.path.clone() } else { self.path.with_extension(format!("log.{n}")) }
    }

    fn reopen(&mut self) -> io::Result<()> {
        match self.path.symlink_metadata() {
            Ok(info) if !info.is_file() => return Err(io::Error::other("日志目标必须为普通文件")),
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        let file = OpenOptions::new().create(true).append(true).open(&self.path)?;
        self.bytes = file.metadata()?.len();
        self.file = Some(file);
        Ok(())
    }

    fn append(&mut self, line: &[u8]) -> io::Result<()> {
        if line.len() as u64 > self.limit { return Err(io::Error::other("日志条目过长")); }
        if self.file.is_none() { self.reopen()?; }
        if self.bytes.saturating_add(line.len() as u64) > self.limit {
            self.file.take();
            for i in (1..KEEP).rev() {
                let old = self.file(i - 1);
                if old.try_exists()? { fs::rename(old, self.file(i))?; }
            }
            self.reopen()?;
        }
        let Some(file) = self.file.as_mut() else { return Err(io::Error::other("日志未打开")); };
        file.write_all(line)?;
        self.bytes += line.len() as u64;
        Ok(())
    }
}

#[derive(Serialize)]
struct Line {
    at: u64,
    level: &'static str,
    module: &'static str,
    code: &'static str,
    summary: &'static str,
}

#[derive(Clone)]
pub struct KernelLog(Arc<Mutex<Writer>>);

impl KernelLog {
    pub fn open(path: PathBuf) -> io::Result<Self> {
        if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
        let mut writer = Writer { path, limit: MAX_BYTES, file: None, bytes: 0 };
        writer.reopen()?;
        Ok(Self(Arc::new(Mutex::new(writer))))
    }

    pub fn record(&self, level: &'static str, event: &'static str) {
        self.write(level, "shell", "SHELL_STATUS", event);
    }

    fn write(&self, level: &'static str, module: &'static str, code: &'static str, summary: &'static str) {
        let at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let Ok(mut json) = serde_json::to_vec(&Line { at, level, module, code, summary }) else { return; };
        json.push(b'\n');
        if let Ok(mut writer) = self.0.lock() { let _ = writer.append(&json); }
    }

    pub fn output(&self, bytes: &[u8], is_err: bool) {
        let (level, module, code, summary) = classify(bytes, is_err);
        self.write(level, module, code, summary);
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

fn classify(bytes: &[u8], is_err: bool) -> (&'static str, &'static str, &'static str, &'static str) {
    let includes = |query: &[u8]| bytes.windows(query.len()).any(|part| part == query);
    let level = if is_err { "error" } else { "info" };
    if bytes.starts_with(b"[stelaxis-server] startup failed") || bytes.starts_with(b"[stelaxis-server] shutdown failed") {
        let (code, summary) = if includes(b"EADDRINUSE") { ("EADDRINUSE", "环回端口已占用") }
        else if includes(b"EACCES") || includes(b"EPERM") { ("EACCES", "本机文件或端口权限不足") }
        else if includes(b"ERR_MODULE_NOT_FOUND") || includes(b"Cannot find package") { ("ERR_MODULE_NOT_FOUND", "本机后端缺少依赖模块") }
        else if includes(b"SQLITE_BUSY") || includes(b"database is locked") { ("SQLITE_BUSY", "本机数据库正在使用") }
        else if includes(b"SQLITE_CORRUPT") || includes(b"database disk image is malformed") { ("SQLITE_CORRUPT", "本机数据库完整性检查失败") }
        else if includes(b"ENOSPC") { ("ENOSPC", "磁盘剩余空间不足") }
        else if includes(b"ENOENT") { ("ENOENT", "本机后端所需文件不存在") }
        else if bytes.starts_with(b"[stelaxis-server] startup") { ("STARTUP_FAILED", "本机后端启动失败") }
        else { ("SHUTDOWN_FAILED", "本机后端退出时清理失败") };
        ("error", "kernel", code, summary)
    } else if bytes.starts_with(b"[stelaxis-server] run log batch write failed") {
        ("error", "storage", "RUN_LOG_WRITE_FAILED", "本机日志批次暂未落库")
    } else if bytes.starts_with(b"[stelaxis-server] reconciled") {
        ("info", "kernel", "RUNS_RECONCILED", "任务状态已核对")
    } else if bytes.starts_with(b"[stelaxis-server] reconcileActiveRuns") {
        ("warn", "kernel", "RUN_RECOVERY_FAILED", "任务状态核对未完成")
    } else if bytes.starts_with(b"[stelaxis-server] Stelaxis ") {
        ("info", "kernel", "KERNEL_READY", "本机后端已就绪")
    } else if bytes.starts_with(b"[PluginManager]") {
        ("warn", "plugins", "DISCOVERY_WARNING", "插件目录扫描遇到无效或重复的清单")
    } else if bytes.starts_with(b"[warn] [plugin:") {
        ("warn", "plugins", "PLUGIN_OUTPUT", "插件产生本机诊断输出")
    } else if bytes.starts_with(b"[plugin:") {
        (level, "plugins", "PLUGIN_OUTPUT", "插件产生本机诊断输出")
    } else if includes(b"Warning") {
        ("warn", "runtime", "RUNTIME_WARNING", "运行环境发出警告")
    } else {
        (level, "kernel", "KERNEL_OUTPUT", "本机后端返回诊断输出")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_rotation_preserves_the_last_five_files_across_reopen() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("stelaxis-log-{}-{nonce}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let mut writer = Writer { path: root.join("kernel.log"), limit: 2, file: None, bytes: 0 };
        for index in 1..=8 { writer.append(format!("{index}\n").as_bytes()).unwrap(); }
        writer.file.take();
        let log = KernelLog::open(writer.path.clone()).unwrap();
        drop(log);
        assert_eq!(fs::read_dir(&root).unwrap().count(), KEEP);
        for i in 0..KEEP {
            let file = writer.file(i);
            assert_eq!(fs::read_to_string(&file).unwrap(), format!("{}\n", 8 - i));
            fs::remove_file(file).unwrap();
        }
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn records_known_causes_without_private_arguments() {
        let (_, _, code, event) = classify(b"[stelaxis-server] startup failed: EACCES private@example.invalid", true);
        assert_eq!(code, "EACCES");
        assert!(!event.contains("private"));
        let sample = format!("[warn] [plugin:ext.demo] {} private-secret-token", "Bearer");
        let (lvl, module, pcode, pevent) = classify(sample.as_bytes(), true);
        assert_eq!((lvl, module, pcode), ("warn", "plugins", "PLUGIN_OUTPUT"));
        assert!(!pevent.contains("private"));
    }
}
