use serde::Deserialize;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

pub const READY_PREFIX: &[u8] = b"STELAXIS_KERNEL_READY ";
const HEALTH_LIMIT: usize = 64 * 1024;

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Identity {
    protocol: u8,
    pid: u32,
    launch_id: String,
}

#[derive(Deserialize)]
pub struct Ready {
    #[serde(flatten)]
    identity: Identity,
    pub port: u16,
}

#[derive(Deserialize)]
struct Health {
    product: String,
    instance: Identity,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Probe {
    Match,
    Timeout,
    Mismatch,
}

pub fn parse_ready(line: &[u8], expected_pid: u32) -> Option<Ready> {
    let ready: Ready = serde_json::from_slice(line.strip_prefix(READY_PREFIX)?).ok()?;
    let id = &ready.identity;
    (ready.port != 0
        && id.protocol == 1
        && id.pid == expected_pid
        && id.launch_id.len() == 32
        && id.launch_id.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
        .then_some(ready)
}

fn classify(response: &[u8], ready: &Ready) -> Probe {
    let Some(delimiter) = response.windows(4).position(|bytes| bytes == b"\r\n\r\n") else {
        return Probe::Timeout;
    };
    let Ok(headers) = std::str::from_utf8(&response[..delimiter]) else {
        return Probe::Timeout;
    };
    let mut status = headers.lines().next().unwrap_or("").split_whitespace();
    if !matches!(status.next(), Some("HTTP/1.0" | "HTTP/1.1")) || status.next() != Some("200") {
        return Probe::Timeout;
    }
    let body = &response[delimiter + 4..];
    if headers.lines().skip(1).filter_map(|line| line.split_once(':'))
        .any(|(name, value)| name.eq_ignore_ascii_case("content-length")
            && value.trim().parse::<usize>().map_or(true, |length| length != body.len()))
    {
        return Probe::Timeout;
    }
    if serde_json::from_slice::<Health>(body)
        .is_ok_and(|health| health.product == "Stelaxis" && health.instance == ready.identity)
    {
        Probe::Match
    } else {
        Probe::Mismatch
    }
}

fn health(ready: &Ready, deadline: Instant) -> io::Result<Probe> {
    let remaining = || deadline.saturating_duration_since(Instant::now());
    if remaining().is_zero() { return Ok(Probe::Timeout); }
    let address = SocketAddr::from(([127, 0, 0, 1], ready.port));
    let mut stream = TcpStream::connect_timeout(&address, remaining())?;
    if remaining().is_zero() { return Ok(Probe::Timeout); }
    stream.set_write_timeout(Some(remaining()))?;
    write!(stream, "GET /api/core/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n", ready.port)?;
    let mut response = Vec::new();
    let mut chunk = [0; 2048];
    loop {
        let time = remaining();
        if time.is_zero() { return Ok(Probe::Timeout); }
        stream.set_read_timeout(Some(time))?;
        let count = stream.read(&mut chunk)?;
        if count == 0 { return Ok(classify(&response, ready)); }
        if response.len() + count > HEALTH_LIMIT { return Ok(Probe::Timeout); }
        response.extend_from_slice(&chunk[..count]);
    }
}

pub fn matches_own_health(ready: &Ready, startup_deadline: Instant) -> io::Result<Probe> {
    let deadline = startup_deadline.min(Instant::now() + Duration::from_millis(300));
    match health(ready, deadline) {
        Err(error) if matches!(error.kind(),
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock | io::ErrorKind::ConnectionRefused |
            io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted | io::ErrorKind::BrokenPipe |
            io::ErrorKind::Interrupted) => Ok(Probe::Timeout),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{net::TcpListener, thread};

    const LAUNCH: &str = "1234567890abcdef1234567890abcdef";

    fn ready(port: u16) -> Ready {
        let json = format!(
            "STELAXIS_KERNEL_READY {{\"protocol\":1,\"pid\":81,\"port\":{port},\"launchId\":\"{LAUNCH}\"}}"
        );
        assert!(parse_ready(json.as_bytes(), 82).is_none());
        parse_ready(json.as_bytes(), 81).unwrap()
    }

    fn response(product: &str, launch: &str) -> String {
        format!("HTTP/1.1 200 OK\r\n\r\n{{\"product\":\"{product}\",\"instance\":{{\"protocol\":1,\"pid\":81,\"launchId\":\"{launch}\"}}}}")
    }

    #[test]
    fn requires_product_and_exact_child_identity() {
        let child = ready(49152);
        assert_eq!(classify(response("Stelaxis", LAUNCH).as_bytes(), &child), Probe::Match);
        assert_eq!(classify(response("other", LAUNCH).as_bytes(), &child), Probe::Mismatch);
        assert_eq!(classify(response("Stelaxis", "old-launch").as_bytes(), &child), Probe::Mismatch);
        assert_eq!(classify(b"HTTP/1.1 503 Unavailable\r\n\r\n{}", &child), Probe::Timeout);
        assert!(parse_ready(b"STELAXIS_KERNEL_READY {}", 81).is_none());
    }

    #[test]
    fn a_delayed_response_does_not_prevent_a_successful_retry() -> io::Result<()> {
        let server = TcpListener::bind(("127.0.0.1", 0))?;
        let child = ready(server.local_addr()?.port());
        let worker = thread::spawn(move || -> io::Result<()> {
            let (mut slow, _) = server.accept()?;
            let _ = slow.read(&mut [0; 256])?;
            thread::sleep(Duration::from_millis(350));
            let (mut retry, _) = server.accept()?;
            let _ = retry.read(&mut [0; 256])?;
            retry.write_all(response("Stelaxis", LAUNCH).as_bytes())
        });
        let deadline = Instant::now() + Duration::from_secs(3);
        assert_eq!(matches_own_health(&child, deadline)?, Probe::Timeout);
        assert_eq!(matches_own_health(&child, deadline)?, Probe::Match);
        worker.join().unwrap()
    }
}
