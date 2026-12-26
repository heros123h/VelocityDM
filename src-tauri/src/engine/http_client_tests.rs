//! CORE-05B Wave 1 — download client policy tests (TDD RED).
//!
//! Gate: `cargo test --offline -p velocitydm http_client`.
//!
//! Pure tests cover URL validation and timeout configuration. Wire tests use
//! finite one-shot HTTP/1.1 fixtures on `127.0.0.1:0` only: every server step
//! is time-bounded, server threads are detached and report over a channel with
//! a timeout, and every fixture response carries `Connection: close` so each
//! client request uses a fresh, observable connection. No external traffic.
//!
//! Not covered here, on purpose (no deterministic local check without
//! mutating process-global state or adding dependencies):
//! - ambient proxy: would require setting `HTTP_PROXY`/`ALL_PROXY` for the
//!   whole test process (racy with parallel tests) or OS proxy settings;
//! - TLS verification: would require a certificate fixture and a TLS server;
//! - connect timeout: would require a non-routable/blackhole address.

use std::future::Future;
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use reqwest::header::{CONTENT_ENCODING, LOCATION};
use reqwest::{StatusCode, Url};

use super::http_client::{
    build_download_client, validate_download_url, ClientPolicyError, TimeoutKind,
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// How long a fixture waits for each expected connection.
const ACCEPT_TIMEOUT: Duration = Duration::from_secs(3);
/// Per-operation socket read/write timeout on the server side.
const IO_TIMEOUT: Duration = Duration::from_secs(2);
/// After the scripted steps, how long the fixture watches for extra connections.
const EXTRA_WINDOW: Duration = Duration::from_millis(300);
/// How long a sentinel (redirect target) waits for a connection when checked.
const SENTINEL_WINDOW: Duration = Duration::from_millis(200);
/// How long a fixture keeps a connection open after responding.
const CLOSE_GRACE: Duration = Duration::from_millis(500);
/// Upper bound on waiting for a fixture report.
const REPORT_TIMEOUT: Duration = Duration::from_secs(15);
const POLL: Duration = Duration::from_millis(20);
const MAX_REQUEST_HEAD: usize = 16 * 1024;

const PATH: &str = "/files/sample.bin";

/// Generous client timeouts for wire tests that are not about timeouts.
const CONNECT: Duration = Duration::from_secs(2);
const READ: Duration = Duration::from_secs(3);
const TOTAL: Duration = Duration::from_secs(5);

/// Read-stall fixture: the server goes silent for `STALL_HOLD`; the client's
/// read timeout is far shorter, so only a working read timeout ends it early.
const STALL_READ_TIMEOUT: Duration = Duration::from_millis(300);
const STALL_HOLD: Duration = Duration::from_secs(4);
const STALL_BUDGET: Duration = Duration::from_secs(2);

/// Trickle fixture: one byte every `TRICKLE_INTERVAL` (well inside the read
/// timeout) for `TRICKLE_FOR`; only the total timeout can end it early.
const TRICKLE_INTERVAL: Duration = Duration::from_millis(100);
const TRICKLE_FOR: Duration = Duration::from_secs(4);
const TRICKLE_READ_TIMEOUT: Duration = Duration::from_millis(500);
const TRICKLE_TOTAL_TIMEOUT: Duration = Duration::from_secs(1);
const TRICKLE_BUDGET: Duration = Duration::from_secs(3);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn block_on<F: Future>(future: F) -> F::Output {
    tauri::async_runtime::block_on(future)
}

fn url(s: &str) -> Url {
    Url::parse(s).unwrap_or_else(|e| panic!("fixture URL {s:?} must parse: {e}"))
}

fn policy_client(connect: Duration, read: Duration, total: Duration) -> reqwest::Client {
    build_download_client(connect, read, total)
        .unwrap_or_else(|e| panic!("build_download_client({connect:?}, {read:?}, {total:?}) must succeed: {e:?}"))
}

fn response(status_line: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status_line}\r\nConnection: close\r\n").into_bytes();
    for (name, value) in headers {
        out.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body);
    out
}

struct SeenRequest {
    request_line: String,
    headers: Vec<(String, String)>,
}

impl SeenRequest {
    fn parse(raw: &[u8]) -> Self {
        assert!(
            raw.ends_with(b"\r\n\r\n"),
            "incomplete request head: {:?}",
            String::from_utf8_lossy(raw)
        );
        let text = String::from_utf8_lossy(raw);
        let mut lines = text.split("\r\n");
        let request_line = lines.next().unwrap_or_default().to_owned();
        let headers = lines
            .filter(|line| !line.is_empty())
            .map(|line| {
                let (name, value) = line.split_once(':').unwrap_or((line, ""));
                (name.trim().to_ascii_lowercase(), value.trim().to_owned())
            })
            .collect();
        Self {
            request_line,
            headers,
        }
    }

    fn values(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Bounded scripted loopback fixture
// ---------------------------------------------------------------------------

/// What the fixture does on one accepted connection, after reading the
/// request head.
enum Step {
    /// Write the bytes, then close after a short grace period.
    Respond(Vec<u8>),
    /// Send nothing; hold the connection open for the duration.
    Silent(Duration),
    /// Write the bytes, then go silent with the connection open.
    StallAfter(Vec<u8>, Duration),
    /// Write `head`, then one body byte per `interval` for `duration`.
    Trickle {
        head: Vec<u8>,
        interval: Duration,
        duration: Duration,
    },
}

struct Report {
    /// Raw request heads, one per scripted connection that arrived.
    requests: Vec<Vec<u8>>,
    /// A connection arrived after the script was exhausted.
    extra_connection: bool,
}

struct Fixture {
    origin: String,
    report: Receiver<Report>,
}

impl Fixture {
    fn start(steps: Vec<Step>) -> Self {
        let listener = bind_loopback();
        let origin = format!(
            "http://{}",
            listener.local_addr().expect("listener local addr")
        );
        let (tx, rx) = mpsc::channel();
        // Detached on purpose: never joined, every step is time-bounded.
        thread::spawn(move || {
            let report = serve(&listener, steps);
            let _ = tx.send(report);
        });
        Self { origin, report: rx }
    }

    fn url(&self, path: &str) -> Url {
        url(&format!("{}{path}", self.origin))
    }

    fn finish(self) -> Report {
        self.report
            .recv_timeout(REPORT_TIMEOUT)
            .expect("loopback fixture did not report within its bounded window")
    }
}

/// A listener nobody serves; used as a redirect target that must not be hit.
struct Sentinel {
    listener: TcpListener,
    url: Url,
}

impl Sentinel {
    fn new() -> Self {
        let listener = bind_loopback();
        let addr = listener.local_addr().expect("sentinel local addr");
        let url = url(&format!("http://{addr}/redirect-target.bin"));
        Self { listener, url }
    }

    /// Whether any client connected. A client that followed the redirect has
    /// already connected (kernel backlog) before its request could return.
    fn was_contacted(&self) -> bool {
        accept_before(&self.listener, Instant::now() + SENTINEL_WINDOW).is_some()
    }
}

fn bind_loopback() -> TcpListener {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
    listener
        .set_nonblocking(true)
        .expect("set listener non-blocking");
    listener
}

fn accept_before(listener: &TcpListener, deadline: Instant) -> Option<TcpStream> {
    loop {
        if let Ok((stream, _)) = listener.accept() {
            return Some(stream);
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(POLL);
    }
}

fn serve(listener: &TcpListener, steps: Vec<Step>) -> Report {
    let mut requests = Vec::new();
    for step in steps {
        let Some(mut stream) = accept_before(listener, Instant::now() + ACCEPT_TIMEOUT) else {
            return Report {
                requests,
                extra_connection: false,
            };
        };
        // Accepted sockets can inherit non-blocking mode (Windows).
        stream
            .set_nonblocking(false)
            .expect("set accepted stream blocking");
        stream
            .set_read_timeout(Some(IO_TIMEOUT))
            .expect("set read timeout");
        stream
            .set_write_timeout(Some(IO_TIMEOUT))
            .expect("set write timeout");

        requests.push(read_request_head(&mut stream));
        match step {
            Step::Respond(bytes) => {
                let _ = stream.write_all(&bytes);
                let _ = stream.flush();
                hold_open(&mut stream, CLOSE_GRACE);
            }
            Step::Silent(hold) => hold_open(&mut stream, hold),
            Step::StallAfter(bytes, hold) => {
                let _ = stream.write_all(&bytes);
                let _ = stream.flush();
                hold_open(&mut stream, hold);
            }
            Step::Trickle {
                head,
                interval,
                duration,
            } => {
                let _ = stream.write_all(&head);
                let _ = stream.flush();
                let deadline = Instant::now() + duration;
                while Instant::now() < deadline {
                    thread::sleep(interval);
                    if stream.write_all(b"x").is_err() || stream.flush().is_err() {
                        break;
                    }
                }
            }
        }
    }
    let extra_connection = accept_before(listener, Instant::now() + EXTRA_WINDOW).is_some();
    Report {
        requests,
        extra_connection,
    }
}

fn read_request_head(stream: &mut TcpStream) -> Vec<u8> {
    let deadline = Instant::now() + IO_TIMEOUT;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            buf.truncate(end + 4);
            return buf;
        }
        if Instant::now() >= deadline || buf.len() >= MAX_REQUEST_HEAD {
            return buf;
        }
        match stream.read(&mut chunk) {
            Ok(0) => return buf,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(_) => return buf,
        }
    }
}

/// Keep the connection open without writing until `hold` elapses or the peer
/// closes. Incoming bytes are discarded.
fn hold_open(stream: &mut TcpStream, hold: Duration) {
    let _ = stream.set_read_timeout(Some(POLL));
    let deadline = Instant::now() + hold;
    let mut chunk = [0u8; 1024];
    while Instant::now() < deadline {
        match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(_) => {}
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) => {}
            Err(_) => return,
        }
    }
}

// ---------------------------------------------------------------------------
// URL validation
// ---------------------------------------------------------------------------

#[test]
fn validate_accepts_plain_http_and_https() {
    for s in [
        "http://example.com/file.bin",
        "https://example.com/file.bin",
        "HTTPS://EXAMPLE.COM/Upper.bin",
        "http://example.com:8080/a/b.iso?token=abc&x=1#frag",
        "https://downloads.example.org/path%20with%20space.zip",
        "https://[2001:db8::1]:8443/x.bin",
        "http://xn--bcher-kva.example/file",
    ] {
        let result = validate_download_url(&url(s));
        assert!(
            matches!(result, Ok(())),
            "{s}: expected Ok(()), got {result:?}"
        );
    }
}

#[test]
fn validate_does_not_block_private_loopback_or_local_hosts() {
    // Desktop user, explicit URL: home NAS, router, local dev servers are fine.
    for s in [
        "http://127.0.0.1:8080/x.bin",
        "http://localhost/x.bin",
        "http://[::1]:9000/x.bin",
        "http://10.0.0.5/x.bin",
        "http://172.16.0.1/x.bin",
        "http://192.168.1.20/share/x.bin",
        "http://169.254.10.10/x.bin",
        "https://nas.local/x.bin",
        "http://intranet/x.bin",
    ] {
        let result = validate_download_url(&url(s));
        assert!(
            matches!(result, Ok(())),
            "{s}: private/local hosts must not be blocked, got {result:?}"
        );
    }
}

#[test]
fn validate_rejects_non_http_schemes() {
    // (url, scheme as reported by the url crate)
    let cases = [
        ("ftp://example.com/file.bin", "ftp"),
        ("sftp://example.com/file.bin", "sftp"),
        ("file://server/share/file.bin", "file"),
        ("file:///C:/Users/file.bin", "file"),
        ("ws://example.com/socket", "ws"),
        ("wss://example.com/socket", "wss"),
        ("gopher://example.com/1", "gopher"),
        ("data:text/plain,hello", "data"),
        ("mailto:someone@example.com", "mailto"),
        ("javascript:alert(1)", "javascript"),
        // Precedence: scheme is checked before userinfo.
        ("ftp://alice:hunter2@example.com/file.bin", "ftp"),
    ];
    for (s, expected) in cases {
        match validate_download_url(&url(s)) {
            Err(ClientPolicyError::UnsupportedScheme { scheme }) => {
                assert_eq!(scheme, expected, "{s}: reported scheme")
            }
            other => panic!("{s}: expected UnsupportedScheme({expected}), got {other:?}"),
        }
    }
}

#[test]
fn validate_rejects_any_userinfo_without_echoing_it() {
    for s in [
        "http://alice@example.com/file.bin",
        "http://alice:hunter2@example.com/file.bin",
        "https://:hunter2@example.com/file.bin",
        "https://alice:@example.com/file.bin",
        "https://%61lice:hunter2%40x@example.com/file.bin",
        "http://alice:hunter2@127.0.0.1:8080/file.bin",
    ] {
        match validate_download_url(&url(s)) {
            Err(err @ ClientPolicyError::Credentials) => {
                let shown = format!("{err} / {err:?}");
                for secret in ["alice", "%61lice", "hunter2"] {
                    assert!(
                        !shown.contains(secret),
                        "{s}: error must not echo credentials, got {shown:?}"
                    );
                }
            }
            other => panic!("{s}: expected Credentials, got {other:?}"),
        }
    }
}

#[test]
fn validate_premise_http_urls_with_empty_host_do_not_parse() {
    // Premise guard (passes in RED by design): the url crate refuses empty
    // hosts for special schemes, so `EmptyHost` is a defensive check for
    // http(s). If this ever starts parsing, the validator must reject it.
    for s in ["http://", "https://", "http://:80/x", "https://@/x", "http://?x"] {
        if let Ok(parsed) = Url::parse(s) {
            let result = validate_download_url(&parsed);
            assert!(
                matches!(result, Err(ClientPolicyError::EmptyHost)),
                "{s} parsed as {parsed}; expected EmptyHost, got {result:?}"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Timeout configuration
// ---------------------------------------------------------------------------

fn expect_zero_timeout(c: Duration, r: Duration, t: Duration, kind: TimeoutKind) {
    match build_download_client(c, r, t) {
        Err(ClientPolicyError::ZeroTimeout(got)) => {
            assert_eq!(got, kind, "({c:?}, {r:?}, {t:?})")
        }
        other => panic!("({c:?}, {r:?}, {t:?}): expected ZeroTimeout({kind:?}), got {other:?}"),
    }
}

fn expect_exceeds_total(c: Duration, r: Duration, t: Duration, kind: TimeoutKind) {
    match build_download_client(c, r, t) {
        Err(ClientPolicyError::TimeoutExceedsTotal(got)) => {
            assert_eq!(got, kind, "({c:?}, {r:?}, {t:?})")
        }
        other => panic!(
            "({c:?}, {r:?}, {t:?}): expected TimeoutExceedsTotal({kind:?}), got {other:?}"
        ),
    }
}

#[test]
fn build_rejects_zero_timeouts() {
    let one = Duration::from_secs(1);
    let zero = Duration::ZERO;
    expect_zero_timeout(zero, one, one, TimeoutKind::Connect);
    expect_zero_timeout(one, zero, one, TimeoutKind::Read);
    expect_zero_timeout(one, one, zero, TimeoutKind::Total);
    // Precedence: zero checks run connect, read, total.
    expect_zero_timeout(zero, zero, zero, TimeoutKind::Connect);
    expect_zero_timeout(one, zero, zero, TimeoutKind::Read);
}

#[test]
fn build_rejects_connect_or_read_longer_than_total() {
    let total = Duration::from_secs(10);
    let longer = total + Duration::from_millis(1);
    let ok = Duration::from_secs(1);
    expect_exceeds_total(longer, ok, total, TimeoutKind::Connect);
    expect_exceeds_total(ok, longer, total, TimeoutKind::Read);
    expect_exceeds_total(longer, longer, total, TimeoutKind::Connect);
    // A zero elsewhere wins over ordering.
    expect_zero_timeout(longer, ok, Duration::ZERO, TimeoutKind::Total);
}

#[test]
fn build_accepts_explicit_valid_timeouts() {
    let cases = [
        (CONNECT, READ, TOTAL),
        // Equal to total is allowed.
        (TOTAL, TOTAL, TOTAL),
        (Duration::from_millis(1), Duration::from_millis(1), Duration::from_millis(1)),
        (
            Duration::from_secs(30),
            Duration::from_secs(60),
            Duration::from_secs(24 * 60 * 60),
        ),
    ];
    for (c, r, t) in cases {
        let result = block_on(async move { build_download_client(c, r, t) });
        assert!(
            result.is_ok(),
            "({c:?}, {r:?}, {t:?}): expected Ok(client), got {result:?}"
        );
    }
}

// ---------------------------------------------------------------------------
// Redirects are never followed
// ---------------------------------------------------------------------------

/// Serve one redirect pointing at a sentinel and check nothing followed it.
fn check_redirect_not_followed(status_line: &str, expected: StatusCode) {
    let sentinel = Sentinel::new();
    let location = sentinel.url.to_string();
    let fixture = Fixture::start(vec![Step::Respond(response(
        status_line,
        &[("Location", location.as_str()), ("Content-Length", "0")],
        b"",
    ))]);
    let request_url = fixture.url(PATH);

    let outcome = block_on({
        let request_url = request_url.clone();
        async move {
            let client = policy_client(CONNECT, READ, TOTAL);
            client.get(request_url).send().await
        }
    });
    let contacted = sentinel.was_contacted();
    let report = fixture.finish();

    let response = outcome
        .unwrap_or_else(|e| panic!("{status_line}: expected the 3xx response, got {e:?}"));
    assert_eq!(response.status(), expected, "{status_line}: status");
    assert_eq!(
        response.headers().get(LOCATION).map(|v| v.as_bytes()),
        Some(location.as_bytes()),
        "{status_line}: Location header must be returned untouched"
    );
    assert_eq!(response.url(), &request_url, "{status_line}: final URL");
    assert!(!contacted, "{status_line}: redirect target was visited");
    assert_eq!(report.requests.len(), 1, "{status_line}: request count");
    assert!(
        !report.extra_connection,
        "{status_line}: client made another request to the origin"
    );
}

#[test]
fn redirect_302_on_loopback_stays_302_without_visiting_target() {
    check_redirect_not_followed("302 Found", StatusCode::FOUND);
}

#[test]
fn redirect_other_3xx_statuses_are_not_followed() {
    for (line, code) in [
        ("301 Moved Permanently", StatusCode::MOVED_PERMANENTLY),
        ("303 See Other", StatusCode::SEE_OTHER),
        ("307 Temporary Redirect", StatusCode::TEMPORARY_REDIRECT),
        ("308 Permanent Redirect", StatusCode::PERMANENT_REDIRECT),
    ] {
        check_redirect_not_followed(line, code);
    }
}

// ---------------------------------------------------------------------------
// Request shape: no default headers, cookies or decompression
// ---------------------------------------------------------------------------

#[test]
fn request_carries_no_default_headers() {
    let fixture = Fixture::start(vec![Step::Respond(response(
        "200 OK",
        &[("Content-Length", "2")],
        b"ok",
    ))]);
    let request_url = fixture.url(PATH);
    let host = format!(
        "{}:{}",
        request_url.host_str().expect("fixture host"),
        request_url.port().expect("fixture port")
    );

    let outcome = block_on(async move {
        let client = policy_client(CONNECT, READ, TOTAL);
        let response = client.get(request_url).send().await?;
        response.bytes().await
    });
    let report = fixture.finish();

    assert_eq!(report.requests.len(), 1, "request count");
    let req = SeenRequest::parse(&report.requests[0]);
    assert_eq!(req.request_line, format!("GET {PATH} HTTP/1.1"));
    assert_eq!(req.values("host"), [host.as_str()], "Host header");
    // Only Host, plus the `Accept: */*` reqwest always inserts, may appear.
    for (name, value) in &req.headers {
        match name.as_str() {
            "host" => {}
            "accept" => assert_eq!(value, "*/*", "unexpected Accept value"),
            other => panic!("unexpected default header `{other}: {value}`"),
        }
    }
    let body = outcome.unwrap_or_else(|e| panic!("expected body, got {e:?}"));
    assert_eq!(&body[..], b"ok");
}

#[test]
fn cookies_are_not_stored_or_replayed() {
    let fixture = Fixture::start(vec![
        Step::Respond(response(
            "200 OK",
            &[
                ("Set-Cookie", "sid=s3cr3t; Path=/"),
                ("Set-Cookie", "pref=1; Path=/; Max-Age=3600"),
                ("Content-Length", "2"),
            ],
            b"ok",
        )),
        Step::Respond(response("200 OK", &[("Content-Length", "2")], b"ok")),
    ]);
    let request_url = fixture.url(PATH);

    let outcome = block_on(async move {
        let client = policy_client(CONNECT, READ, TOTAL);
        for _ in 0..2 {
            let response = client.get(request_url.clone()).send().await?;
            response.bytes().await?;
        }
        Ok::<_, reqwest::Error>(())
    });
    let report = fixture.finish();

    outcome.unwrap_or_else(|e| panic!("both requests must succeed, got {e:?}"));
    assert_eq!(report.requests.len(), 2, "request count");
    for (i, raw) in report.requests.iter().enumerate() {
        let req = SeenRequest::parse(raw);
        assert!(
            req.values("cookie").is_empty(),
            "request {i} replayed cookies: {:?}",
            req.values("cookie")
        );
    }
}

#[test]
fn body_is_not_transparently_decompressed() {
    // Declares gzip but is not gzip: a decoding client would error or alter it.
    let raw_body: &[u8] = b"\x1f\x8b\x08\x00not-really-gzip-payload";
    let length = raw_body.len().to_string();
    let fixture = Fixture::start(vec![Step::Respond(response(
        "200 OK",
        &[
            ("Content-Encoding", "gzip"),
            ("Content-Length", length.as_str()),
        ],
        raw_body,
    ))]);
    let request_url = fixture.url(PATH);

    let outcome = block_on(async move {
        let client = policy_client(CONNECT, READ, TOTAL);
        let response = client.get(request_url).send().await?;
        let encoding = response.headers().get(CONTENT_ENCODING).cloned();
        let body = response.bytes().await?;
        Ok::<_, reqwest::Error>((encoding, body))
    });
    let report = fixture.finish();

    let (encoding, body) = outcome.unwrap_or_else(|e| panic!("expected raw body, got {e:?}"));
    assert_eq!(
        encoding.as_ref().map(|v| v.as_bytes()),
        Some(&b"gzip"[..]),
        "Content-Encoding must be passed through"
    );
    assert_eq!(&body[..], raw_body, "body must be the raw wire bytes");
    assert_eq!(report.requests.len(), 1, "request count");
    let req = SeenRequest::parse(&report.requests[0]);
    assert!(
        req.values("accept-encoding").is_empty(),
        "client must not advertise Accept-Encoding: {:?}",
        req.values("accept-encoding")
    );
}

// ---------------------------------------------------------------------------
// Timeouts on the wire (deterministic stalls)
// ---------------------------------------------------------------------------

#[test]
fn read_timeout_fires_when_response_head_stalls() {
    let fixture = Fixture::start(vec![Step::Silent(STALL_HOLD)]);
    let request_url = fixture.url(PATH);

    let (outcome, elapsed) = block_on(async move {
        let client = policy_client(CONNECT, STALL_READ_TIMEOUT, TOTAL);
        let started = Instant::now();
        let outcome = client.get(request_url).send().await;
        (outcome, started.elapsed())
    });
    let report = fixture.finish();

    let err = match outcome {
        Ok(response) => panic!("silent server must not yield a response: {response:?}"),
        Err(err) => err,
    };
    assert!(err.is_timeout(), "expected a timeout error, got {err:?}");
    assert!(
        elapsed < STALL_BUDGET,
        "read timeout {STALL_READ_TIMEOUT:?} took {elapsed:?} to fire"
    );
    assert_eq!(report.requests.len(), 1, "request count");
}

#[test]
fn read_timeout_fires_when_body_stalls() {
    // Head plus 4 of 16 declared bytes, then silence with the socket open.
    let fixture = Fixture::start(vec![Step::StallAfter(
        response("200 OK", &[("Content-Length", "16")], b"0123"),
        STALL_HOLD,
    )]);
    let request_url = fixture.url(PATH);

    let (outcome, elapsed) = block_on(async move {
        let client = policy_client(CONNECT, STALL_READ_TIMEOUT, TOTAL);
        let response = client
            .get(request_url)
            .send()
            .await
            .unwrap_or_else(|e| panic!("head arrives before the stall, got {e:?}"));
        assert_eq!(response.status(), StatusCode::OK);
        let started = Instant::now();
        let outcome = response.bytes().await;
        (outcome, started.elapsed())
    });
    let report = fixture.finish();

    let err = match outcome {
        Ok(body) => panic!("stalled body must not complete, got {} bytes", body.len()),
        Err(err) => err,
    };
    assert!(err.is_timeout(), "expected a timeout error, got {err:?}");
    assert!(
        elapsed < STALL_BUDGET,
        "read timeout {STALL_READ_TIMEOUT:?} took {elapsed:?} to fire"
    );
    assert_eq!(report.requests.len(), 1, "request count");
}

#[test]
fn total_timeout_bounds_a_trickling_body() {
    // Bytes arrive every 100 ms, so the 500 ms read timeout never fires; only
    // the 1 s total timeout can end the transfer before the 4 s trickle does.
    let fixture = Fixture::start(vec![Step::Trickle {
        head: response("200 OK", &[("Content-Length", "100000")], b""),
        interval: TRICKLE_INTERVAL,
        duration: TRICKLE_FOR,
    }]);
    let request_url = fixture.url(PATH);

    // Connect must not exceed total under the client policy; loopback connects
    // are near-instant, so a local 750 ms connect timeout is ample.
    let trickle_connect = Duration::from_millis(750);

    let (outcome, elapsed) = block_on(async move {
        let client = policy_client(trickle_connect, TRICKLE_READ_TIMEOUT, TRICKLE_TOTAL_TIMEOUT);
        let started = Instant::now();
        let outcome = async {
            let response = client.get(request_url).send().await?;
            response.bytes().await
        }
        .await;
        (outcome, started.elapsed())
    });
    let report = fixture.finish();

    let err = match outcome {
        Ok(body) => panic!("trickle must not complete, got {} bytes", body.len()),
        Err(err) => err,
    };
    assert!(err.is_timeout(), "expected a timeout error, got {err:?}");
    assert!(
        elapsed >= TRICKLE_TOTAL_TIMEOUT - Duration::from_millis(200),
        "total timeout fired too early ({elapsed:?}); was the read timeout used instead?"
    );
    assert!(
        elapsed < TRICKLE_BUDGET,
        "total timeout {TRICKLE_TOTAL_TIMEOUT:?} took {elapsed:?} to fire"
    );
    assert_eq!(report.requests.len(), 1, "request count");
}
