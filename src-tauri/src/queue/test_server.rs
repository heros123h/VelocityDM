//! Test-only synthetic HTTP/1.1 range server on `127.0.0.1` (Milestone A).
//!
//! Serves one deterministic virtual file of `total` bytes (never held in
//! memory): byte `i` is `TABLE[i % P] ^ (i / P) as u8` with a prime-length
//! table, so a byte written at a wrong offset changes the final hash.
//!
//! Behaviour: keep-alive connections; `Range: bytes=a-b` -> `206` with exact
//! `Content-Range`, `Content-Length` and a strong `ETag`; no `Range` -> `200`;
//! `If-Match` other than the current ETag -> `412`; invalid ranges -> `416`.
//! Every request is logged (connection, range, `If-Match`). Optional
//! per-connection throttling, a "slow start offset" whose request is served at
//! a lower rate, and a switchable ETag let tests force work stealing and
//! source changes. Loopback only; nothing leaves the machine.
//!
//! QA-02 additions: an optional required `Cookie` value (`401` otherwise,
//! i.e. a cookie-gated download), a log of every request's `Cookie` header,
//! and a "redirect everything" mode. Only synthetic fixture values are used.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

const P: usize = 65_521;
const CHUNK: usize = 64 * 1024;
const NONE: u64 = u64::MAX;

fn table() -> &'static [u8] {
    static TABLE: OnceLock<Vec<u8>> = OnceLock::new();
    TABLE.get_or_init(|| {
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        (0..P)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 24) as u8
            })
            .collect()
    })
}

/// Fills `buf` with the virtual file's bytes starting at `offset`.
pub(crate) fn fill(offset: u64, buf: &mut [u8]) {
    let table = table();
    let mut idx = (offset % P as u64) as usize;
    let mut cycle = offset / P as u64;
    for byte in buf.iter_mut() {
        *byte = table[idx] ^ cycle as u8;
        idx += 1;
        if idx == P {
            idx = 0;
            cycle += 1;
        }
    }
}

/// Lowercase SHA-256 of the first `total` virtual bytes.
pub(crate) fn expected_sha256(total: u64) -> String {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    let mut offset = 0u64;
    while offset < total {
        let n = (total - offset).min(buf.len() as u64) as usize;
        fill(offset, &mut buf[..n]);
        hasher.update(&buf[..n]);
        offset += n as u64;
    }
    crate::engine::checksum::to_hex(hasher.finalize().as_slice())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Request {
    pub conn: u64,
    pub range: Option<(u64, u64)>,
    pub if_match: Option<String>,
}

struct State {
    total: u64,
    etag: Mutex<String>,
    per_conn_bps: AtomicU64,
    slow_start: AtomicU64,
    slow_bps: AtomicU64,
    log: Mutex<Vec<Request>>,
    /// `Cookie` header of every request (same order as `log`; `None` when
    /// absent). Synthetic fixture values only.
    cookie_log: Mutex<Vec<Option<String>>>,
    /// When set, any request whose `Cookie` header is not exactly this value
    /// gets `401` (a cookie-gated first-party download).
    required_cookie: Mutex<Option<String>>,
    /// When set, every request gets `302 Found` to this location.
    redirect_to: Mutex<Option<String>>,
    next_conn: AtomicU64,
    stop: AtomicBool,
}

pub(crate) struct TestServer {
    addr: SocketAddr,
    state: Arc<State>,
}

impl TestServer {
    pub(crate) fn start(total: u64, etag: &str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let state = Arc::new(State {
            total,
            etag: Mutex::new(etag.to_owned()),
            per_conn_bps: AtomicU64::new(0),
            slow_start: AtomicU64::new(NONE),
            slow_bps: AtomicU64::new(0),
            log: Mutex::new(Vec::new()),
            cookie_log: Mutex::new(Vec::new()),
            required_cookie: Mutex::new(None),
            redirect_to: Mutex::new(None),
            next_conn: AtomicU64::new(0),
            stop: AtomicBool::new(false),
        });
        let accept_state = Arc::clone(&state);
        thread::spawn(move || {
            for stream in listener.incoming() {
                if accept_state.stop.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = stream else { continue };
                let conn = accept_state.next_conn.fetch_add(1, Ordering::SeqCst);
                let state = Arc::clone(&accept_state);
                thread::spawn(move || serve_connection(stream, conn, &state));
            }
        });
        Self { addr, state }
    }

    pub(crate) fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    pub(crate) fn port(&self) -> u16 {
        self.addr.port()
    }

    pub(crate) fn etag(&self) -> String {
        self.state.etag.lock().unwrap().clone()
    }

    pub(crate) fn set_etag(&self, etag: &str) {
        *self.state.etag.lock().unwrap() = etag.to_owned();
    }

    /// Per-connection rate in bytes per second (`0` = unthrottled).
    pub(crate) fn set_per_connection_rate(&self, bps: u64) {
        self.state.per_conn_bps.store(bps, Ordering::SeqCst);
    }

    /// Serves the request whose range starts exactly at `start` at `bps`.
    pub(crate) fn set_slow_start(&self, start: Option<u64>, bps: u64) {
        self.state.slow_bps.store(bps, Ordering::SeqCst);
        self.state.slow_start.store(start.unwrap_or(NONE), Ordering::SeqCst);
    }

    pub(crate) fn requests(&self) -> Vec<Request> {
        self.state.log.lock().unwrap().clone()
    }

    pub(crate) fn request_count(&self) -> usize {
        self.state.log.lock().unwrap().len()
    }

    /// Requires exactly this `Cookie` header (`401` otherwise); `None` lifts it.
    pub(crate) fn require_cookie(&self, cookie: Option<&str>) {
        *self.state.required_cookie.lock().unwrap() = cookie.map(str::to_owned);
    }

    /// Answers every request with `302 Found` to `location` (`None` stops).
    pub(crate) fn redirect_to(&self, location: Option<&str>) {
        *self.state.redirect_to.lock().unwrap() = location.map(str::to_owned);
    }

    /// The `Cookie` header of every request so far, in arrival order.
    pub(crate) fn cookie_headers(&self) -> Vec<Option<String>> {
        self.state.cookie_log.lock().unwrap().clone()
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.state.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect_timeout(&self.addr, Duration::from_millis(200));
    }
}

struct Head {
    range: Option<Result<(u64, u64), ()>>,
    if_match: Option<String>,
    cookie: Option<String>,
}

fn read_head(stream: &mut TcpStream, pending: &mut Vec<u8>) -> Option<Head> {
    let mut buf = [0u8; 4096];
    loop {
        if let Some(pos) = pending.windows(4).position(|w| w == b"\r\n\r\n") {
            let head: Vec<u8> = pending.drain(..pos + 4).collect();
            let text = String::from_utf8_lossy(&head).into_owned();
            return Some(parse_head(&text));
        }
        if pending.len() > 64 * 1024 {
            return None;
        }
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => return None,
            Ok(n) => pending.extend_from_slice(&buf[..n]),
        }
    }
}

fn parse_head(text: &str) -> Head {
    let mut range = None;
    let mut if_match = None;
    let mut cookie: Option<String> = None;
    for line in text.split("\r\n").skip(1) {
        let Some((name, value)) = line.split_once(':') else { continue };
        let value = value.trim();
        if name.eq_ignore_ascii_case("range") {
            range = Some(parse_range(value));
        } else if name.eq_ignore_ascii_case("if-match") {
            if_match = Some(value.to_owned());
        } else if name.eq_ignore_ascii_case("cookie") {
            // Several Cookie fields would be joined by "; " (RFC 6265 5.4).
            cookie = Some(match cookie {
                Some(previous) => format!("{previous}; {value}"),
                None => value.to_owned(),
            });
        }
    }
    Head {
        range,
        if_match,
        cookie,
    }
}

fn parse_range(value: &str) -> Result<(u64, u64), ()> {
    let spec = value.strip_prefix("bytes=").ok_or(())?;
    let (a, b) = spec.split_once('-').ok_or(())?;
    let a = a.trim().parse::<u64>().map_err(|_| ())?;
    let b = b.trim().parse::<u64>().map_err(|_| ())?;
    Ok((a, b))
}

fn serve_connection(mut stream: TcpStream, conn: u64, state: &State) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(60)));
    let _ = stream.set_nodelay(true);
    let mut pending = Vec::new();
    while let Some(head) = read_head(&mut stream, &mut pending) {
        if state.stop.load(Ordering::SeqCst) {
            return;
        }
        let etag = state.etag.lock().unwrap().clone();
        let total = state.total;
        let logged_range = match head.range {
            Some(Ok(range)) => Some(range),
            _ => None,
        };
        state.log.lock().unwrap().push(Request {
            conn,
            range: logged_range,
            if_match: head.if_match.clone(),
        });
        state.cookie_log.lock().unwrap().push(head.cookie.clone());

        let redirect = state.redirect_to.lock().unwrap().clone();
        if let Some(location) = redirect {
            let reply = format!(
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\n\r\n"
            );
            if stream.write_all(reply.as_bytes()).is_err() {
                return;
            }
            continue;
        }
        let required = state.required_cookie.lock().unwrap().clone();
        if required.is_some_and(|required| head.cookie.as_deref() != Some(required.as_str())) {
            let reply = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n";
            if stream.write_all(reply.as_bytes()).is_err() {
                return;
            }
            continue;
        }

        if head.if_match.as_deref().is_some_and(|tag| tag != etag) {
            let reply = format!(
                "HTTP/1.1 412 Precondition Failed\r\nContent-Length: 0\r\nETag: {etag}\r\n\r\n"
            );
            if stream.write_all(reply.as_bytes()).is_err() {
                return;
            }
            continue;
        }
        let (status, start, end) = match head.range {
            None => ("200 OK", 0, total.checked_sub(1)),
            Some(Ok((a, b))) if a <= b && b < total => ("206 Partial Content", a, Some(b)),
            Some(_) => {
                let reply = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\n\
                     Content-Length: 0\r\n\r\n"
                );
                if stream.write_all(reply.as_bytes()).is_err() {
                    return;
                }
                continue;
            }
        };
        let length = end.map(|end| end - start + 1).unwrap_or(0);
        let mut reply = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\n\
             Content-Length: {length}\r\nETag: {etag}\r\n"
        );
        if let (true, Some(end)) = (head.range.is_some(), end) {
            reply.push_str(&format!("Content-Range: bytes {start}-{end}/{total}\r\n"));
        }
        reply.push_str("\r\n");
        if stream.write_all(reply.as_bytes()).is_err() {
            return;
        }
        let slow = state.slow_start.load(Ordering::SeqCst) == start && head.range.is_some();
        if !send_body(&mut stream, state, start, length, slow) {
            return;
        }
    }
}

fn send_body(stream: &mut TcpStream, state: &State, start: u64, length: u64, slow: bool) -> bool {
    let mut buf = vec![0u8; CHUNK];
    let began = Instant::now();
    let mut sent = 0u64;
    while sent < length {
        let n = (length - sent).min(CHUNK as u64) as usize;
        fill(start + sent, &mut buf[..n]);
        if stream.write_all(&buf[..n]).is_err() {
            return false;
        }
        sent += n as u64;
        let bps = if slow {
            state.slow_bps.load(Ordering::SeqCst)
        } else {
            state.per_conn_bps.load(Ordering::SeqCst)
        };
        if bps > 0 {
            let due = Duration::from_secs_f64(sent as f64 / bps as f64);
            let elapsed = began.elapsed();
            if due > elapsed {
                thread::sleep(due - elapsed);
            }
        }
        if state.stop.load(Ordering::SeqCst) {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pattern_is_offset_dependent_and_fill_is_position_independent() {
        let mut whole = vec![0u8; 3 * P + 17];
        fill(0, &mut whole);
        let mut part = vec![0u8; 1000];
        fill(2 * P as u64 - 5, &mut part);
        assert_eq!(&whole[2 * P - 5..2 * P + 995], &part[..]);
        // Same table index, different cycle: different byte.
        assert_ne!(whole[3], whole[P + 3]);
    }
}
