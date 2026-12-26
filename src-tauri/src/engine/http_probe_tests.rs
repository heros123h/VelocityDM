//! CORE-02 Wave 1 — HTTP probe transport, loopback integration tests (TDD RED).
//!
//! Gate: `cargo test --offline -p velocitydm http_probe`.
//!
//! Every test runs a one-shot HTTP/1.1 server on a std `TcpListener` bound to
//! `127.0.0.1:0`. All server I/O is bounded (accept deadline, read/write
//! timeouts, fixed hold window) and the server thread is never joined: the test
//! waits for its report on a channel with a timeout. The injected client has a
//! total timeout, so a probe that tries to stream the body fails instead of
//! hanging.
//!
//! "Body never polled" is checked by declaring a body that the server never
//! sends (or withholds) while it holds the connection open: a probe that reads
//! the body stalls until the hold window ends and then errors (incomplete
//! body), and any further request on the same or a new connection is reported
//! as extra activity.
//!
//! The withheld-body fixture makes this explicit for a successful 206: the
//! server writes only the response head and sends no body bytes until the test
//! signals, over a channel, that `probe()` has already returned. The server's
//! wait for that signal is bounded and shorter than the client timeout, so a
//! probe that polls the body fails instead of hanging.

use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant};

use super::http_probe::{probe, probe_with_identity, ProbeIdentity};
use super::probe::{classify, ProbeDecision};
use super::segment_transfer::StrongEtag;

/// How long the server waits for the probe to connect.
const ACCEPT_TIMEOUT: Duration = Duration::from_secs(3);
/// Per-operation socket read/write timeout on the server side.
const IO_TIMEOUT: Duration = Duration::from_secs(2);
/// How long the server holds the connection after responding, watching for
/// extra requests and keeping an unsent body "pending".
const HOLD_WINDOW: Duration = Duration::from_secs(2);
/// A probe that only reads the response head must finish well inside this.
const PROBE_BUDGET: Duration = Duration::from_secs(1);
/// Total timeout configured on the injected client.
const CLIENT_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the withheld-body server waits for the "probe returned" signal
/// before giving up and closing without sending any body. Shorter than
/// `CLIENT_TIMEOUT`, so a body-polling probe sees an incomplete body error.
const WITHHOLD_TIMEOUT: Duration = Duration::from_secs(3);
/// Upper bound on waiting for the server report.
const REPORT_TIMEOUT: Duration = Duration::from_secs(15);
const POLL: Duration = Duration::from_millis(20);
const MAX_REQUEST_HEAD: usize = 16 * 1024;

const PROBE_PATH: &str = "/media/sample.bin";
/// Declared size of "media" bodies that are never actually sent.
const LARGE: u64 = 64 * 1024 * 1024;
const LARGE_STR: &str = "67108864";

type ProbeResult = Result<ProbeDecision, reqwest::Error>;

// ---------------------------------------------------------------------------
// Bounded one-shot loopback server
// ---------------------------------------------------------------------------

struct Report {
    /// Raw request head (through the blank line), or `None` if nobody connected.
    request: Option<Vec<u8>>,
    /// Any bytes after the first request head, or a second connection.
    extra_activity: bool,
}

struct TestServer {
    url: reqwest::Url,
    report: Receiver<Report>,
}

impl TestServer {
    /// Serve `response` (raw bytes) to the first connection. An empty
    /// `response` means: read the request, then close without answering.
    fn start(response: Vec<u8>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
        listener
            .set_nonblocking(true)
            .expect("set listener non-blocking");
        let port = listener.local_addr().expect("listener local addr").port();
        let url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}{PROBE_PATH}"))
            .expect("loopback url");
        let (tx, rx) = mpsc::channel();
        // Detached on purpose: never joined, every step below is time-bounded.
        thread::spawn(move || {
            let report = serve_once(&listener, &response);
            let _ = tx.send(report);
        });
        Self { url, report: rx }
    }

    fn finish(self) -> Report {
        self.report
            .recv_timeout(REPORT_TIMEOUT)
            .expect("loopback server did not report within its bounded window")
    }
}

/// Accept the first connection within `ACCEPT_TIMEOUT` and configure it for
/// bounded blocking I/O.
fn accept_configured(listener: &TcpListener) -> Option<TcpStream> {
    let stream = accept_before(listener, Instant::now() + ACCEPT_TIMEOUT)?;
    // Accepted sockets can inherit non-blocking mode (Windows); force blocking
    // with explicit timeouts.
    stream
        .set_nonblocking(false)
        .expect("set accepted stream blocking");
    stream
        .set_read_timeout(Some(IO_TIMEOUT))
        .expect("set read timeout");
    stream
        .set_write_timeout(Some(IO_TIMEOUT))
        .expect("set write timeout");
    Some(stream)
}

fn serve_once(listener: &TcpListener, response: &[u8]) -> Report {
    let Some(mut stream) = accept_configured(listener) else {
        return Report {
            request: None,
            extra_activity: false,
        };
    };

    let (head, pipelined) = read_request_head(&mut stream);
    if response.is_empty() {
        drop(stream);
        return Report {
            request: Some(head),
            extra_activity: pipelined,
        };
    }
    let _ = stream.write_all(response);
    let _ = stream.flush();
    let extra = watch_for_more(listener, &mut stream);
    Report {
        request: Some(head),
        extra_activity: pipelined || extra,
    }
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

fn find_head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4)
}

/// Read until the end of the request head. Returns the head and whether any
/// bytes followed it (a GET probe carries no body).
fn read_request_head(stream: &mut TcpStream) -> (Vec<u8>, bool) {
    let deadline = Instant::now() + IO_TIMEOUT;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(end) = find_head_end(&buf) {
            let extra = buf.len() > end;
            buf.truncate(end);
            return (buf, extra);
        }
        if Instant::now() >= deadline || buf.len() >= MAX_REQUEST_HEAD {
            return (buf, false);
        }
        match stream.read(&mut chunk) {
            Ok(0) => return (buf, false),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(_) => return (buf, false),
        }
    }
}

/// Hold the connection for `HOLD_WINDOW`, reporting any further bytes from
/// the client or any new connection on the listener.
fn watch_for_more(listener: &TcpListener, stream: &mut TcpStream) -> bool {
    let _ = stream.set_read_timeout(Some(POLL));
    let deadline = Instant::now() + HOLD_WINDOW;
    let mut chunk = [0u8; 1024];
    let mut peer_open = true;
    while Instant::now() < deadline {
        if peer_open {
            match stream.read(&mut chunk) {
                Ok(0) => peer_open = false,
                Ok(_) => return true,
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                    ) => {}
                Err(_) => peer_open = false,
            }
        } else {
            thread::sleep(POLL);
        }
        if listener.accept().is_ok() {
            return true;
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Bounded one-shot loopback server that withholds the body
// ---------------------------------------------------------------------------

struct WithheldReport {
    report: Report,
    /// The full response head was written and flushed.
    head_sent: bool,
    /// The test signalled "probe returned" before `WITHHOLD_TIMEOUT`, while no
    /// body byte had been written yet.
    released_by_probe: bool,
}

struct WithholdingServer {
    url: reqwest::Url,
    release: Sender<()>,
    report: Receiver<WithheldReport>,
}

impl WithholdingServer {
    /// Write `head` (status line + headers + blank line) to the first
    /// connection, then send no body bytes until [`Self::release`] is called.
    /// Only after release is `body` written (best effort).
    fn start(head: Vec<u8>, body: Vec<u8>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
        listener
            .set_nonblocking(true)
            .expect("set listener non-blocking");
        let port = listener.local_addr().expect("listener local addr").port();
        let url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}{PROBE_PATH}"))
            .expect("loopback url");
        let (release_tx, release_rx) = mpsc::channel();
        let (report_tx, report_rx) = mpsc::channel();
        // Detached on purpose: never joined, every step below is time-bounded.
        // If the test panics, `release_tx` is dropped and the wait ends at once.
        thread::spawn(move || {
            let report = serve_withholding_body(&listener, &head, &body, &release_rx);
            let _ = report_tx.send(report);
        });
        Self {
            url,
            release: release_tx,
            report: report_rx,
        }
    }

    /// Signal that `probe()` has returned; the server may now send the body.
    fn release(&self) {
        let _ = self.release.send(());
    }

    fn finish(self) -> WithheldReport {
        self.report
            .recv_timeout(REPORT_TIMEOUT)
            .expect("withholding server did not report within its bounded window")
    }
}

fn serve_withholding_body(
    listener: &TcpListener,
    head: &[u8],
    body: &[u8],
    release: &Receiver<()>,
) -> WithheldReport {
    let Some(mut stream) = accept_configured(listener) else {
        return WithheldReport {
            report: Report {
                request: None,
                extra_activity: false,
            },
            head_sent: false,
            released_by_probe: false,
        };
    };

    let (request, pipelined) = read_request_head(&mut stream);
    let head_sent = stream.write_all(head).is_ok() && stream.flush().is_ok();

    // Withhold every body byte until the test says probe() has returned.
    // Bounded: times out, or ends immediately if the sender is dropped.
    let released_by_probe = release.recv_timeout(WITHHOLD_TIMEOUT).is_ok();
    if !released_by_probe {
        // Close without any body: a body-polling probe gets an incomplete body.
        drop(stream);
        return WithheldReport {
            report: Report {
                request: Some(request),
                extra_activity: pipelined,
            },
            head_sent,
            released_by_probe,
        };
    }

    // The probe is done; the peer may already have closed, so ignore errors.
    let _ = stream.write_all(body);
    let _ = stream.flush();
    let extra = watch_for_more(listener, &mut stream);
    WithheldReport {
        report: Report {
            request: Some(request),
            extra_activity: pipelined || extra,
        },
        head_sent,
        released_by_probe,
    }
}

// ---------------------------------------------------------------------------
// Response builders
// ---------------------------------------------------------------------------

fn response(status_line: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status_line}\r\n").into_bytes();
    for (name, value) in headers {
        out.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body);
    out
}

// ---------------------------------------------------------------------------
// Probe driver and request assertions
// ---------------------------------------------------------------------------

struct SeenRequest {
    request_line: String,
    headers: Vec<(String, String)>,
}

impl SeenRequest {
    fn parse(raw: &[u8]) -> Self {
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

fn run_probe(url: reqwest::Url) -> (ProbeResult, Duration) {
    tauri::async_runtime::block_on(async move {
        let client = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(IO_TIMEOUT)
            .timeout(CLIENT_TIMEOUT)
            .build()
            .expect("build injected reqwest client");
        let started = Instant::now();
        let result = probe(&client, url).await;
        (result, started.elapsed())
    })
}

/// Asserts the server saw exactly one well-formed probe request and nothing
/// else. Checked before the decision so the RED failure is "no request sent".
fn expect_single_probe_request(report: &Report) -> SeenRequest {
    let raw = report
        .request
        .as_deref()
        .expect("probe never connected to the loopback server: no HTTP request was sent");
    assert!(
        raw.ends_with(b"\r\n\r\n"),
        "incomplete request head: {:?}",
        String::from_utf8_lossy(raw)
    );
    let req = SeenRequest::parse(raw);
    assert_eq!(req.request_line, format!("GET {PROBE_PATH} HTTP/1.1"));
    assert_eq!(req.values("range"), ["bytes=0-0"], "Range header");
    assert_eq!(
        req.values("accept-encoding"),
        ["identity"],
        "Accept-Encoding header"
    );
    for forbidden in ["cookie", "authorization", "proxy-authorization"] {
        assert!(
            req.values(forbidden).is_empty(),
            "probe must not send `{forbidden}`"
        );
    }
    assert!(
        !report.extra_activity,
        "probe sent more than one request (media fetched or retried)"
    );
    req
}

/// Serve `raw_response`, run the probe, and verify the request.
fn probe_against(raw_response: Vec<u8>) -> (ProbeResult, Duration) {
    let server = TestServer::start(raw_response);
    let url = server.url.clone();
    let (result, elapsed) = run_probe(url);
    let report = server.finish();
    expect_single_probe_request(&report);
    (result, elapsed)
}

fn expect_decision(result: ProbeResult, expected: ProbeDecision, case: &str) {
    match result {
        Ok(got) => assert_eq!(got, expected, "{case}"),
        Err(err) => panic!("{case}: expected Ok({expected:?}), got transport error {err:?}"),
    }
}

/// "Rejected" for responses hyper itself may refuse: `Ok(Reject)` or a
/// transport error, but never a usable decision.
fn expect_rejected(result: &ProbeResult, case: &str) {
    if let Ok(got) = result {
        assert_eq!(*got, ProbeDecision::Reject, "{case}: must not be usable");
    }
}

fn expect_head_only(elapsed: Duration, case: &str) {
    assert!(
        elapsed < PROBE_BUDGET,
        "{case}: probe took {elapsed:?}; it must return after the response head without reading the body"
    );
}

// ---------------------------------------------------------------------------
// Request shape
// ---------------------------------------------------------------------------

#[test]
fn http_probe_sends_get_range_0_0_identity_without_credentials() {
    let server = TestServer::start(response(
        "206 Partial Content",
        &[("Content-Range", "bytes 0-0/1000"), ("Content-Length", "1")],
        b"X",
    ));
    let url = server.url.clone();
    let (_result, _elapsed) = run_probe(url);
    let report = server.finish();
    let req = expect_single_probe_request(&report);
    assert!(
        !req.request_line.starts_with("HEAD "),
        "probe must use GET, not HEAD"
    );
}

// ---------------------------------------------------------------------------
// 206 — valid enables ranged download
// ---------------------------------------------------------------------------

#[test]
fn http_probe_valid_206_enables_range() {
    let (result, elapsed) = probe_against(response(
        "206 Partial Content",
        &[("Content-Range", "bytes 0-0/1000"), ("Content-Length", "1")],
        b"X",
    ));
    let expected = classify(206, Some("bytes 0-0/1000"), Some("1"));
    assert_eq!(expected, ProbeDecision::Ranged { total: 1000 });
    expect_decision(result, expected, "valid 206");
    expect_head_only(elapsed, "valid 206");
}

#[test]
fn http_probe_valid_206_large_total_enables_range() {
    let cr = format!("bytes 0-0/{LARGE_STR}");
    let (result, _elapsed) = probe_against(response(
        "206 Partial Content",
        &[("Content-Range", cr.as_str()), ("Content-Length", "1")],
        b"X",
    ));
    expect_decision(
        result,
        ProbeDecision::Ranged { total: LARGE },
        "valid 206 with large total",
    );
}

#[test]
fn http_probe_valid_206_returns_while_body_is_withheld() {
    // Head only; the single declared body byte is sent only after probe()
    // has returned and the test has released the server.
    let server = WithholdingServer::start(
        response(
            "206 Partial Content",
            &[("Content-Range", "bytes 0-0/1000"), ("Content-Length", "1")],
            b"",
        ),
        b"X".to_vec(),
    );
    let url = server.url.clone();
    let (result, elapsed) = run_probe(url);
    // probe() has returned (and the client is dropped): release the body.
    server.release();
    let withheld = server.finish();

    expect_single_probe_request(&withheld.report);
    assert!(withheld.head_sent, "server failed to send the response head");
    assert!(
        withheld.released_by_probe,
        "probe did not return while the body was withheld (server gave up after {WITHHOLD_TIMEOUT:?})"
    );
    let expected = classify(206, Some("bytes 0-0/1000"), Some("1"));
    assert_eq!(expected, ProbeDecision::Ranged { total: 1000 });
    expect_decision(result, expected, "valid 206 with withheld body");
    expect_head_only(elapsed, "valid 206 with withheld body");
}

// ---------------------------------------------------------------------------
// 200 — server ignored the range: fall back to a single stream
// ---------------------------------------------------------------------------

#[test]
fn http_probe_200_falls_back_to_single_without_fetching_media() {
    // Declares 64 MiB but sends only a small prefix and holds the connection.
    let (result, elapsed) = probe_against(response(
        "200 OK",
        &[("Content-Length", LARGE_STR)],
        &[0u8; 4096],
    ));
    let expected = classify(200, None, Some(LARGE_STR));
    assert_eq!(expected, ProbeDecision::Single { total: Some(LARGE) });
    expect_decision(result, expected, "200 fallback");
    expect_head_only(elapsed, "200 fallback");
}

#[test]
fn http_probe_200_without_length_is_single_unknown() {
    // Close-delimited body: reading it would block for the whole hold window.
    let (result, elapsed) = probe_against(response("200 OK", &[], &[0u8; 4096]));
    expect_decision(
        result,
        ProbeDecision::Single { total: None },
        "200 without Content-Length",
    );
    expect_head_only(elapsed, "200 without Content-Length");
}

#[test]
fn http_probe_200_ignores_content_range() {
    let (result, _elapsed) = probe_against(response(
        "200 OK",
        &[
            ("Content-Range", "bytes 0-0/1000"),
            ("Content-Length", LARGE_STR),
        ],
        b"",
    ));
    expect_decision(
        result,
        ProbeDecision::Single { total: Some(LARGE) },
        "200 with stray Content-Range",
    );
}

#[test]
fn http_probe_200_zero_length_is_empty() {
    let (result, _elapsed) = probe_against(response("200 OK", &[("Content-Length", "0")], b""));
    expect_decision(result, ProbeDecision::Empty, "200 with zero length");
}

// ---------------------------------------------------------------------------
// 206 — malformed rejects, without fetching media
// ---------------------------------------------------------------------------

#[test]
fn http_probe_206_missing_content_range_rejects() {
    let (result, elapsed) = probe_against(response(
        "206 Partial Content",
        &[("Content-Length", "1")],
        b"X",
    ));
    expect_decision(result, ProbeDecision::Reject, "206 without Content-Range");
    expect_head_only(elapsed, "206 without Content-Range");
}

#[test]
fn http_probe_206_full_body_rejects_without_fetching_media() {
    // Server answered 206 but with the whole resource: inconsistent.
    let cr = format!("bytes 0-{}/{LARGE_STR}", LARGE - 1);
    let (result, elapsed) = probe_against(response(
        "206 Partial Content",
        &[("Content-Range", cr.as_str()), ("Content-Length", LARGE_STR)],
        b"",
    ));
    expect_decision(result, ProbeDecision::Reject, "206 full-body");
    expect_head_only(elapsed, "206 full-body");
}

#[test]
fn http_probe_206_malformed_content_range_grammar_rejects() {
    for cr in ["bytes 0-0/*", "bytes */1000", "items 0-0/1000", "bytes 0-0/0"] {
        let (result, _elapsed) = probe_against(response(
            "206 Partial Content",
            &[("Content-Range", cr), ("Content-Length", "1")],
            b"X",
        ));
        assert_eq!(classify(206, Some(cr), Some("1")), ProbeDecision::Reject);
        expect_decision(result, ProbeDecision::Reject, &format!("206 Content-Range {cr:?}"));
    }
}

#[test]
fn http_probe_206_non_ascii_content_range_bytes_reject_without_fetching_media() {
    // obs-text bytes are accepted by the HTTP parser but are not a valid
    // Content-Range; the probe must reject rather than panic or guess.
    //
    // Every variant uses `Content-Length: 1`, which is consistent with
    // `bytes 0-0/1000`, so the rejection can only come from the non-ASCII
    // Content-Range bytes. The declared body byte is never sent: a probe
    // that polls the body stalls past the probe budget.
    fn head_with_content_range(content_range: &[u8]) -> Vec<u8> {
        let mut raw = b"HTTP/1.1 206 Partial Content\r\nContent-Range: ".to_vec();
        raw.extend_from_slice(content_range);
        raw.extend_from_slice(b"\r\nContent-Length: 1\r\n\r\n");
        raw
    }

    // Control: the same head with an all-ASCII Content-Range is usable, both
    // per the classifier and end to end over the wire.
    let control = b"bytes 0-0/1000";
    let expected_control = classify(206, Some("bytes 0-0/1000"), Some("1"));
    assert_eq!(expected_control, ProbeDecision::Ranged { total: 1000 });
    let (result, elapsed) = probe_against(head_with_content_range(control));
    expect_decision(result, expected_control, "206 ASCII control");
    expect_head_only(elapsed, "206 ASCII control");

    // Variants: lossy decoding or stripping of the non-ASCII bytes would
    // turn the first two back into the valid control value.
    let variants: [&[u8]; 3] = [
        b"bytes 0-0/1000\xFF",
        b"bytes 0-0/10\xC3\xA900",
        b"bytes 0-0/\xFF\xFE",
    ];
    for content_range in variants {
        let case = format!(
            "206 non-ASCII Content-Range {:?}",
            String::from_utf8_lossy(content_range)
        );
        let (result, elapsed) = probe_against(head_with_content_range(content_range));
        expect_decision(result, ProbeDecision::Reject, &case);
        expect_head_only(elapsed, &case);
    }
}

#[test]
fn http_probe_duplicate_content_range_rejects_without_fetching_media() {
    // Two identical, individually valid values are still ambiguous.
    let (result, elapsed) = probe_against(response(
        "206 Partial Content",
        &[
            ("Content-Range", "bytes 0-0/1000"),
            ("Content-Range", "bytes 0-0/1000"),
            ("Content-Length", "1"),
        ],
        b"X",
    ));
    expect_decision(result, ProbeDecision::Reject, "duplicate Content-Range");
    expect_head_only(elapsed, "duplicate Content-Range");
}

#[test]
fn http_probe_duplicate_content_length_rejects_without_fetching_media() {
    // The HTTP parser may tolerate identical duplicates; the probe must not
    // turn them into a usable decision either way.
    let (result, _elapsed) = probe_against(response(
        "206 Partial Content",
        &[
            ("Content-Range", "bytes 0-0/1000"),
            ("Content-Length", "1"),
            ("Content-Length", "1"),
        ],
        b"X",
    ));
    expect_rejected(&result, "206 duplicate Content-Length");

    let (result, _elapsed) = probe_against(response(
        "200 OK",
        &[("Content-Length", LARGE_STR), ("Content-Length", LARGE_STR)],
        b"",
    ));
    expect_rejected(&result, "200 duplicate Content-Length");
}

// ---------------------------------------------------------------------------
// Other statuses and transport errors
// ---------------------------------------------------------------------------

#[test]
fn http_probe_416_star_slash_zero_is_empty() {
    let (result, _elapsed) = probe_against(response(
        "416 Range Not Satisfiable",
        &[("Content-Range", "bytes */0"), ("Content-Length", "0")],
        b"",
    ));
    expect_decision(result, ProbeDecision::Empty, "416 bytes */0");
}

#[test]
fn http_probe_error_status_is_reject_not_transport_error() {
    let (result, elapsed) = probe_against(response(
        "404 Not Found",
        &[("Content-Length", LARGE_STR)],
        b"",
    ));
    expect_decision(result, ProbeDecision::Reject, "404");
    expect_head_only(elapsed, "404");
}

#[test]
fn http_probe_connection_closed_before_response_is_transport_error() {
    // Empty canned response: server reads the request then closes.
    let (result, _elapsed) = probe_against(Vec::new());
    assert!(
        result.is_err(),
        "closed connection must surface as Err(reqwest::Error), got {result:?}"
    );
}

// ---------------------------------------------------------------------------
// CORE-05A — probe identity (final URL + strong ETag) for verified transfer
// ---------------------------------------------------------------------------
//
// All fixtures are loopback one-shot servers; no redirects are served, so the
// final URL must equal the probed URL. The request shape is the same as for
// `probe()` and is checked with `expect_single_probe_request`.

type IdentityResult = Result<ProbeIdentity, reqwest::Error>;

const VALID_206_CR: &str = "bytes 0-0/1000";

fn run_identity(url: reqwest::Url) -> (IdentityResult, Duration) {
    tauri::async_runtime::block_on(async move {
        let client = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(IO_TIMEOUT)
            .timeout(CLIENT_TIMEOUT)
            .build()
            .expect("build injected reqwest client");
        let started = Instant::now();
        let result = probe_with_identity(&client, url).await;
        (result, started.elapsed())
    })
}

/// Serve `raw_response`, run `probe_with_identity`, verify the request, and
/// return the result together with the URL that was probed.
fn identity_against(raw_response: Vec<u8>) -> (IdentityResult, reqwest::Url, Duration) {
    let server = TestServer::start(raw_response);
    let url = server.url.clone();
    let (result, elapsed) = run_identity(url.clone());
    let report = server.finish();
    expect_single_probe_request(&report);
    (result, url, elapsed)
}

fn expect_identity(result: IdentityResult, case: &str) -> ProbeIdentity {
    match result {
        Ok(identity) => identity,
        Err(err) => panic!("{case}: expected Ok(ProbeIdentity), got transport error {err:?}"),
    }
}

/// Raw 206 head (valid `bytes 0-0/1000`, `Content-Length: 1`) with the given
/// raw `ETag` field lines appended, followed by the single body byte.
fn valid_206_with_raw_etags(etags: &[&[u8]]) -> Vec<u8> {
    let mut raw = b"HTTP/1.1 206 Partial Content\r\n".to_vec();
    raw.extend_from_slice(b"Content-Range: bytes 0-0/1000\r\n");
    raw.extend_from_slice(b"Content-Length: 1\r\n");
    for etag in etags {
        raw.extend_from_slice(b"ETag: ");
        raw.extend_from_slice(etag);
        raw.extend_from_slice(b"\r\n");
    }
    raw.extend_from_slice(b"\r\nX");
    raw
}

#[test]
fn identity_valid_206_single_strong_etag_is_reported() {
    let expected_decision = classify(206, Some(VALID_206_CR), Some("1"));
    assert_eq!(expected_decision, ProbeDecision::Ranged { total: 1000 });

    // (raw field value on the wire, expected verbatim tag after OWS trim)
    let cases: [(&[u8], &str); 4] = [
        (&b"\"v1-abc\""[..], "\"v1-abc\""),
        (&b"\"\""[..], "\"\""),
        (
            &b"\"!#$%&'()*+,-./:;<=>?@[\\]^_`{|}~\""[..],
            "\"!#$%&'()*+,-./:;<=>?@[\\]^_`{|}~\"",
        ),
        (&b"\"padded\" \t"[..], "\"padded\""),
    ];
    for (raw_tag, expected_tag) in cases {
        let case = format!("valid 206 with ETag {:?}", String::from_utf8_lossy(raw_tag));
        let expected_etag = StrongEtag::parse(expected_tag).expect("fixture tag is strong");
        let (result, url, elapsed) = identity_against(valid_206_with_raw_etags(&[raw_tag]));
        let identity = expect_identity(result, &case);
        assert_eq!(identity.final_url, url, "{case}: final_url");
        assert_eq!(
            identity.decision,
            ProbeDecision::Ranged { total: 1000 },
            "{case}: decision"
        );
        assert_eq!(identity.strong_etag, Some(expected_etag), "{case}: strong_etag");
        expect_head_only(elapsed, &case);
    }
}

#[test]
fn identity_valid_206_returns_strong_etag_while_body_is_withheld() {
    let server = WithholdingServer::start(
        response(
            "206 Partial Content",
            &[
                ("Content-Range", VALID_206_CR),
                ("Content-Length", "1"),
                ("ETag", "\"withheld-1\""),
            ],
            b"",
        ),
        b"X".to_vec(),
    );
    let url = server.url.clone();
    let (result, elapsed) = run_identity(url.clone());
    server.release();
    let withheld = server.finish();

    expect_single_probe_request(&withheld.report);
    assert!(withheld.head_sent, "server failed to send the response head");
    assert!(
        withheld.released_by_probe,
        "probe_with_identity did not return while the body was withheld"
    );
    let identity = expect_identity(result, "withheld 206 identity");
    assert_eq!(identity.final_url, url);
    assert_eq!(identity.decision, ProbeDecision::Ranged { total: 1000 });
    assert_eq!(
        identity.strong_etag,
        Some(StrongEtag::parse("\"withheld-1\"").expect("fixture tag is strong"))
    );
    expect_head_only(elapsed, "withheld 206 identity");
}

#[test]
fn identity_valid_206_ignores_missing_duplicate_malformed_or_weak_etag() {
    // Every case keeps a valid 206 head: the ETag must never change the
    // classification, it only decides whether a usable tag is reported.
    let cases: [(&str, &[&[u8]]); 11] = [
        ("missing", &[]),
        ("duplicate identical", &[&b"\"v1\""[..], &b"\"v1\""[..]]),
        ("duplicate different", &[&b"\"v1\""[..], &b"\"v2\""[..]]),
        ("weak", &[&b"W/\"v1\""[..]]),
        ("weak lowercase", &[&b"w/\"v1\""[..]]),
        ("unquoted", &[&b"v1"[..]]),
        ("missing closing quote", &[&b"\"v1"[..]]),
        ("embedded space", &[&b"\"v 1\""[..]]),
        ("list of tags", &[&b"\"v1\", \"v2\""[..]]),
        ("wildcard", &[&b"*"[..]]),
        ("non-ASCII obs-text", &[&b"\"v1\xFF\""[..]]),
    ];
    for (label, etags) in cases {
        let case = format!("valid 206, ETag {label}");
        let (result, url, elapsed) = identity_against(valid_206_with_raw_etags(etags));
        let identity = expect_identity(result, &case);
        assert_eq!(identity.final_url, url, "{case}: final_url");
        assert_eq!(
            identity.decision,
            ProbeDecision::Ranged { total: 1000 },
            "{case}: classification must not change"
        );
        assert_eq!(identity.strong_etag, None, "{case}: tag must not be usable");
        expect_head_only(elapsed, &case);
    }
}

#[test]
fn identity_non_ranged_decisions_never_carry_etag() {
    // Each response carries a perfectly valid strong ETag, but the decision is
    // not `Ranged`, so no usable identity tag may be reported.
    let etag = ("ETag", "\"strong-but-unusable\"");
    let cr_large_full = format!("bytes 0-{}/{LARGE_STR}", LARGE - 1);
    let cases: Vec<(&str, Vec<u8>, ProbeDecision)> = vec![
        (
            "200 with length",
            response("200 OK", &[("Content-Length", LARGE_STR), etag], b""),
            ProbeDecision::Single { total: Some(LARGE) },
        ),
        (
            "200 without length",
            response("200 OK", &[etag], &[0u8; 4096]),
            ProbeDecision::Single { total: None },
        ),
        (
            "200 zero length",
            response("200 OK", &[("Content-Length", "0"), etag], b""),
            ProbeDecision::Empty,
        ),
        (
            "416 bytes */0",
            response(
                "416 Range Not Satisfiable",
                &[("Content-Range", "bytes */0"), ("Content-Length", "0"), etag],
                b"",
            ),
            ProbeDecision::Empty,
        ),
        (
            "404",
            response("404 Not Found", &[("Content-Length", LARGE_STR), etag], b""),
            ProbeDecision::Reject,
        ),
        (
            "206 without Content-Range",
            response("206 Partial Content", &[("Content-Length", "1"), etag], b"X"),
            ProbeDecision::Reject,
        ),
        (
            "206 full body",
            response(
                "206 Partial Content",
                &[
                    ("Content-Range", cr_large_full.as_str()),
                    ("Content-Length", LARGE_STR),
                    etag,
                ],
                b"",
            ),
            ProbeDecision::Reject,
        ),
        (
            "206 duplicate Content-Range",
            response(
                "206 Partial Content",
                &[
                    ("Content-Range", VALID_206_CR),
                    ("Content-Range", VALID_206_CR),
                    ("Content-Length", "1"),
                    etag,
                ],
                b"X",
            ),
            ProbeDecision::Reject,
        ),
    ];
    for (label, raw, expected) in cases {
        let case = format!("non-ranged identity: {label}");
        let (result, url, elapsed) = identity_against(raw);
        let identity = expect_identity(result, &case);
        assert_eq!(identity.final_url, url, "{case}: final_url");
        assert_eq!(identity.decision, expected, "{case}: decision");
        assert_eq!(identity.strong_etag, None, "{case}: no usable tag");
        expect_head_only(elapsed, &case);
    }
}

#[test]
fn identity_connection_closed_before_response_is_transport_error() {
    let (result, _url, _elapsed) = identity_against(Vec::new());
    assert!(
        result.is_err(),
        "closed connection must surface as Err(reqwest::Error), got {result:?}"
    );
}
