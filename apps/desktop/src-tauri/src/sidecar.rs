use serde::Deserialize;
use crate::kernel_log::KernelLog;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const PORT: u16 = 8675;
const HEALTH_LIMIT: u64 = 64 * 1024;
const READY_PREFIX: &[u8] = b"STELAXIS_KERNEL_READY ";
const STARTUP_WAIT: Duration = Duration::from_secs(260);
const HEALTH_WAIT: Duration = Duration::from_secs(2);
const SHUTDOWN_WAIT: Duration = Duration::from_secs(65);

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Identity {
    protocol: u8,
    pid: u32,
    launch_id: String,
}

#[derive(Deserialize)]
struct Ready {
    #[serde(flatten)]
    identity: Identity,
    port: u16,
}

#[derive(Deserialize)]
struct Health {
    instance: Identity,
}

struct Runtime {
    root: PathBuf,
    data: PathBuf,
    node: PathBuf,
}

pub struct OwnedKernel(Child);

fn loopback(port: u16) -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], port))
}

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
            let data = std::env::var_os("LOCALAPPDATA")
                .map(|base| PathBuf::from(base).join("Stelaxis/data"))
                .or_else(|| app.path().app_local_data_dir().ok().map(|dir| dir.join("data")))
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

fn parse_ready(line: &[u8], expected_pid: u32) -> Option<Ready> {
    let ready: Ready = serde_json::from_slice(line.strip_prefix(READY_PREFIX)?).ok()?;
    let id = &ready.identity;
    (ready.port == PORT
        && id.protocol == 1
        && id.pid == expected_pid
        && id.launch_id.len() == 32
        && id.launch_id.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
        .then_some(ready)
}

fn parse_health(response: &[u8]) -> Option<Identity> {
    let delimiter = response.windows(4).position(|bytes| bytes == b"\r\n\r\n")?;
    let headers = std::str::from_utf8(&response[..delimiter]).ok()?;
    let mut status = headers.lines().next()?.split_whitespace();
    if status.next()? != "HTTP/1.1" || status.next()? != "200" {
        return None;
    }
    serde_json::from_slice::<Health>(&response[delimiter + 4..]).ok().map(|value| value.instance)
}

fn matches_own_health(ready: &Ready) -> io::Result<bool> {
    let mut stream = TcpStream::connect_timeout(&loopback(ready.port), Duration::from_millis(200))?;
    stream.set_write_timeout(Some(Duration::from_millis(150)))?;
    stream.write_all(b"GET /api/core/health HTTP/1.1\r\nHost: 127.0.0.1:8675\r\nConnection: close\r\n\r\n")?;
    let deadline = Instant::now() + Duration::from_millis(300);
    let mut response = Vec::new();
    let mut chunk = [0; 2048];
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(false);
        }
        stream.set_read_timeout(Some(remaining))?;
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            return Ok(parse_health(&response).as_ref() == Some(&ready.identity));
        }
        response.extend_from_slice(&chunk[..count]);
        if response.len() as u64 > HEALTH_LIMIT {
            return Ok(false);
        }
    }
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

fn apply_proxy_defaults(cmd: &mut Command) {
    let disabled = std::env::var("STELAXIS_DISABLE_AUTO_PROXY")
        .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let configured = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]
        .iter()
        .any(|key| std::env::var(key).is_ok_and(|v| !v.trim().is_empty()));
    if !disabled && !configured
        && TcpStream::connect_timeout(&loopback(7890), Duration::from_millis(80)).is_ok()
    {
        cmd.env("HTTP_PROXY", "http://127.0.0.1:7890")
            .env("HTTPS_PROXY", "http://127.0.0.1:7890")
            .env("ALL_PROXY", "http://127.0.0.1:7890")
            .env("NO_PROXY", "127.0.0.1,localhost,::1");
    }
}

impl OwnedKernel {
    pub fn is_running(&mut self) -> bool {
        matches!(self.0.try_wait(), Ok(None))
    }

    pub fn start(app: &AppHandle) -> io::Result<Self> {
        if TcpStream::connect_timeout(&loopback(PORT), Duration::from_millis(200)).is_ok() {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse, "端口 8675 已被占用，请检查后重新启动 Stelaxis",
            ));
        }

        let Runtime { root, data, node } = resources(app)?;
        let log = KernelLog::open(data.parent().unwrap_or(&data).join("logs/kernel.log"))?;
        let mut cmd = Command::new(node);
        cmd.arg(server_entry(&root))
            .current_dir(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("STELAXIS_ROOT_DIR", &root)
            .env("STELAXIS_DATA_DIR", &data)
            .env("STELAXIS_HOST", "127.0.0.1")
            .env("STELAXIS_PORT", PORT.to_string())
            .env("STELAXIS_SHUTDOWN_ON_STDIN_EOF", "1");
        #[cfg(not(debug_assertions))]
        cmd.env_remove("NODE_OPTIONS").env_remove("NODE_PATH");
        cmd.env_remove("STELAXIS_LEGACY_DB_PATH");
        if let Some(base) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            if base.is_absolute() && data == base.join("Stelaxis/data") {
                cmd.env("STELAXIS_LEGACY_DB_PATH", base.join("NovaStudio/data/nova.db"));
            }
        }
        apply_proxy_defaults(&mut cmd);
        #[cfg(target_os = "windows")]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

        let mut kernel = Self(cmd.spawn()?);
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
        while Instant::now() < limit {
            if kernel.0.try_wait()?.is_some() {
                return Err(io::Error::other("本机后端已退出，请查看应用日志"));
            }
            if announced.is_none() {
                match rx.recv_timeout(Duration::from_millis(35)) {
                    Ok(Some(ready)) => announced = Some((ready, Instant::now() + HEALTH_WAIT)),
                    Ok(None) => return Err(io::Error::new(io::ErrorKind::InvalidData, "本机后端启动身份无效")),
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return Err(io::Error::other("本机后端未完成启动握手，请查看应用日志"));
                    }
                }
            }
            if let Some((ready, health_limit)) = &announced {
                match matches_own_health(ready) {
                    Ok(true) if kernel.is_running() => return Ok(kernel),
                    Ok(_) => return Err(io::Error::new(io::ErrorKind::InvalidData, "本机后端握手身份不符")),
                    Err(_) if Instant::now() >= *health_limit => {
                        return Err(io::Error::new(io::ErrorKind::TimedOut, "本机后端健康核查超时"));
                    }
                    Err(_) => {}
                }
            }
            thread::sleep(Duration::from_millis(35));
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn readiness_requires_the_child_identity() {
        let json = br#"STELAXIS_KERNEL_READY {"protocol":1,"pid":81,"port":8675,"launchId":"1234567890abcdef1234567890abcdef"}"#;
        let ready = parse_ready(json, 81).unwrap();
        assert!(parse_ready(json, 82).is_none());
        assert!(parse_ready(b"STELAXIS_KERNEL_READY {}", 81).is_none());
        let response = br#"{"instance":{"protocol":1,"pid":81,"launchId":"1234567890abcdef1234567890abcdef"}}"#;
        let mut http = b"HTTP/1.1 200 OK\r\n\r\n".to_vec();
        http.extend(response);
        assert_eq!(parse_health(&http), Some(ready.identity));
        assert!(parse_health(b"HTTP/1.1 200 OK\r\n\r\n{\"product\":\"Stelaxis\"}").is_none());
        assert!(parse_health(b"HTTP/1.1 403 200 OK\r\n\r\n{}").is_none());
    }
}
