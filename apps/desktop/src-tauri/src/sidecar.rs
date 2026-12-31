use crate::kernel_health::{matches_own_health, parse_ready, Probe, Ready, READY_PREFIX};
use crate::kernel_log::KernelLog;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const STARTUP_WAIT: Duration = Duration::from_secs(260);
const SHUTDOWN_WAIT: Duration = Duration::from_secs(65);

pub enum StartupPhase { Launching, Verifying }

struct Runtime {
    root: PathBuf,
    data: PathBuf,
    node: PathBuf,
}

pub struct OwnedKernel(Child);

fn strip_win_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    if let Some(rest) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        if rest.as_bytes().get(1) == Some(&b':') {
            return PathBuf::from(rest);
        }
    }
    path
}

fn server_entry(root: &Path) -> PathBuf {
    root.join("apps/server/dist/index.js")
}

fn resources(app: &AppHandle) -> io::Result<Runtime> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let root = strip_win_verbatim_prefix(resource_dir).join("runtime");
        let node = root.join(if cfg!(windows) { "node.exe" } else { "node" });
        if server_entry(&root).is_file() && node.is_file() {
            let data = super::profile_dir(app).map(|dir| dir.join("data"))
                .ok_or_else(|| io::Error::other("找不到应用数据目录"))?;
            return Ok(Runtime { root, data: strip_win_verbatim_prefix(data), node });
        }
    }

    #[cfg(debug_assertions)]
    {
        let explicit = std::env::var_os("STELAXIS_ROOT_DIR").map(PathBuf::from);
        let cwd = std::env::current_dir().ok();
        let exe = std::env::current_exe().ok();
        for path in explicit.iter().chain(cwd.iter()).chain(exe.iter()) {
            if let Some(root) = path.ancestors().take(7).find(|dir| server_entry(dir).is_file()) {
                let root = strip_win_verbatim_prefix(root.to_path_buf());
                let data = std::env::var_os("STELAXIS_DATA_DIR").map(PathBuf::from)
                    .unwrap_or_else(|| root.join("data"));
                return Ok(Runtime { root, data, node: PathBuf::from("node") });
            }
        }
    }

    Err(io::Error::new(io::ErrorKind::NotFound, "安装资源缺少 Node 或后端入口，请检查应用文件"))
}

fn drain_stdout(stdout: ChildStdout, log: KernelLog, pid: u32, tx: mpsc::SyncSender<Option<Ready>>) {
    let mut reader = BufReader::new(stdout);
    let mut part = Vec::with_capacity(4096);
    let mut first_part = true;
    let mut reported = false;
    loop {
        part.clear();
        if !matches!((&mut reader).take(4096).read_until(b'\n', &mut part), Ok(n) if n > 0) {
            break;
        }
        let complete = part.ends_with(b"\n");
        if first_part && part.starts_with(READY_PREFIX) {
            if !reported {
                let ready = if complete { parse_ready(&part, pid) } else { None };
                let _ = tx.try_send(ready);
                reported = true;
            }
        } else if first_part {
            log.output(&part, false);
        }
        first_part = complete;
    }
}

impl OwnedKernel {
    pub fn is_running(&mut self) -> bool {
        matches!(self.0.try_wait(), Ok(None))
    }

    // Give the supervisor a partially started child so it can report a
    // failure before waiting for the EOF shutdown contract to finish.
    pub fn start(
        app: &AppHandle, slot: &mut Option<Self>, phase: impl Fn(StartupPhase),
    ) -> io::Result<u16> {
        phase(StartupPhase::Launching);
        let Runtime { root, data, node } = resources(app)?;
        let log_file = data.parent().unwrap_or(&data).join("logs/kernel.log");
        let log = KernelLog::open(log_file.clone())?;
        let mut cmd = Command::new(node);
        // Local validation runs the real server with OS helper processes disabled.
        // Neither the user profile nor a preload script is a source of launch flags.
        if std::env::var_os("STELAXIS_DESKTOP_LOCAL_ONLY").is_some_and(|v| v == "1") {
            cmd.args(["--permission", "--allow-worker", "--allow-fs-read=*", "--allow-fs-write=*"])
                .env("STELAXIS_SKIP_TOOL_PROBE", "1")
                .env("STELAXIS_DISABLE_OS_OPEN", "1");
        }
        cmd.arg(server_entry(&root))
            .current_dir(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("STELAXIS_ROOT_DIR", &root)
            .env("STELAXIS_DATA_DIR", &data)
            .env("STELAXIS_DESKTOP_KERNEL_LOG", &log_file)
            .env("STELAXIS_HOST", "127.0.0.1")
            .env("STELAXIS_PORT", "8675")
            .env("STELAXIS_ALLOW_PORT_FALLBACK", "1")
            .env("STELAXIS_SHUTDOWN_ON_STDIN_EOF", "1");
        #[cfg(not(debug_assertions))]
        cmd.env_remove("NODE_OPTIONS").env_remove("NODE_PATH");
        cmd.env_remove("STELAXIS_LEGACY_DB_PATH");
        if let Some(base) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            if base.is_absolute() && data == base.join("Stelaxis/data") {
                cmd.env("STELAXIS_LEGACY_DB_PATH", base.join("NovaStudio/data/nova.db"));
            }
        }
        #[cfg(target_os = "windows")]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

        let kernel = slot.insert(Self(cmd.spawn()?));
        let stdout = kernel.0.stdout.take().ok_or_else(|| io::Error::other("后端未提供启动状态"))?;
        let stderr = kernel.0.stderr.take().ok_or_else(|| io::Error::other("后端未提供错误输出"))?;
        let errors = log.clone();
        thread::Builder::new().name("stelaxis-kernel-stderr".into())
            .spawn(move || errors.drain_errors(stderr))?;
        let pid = kernel.0.id();
        let (tx, rx) = mpsc::sync_channel(1);
        thread::Builder::new().name("stelaxis-kernel-stdout".into())
            .spawn(move || drain_stdout(stdout, log, pid, tx))?;

        let limit = Instant::now() + STARTUP_WAIT;
        let mut announced = None;
        let mut backoff = Duration::from_millis(150);
        while Instant::now() < limit {
            if !kernel.is_running() {
                return Err(io::Error::other("本机后端已退出，请查看应用日志"));
            }
            if announced.is_none() {
                match rx.recv_timeout(Duration::from_millis(35)) {
                    Ok(Some(ready)) => {
                        announced = Some(ready);
                        phase(StartupPhase::Verifying);
                    }
                    Ok(None) => return Err(io::Error::new(io::ErrorKind::InvalidData, "本机后端启动身份无效")),
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return Err(io::Error::other("本机后端未完成启动握手，请查看应用日志"));
                    }
                }
            }
            if let Some(ready) = &announced {
                match matches_own_health(ready, limit)? {
                    Probe::Match if kernel.is_running() => return Ok(ready.port),
                    Probe::Mismatch => return Err(io::Error::new(io::ErrorKind::InvalidData, "本机后端握手身份不符")),
                    _ => {}
                }
            }
            thread::sleep(backoff.min(limit.saturating_duration_since(Instant::now())));
            backoff = (backoff * 2).min(Duration::from_secs(1));
        }
        Err(io::Error::new(io::ErrorKind::TimedOut, "无法确认本机后端身份，请查看应用日志"))
    }
}

impl Drop for OwnedKernel {
    fn drop(&mut self) {
        // EOF and fallback kill both target the handle returned by our own spawn.
        drop(self.0.stdin.take());
        let limit = Instant::now() + SHUTDOWN_WAIT;
        while Instant::now() < limit {
            match self.0.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(35)),
                Err(_) => break,
            }
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
