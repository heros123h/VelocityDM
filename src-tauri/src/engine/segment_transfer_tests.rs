//! CORE-04A Wave 1 — single-segment range transfer, loopback tests (TDD RED).
//!
//! Gate: `cargo test --offline -p velocitydm segment_transfer`.
//!
//! RED expectation against the Wave 1 stub: everything compiles and every
//! behaviour test fails. Network tests fail first with "no HTTP request was
//! sent"; the bounds test fails because the stub returns `Unimplemented`
//! instead of `InvalidRange`.
//!
//! Server: each case runs a scripted one-shot HTTP/1.1 server on a std
//! `TcpListener` bound to `127.0.0.1:0`. All server I/O is bounded (accept
//! deadline, read/write timeouts, bounded release wait, bounded linger) and the
//! server thread is never joined; the test waits for its report on a channel
//! with a timeout. After its script the server half-closes (FIN) and drains
//! briefly, so close-delimited bodies end cleanly without a reset.
//!
//! Transfer: `transfer_segment` runs on a detached thread with an injected
//! client that has finite connect and total timeouts; the test waits for the
//! result with a timeout.
//!
//! Target: every test owns a fresh `OffsetWriter` in its own uniquely named
//! temp directory, preallocated to `TOTAL` bytes and prefilled with `SENTINEL`
//! through that same writer before the transfer. Server bytes are a function
//! of their absolute offset (`byte_at`) and never equal `SENTINEL`, so any
//! misplaced or out-of-range write is visible. Cleanup removes only the
//! registered file and then the directory if empty.

use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::offset_writer::OffsetWriter;
use super::ranges::{validate_content_range, ByteRange};
use super::segment_transfer::{
    transfer_segment, transfer_segment_verified, ProtocolError, SegmentError, StrongEtag,
};

/// How long the server waits for the transfer to connect.
const ACCEPT_TIMEOUT: Duration = Duration::from_secs(3);
/// Per-operation socket read/write timeout on the server side.
const IO_TIMEOUT: Duration = Duration::from_secs(2);
/// Total timeout configured on the injected client.
const CLIENT_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a gated server waits for release before closing without sending
/// the rest. Shorter than `CLIENT_TIMEOUT`.
const WITHHOLD_TIMEOUT: Duration = Duration::from_secs(3);
/// How long the test waits for the first fragment to appear on disk. Shorter
/// than `WITHHOLD_TIMEOUT`.
const FIRST_FRAGMENT_DEADLINE: Duration = Duration::from_secs(2);
/// After half-closing, how long the server drains / watches for extra traffic.
const LINGER: Duration = Duration::from_secs(1);
/// Upper bound on waiting for `transfer_segment` to return.
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(10);
/// Upper bound on waiting for the server report.
const REPORT_TIMEOUT: Duration = Duration::from_secs(15);
const POLL: Duration = Duration::from_millis(10);
const FRAGMENT_PAUSE: Duration = Duration::from_millis(15);
const MAX_REQUEST_HEAD: usize = 16 * 1024;

const SEGMENT_PATH: &str = "/media/segment.bin";
/// Logical length of every test-owned target file.
const TOTAL: u64 = 64;
/// Prefilled into every target before the transfer.
const SENTINEL: u8 = 0xEE;
/// The default assigned range: strictly inside the file on both sides.
const MID: ByteRange = ByteRange { start: 16, end: 31 };
const MID_LEN: u64 = 16;

type SegmentResult = Result<(), SegmentError>;

// ---------------------------------------------------------------------------
// Test-owned target file
// ---------------------------------------------------------------------------

static FIXTURE_SEQ: AtomicU64 = AtomicU64::new(0);

/// A pre-existing `OffsetWriter` owned by one test, in its own temp dir.
struct Target {
    /// `Option` so `Drop` can close the file before removing it.
    writer: Option<Arc<OffsetWriter>>,
    dir: PathBuf,
    path: PathBuf,
}

impl Target {
    fn new(test: &str) -> Self {
        let base = std::env::temp_dir();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for _ in 0..16 {
            let seq = FIXTURE_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = base.join(format!(
                "velocitydm-segment-{test}-{}-{nanos}-{seq}",
                std::process::id()
            ));
            match fs::create_dir(&dir) {
                Ok(()) => {
                    let path = dir.join("target.bin");
                    // Registered before creating the file so Drop cleans up on panic.
                    let mut target = Target {
                        writer: None,
                        dir,
                        path,
                    };
                    let writer =
                        OffsetWriter::create_new(&target.path, TOTAL).expect("create target");
                    writer
                        .write_at(0, &[SENTINEL; TOTAL as usize])
                        .expect("prefill target with sentinel");
                    target.writer = Some(Arc::new(writer));
                    return target;
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("create fixture dir {}: {e}", dir.display()),
            }
        }
        panic!("could not create a unique fixture dir for {test}");
    }

    fn writer(&self) -> Arc<OffsetWriter> {
        Arc::clone(self.writer.as_ref().expect("target writer"))
    }

    fn contents(&self) -> Vec<u8> {
        fs::read(&self.path).expect("read target file")
    }
}

impl Drop for Target {
    fn drop(&mut self) {
        drop(self.writer.take());
        let _ = fs::remove_file(&self.path);
        let _ = fs::remove_dir(&self.dir);
    }
}

/// Server byte for absolute offset `offset`: in `1..=199`, never `SENTINEL`,
/// unique per offset within `TOTAL`.
fn byte_at(offset: u64) -> u8 {
    (offset % 199) as u8 + 1
}

fn body_for(range: ByteRange) -> Vec<u8> {
    (range.start..=range.end).map(byte_at).collect()
}

fn in_range(range: ByteRange, offset: u64) -> bool {
    (range.start..=range.end).contains(&offset)
}

/// Success: exactly the range holds server bytes, everything else untouched.
fn expect_placed(contents: &[u8], range: ByteRange, case: &str) {
    assert_eq!(contents.len() as u64, TOTAL, "{case}: file length changed");
    for (i, &got) in contents.iter().enumerate() {
        let offset = i as u64;
        let want = if in_range(range, offset) {
            byte_at(offset)
        } else {
            SENTINEL
        };
        assert_eq!(got, want, "{case}: byte at offset {offset}");
    }
}

/// Header refusal: nothing written at all.
fn expect_untouched(contents: &[u8], case: &str) {
    assert_eq!(contents.len() as u64, TOTAL, "{case}: file length changed");
    if let Some(offset) = contents.iter().position(|&b| b != SENTINEL) {
        panic!("{case}: a refused response wrote data (first changed offset {offset})");
    }
}

/// Body failure: partial data may remain inside the range, but only the
/// server's own byte for that offset, and nothing outside the range.
fn expect_confined(contents: &[u8], range: ByteRange, case: &str) {
    assert_eq!(contents.len() as u64, TOTAL, "{case}: file length changed");
    for (i, &got) in contents.iter().enumerate() {
        let offset = i as u64;
        if in_range(range, offset) {
            assert!(
                got == SENTINEL || got == byte_at(offset),
                "{case}: offset {offset} holds {got:#04x}, neither untouched nor the server byte for that offset"
            );
        } else {
            assert_eq!(
                got, SENTINEL,
                "{case}: byte outside the assigned range was written at offset {offset}"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Scripted, bounded one-shot loopback server
// ---------------------------------------------------------------------------

enum Step {
    /// Write and flush these bytes.
    Send(Vec<u8>),
    Pause(Duration),
    /// Wait (bounded by `WITHHOLD_TIMEOUT`) for the test to release; on
    /// timeout or disconnect the rest of the script is skipped.
    AwaitRelease,
}

struct Report {
    /// Raw request head (through the blank line), or `None` if nobody connected.
    request: Option<Vec<u8>>,
    /// Bytes after the first request head, or a second connection.
    extra_activity: bool,
    /// An `AwaitRelease` step was released by the test.
    released: bool,
}

struct SegmentServer {
    url: reqwest::Url,
    release: Sender<()>,
    report: Receiver<Report>,
}

impl SegmentServer {
    /// Accept one connection, read the request head, run `steps`, then
    /// half-close. Empty `steps`: close without answering.
    fn start(steps: Vec<Step>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
        listener
            .set_nonblocking(true)
            .expect("set listener non-blocking");
        let url = loopback_url(&listener);
        let (release_tx, release_rx) = mpsc::channel();
        let (report_tx, report_rx) = mpsc::channel();
        // Detached on purpose: never joined, every step below is time-bounded.
        thread::spawn(move || {
            let report = serve(&listener, &steps, &release_rx);
            let _ = report_tx.send(report);
        });
        Self {
            url,
            release: release_tx,
            report: report_rx,
        }
    }

    fn release(&self) {
        let _ = self.release.send(());
    }

    fn finish(self) -> Report {
        let SegmentServer {
            release, report, ..
        } = self;
        // Any still-pending AwaitRelease ends at once.
        drop(release);
        report
            .recv_timeout(REPORT_TIMEOUT)
            .expect("loopback server did not report within its bounded window")
    }
}

fn loopback_url(listener: &TcpListener) -> reqwest::Url {
    let port = listener.local_addr().expect("listener local addr").port();
    reqwest::Url::parse(&format!("http://127.0.0.1:{port}{SEGMENT_PATH}")).expect("loopback url")
}

fn serve(listener: &TcpListener, steps: &[Step], release: &Receiver<()>) -> Report {
    let Some(mut stream) = accept_configured(listener) else {
        return Report {
            request: None,
            extra_activity: false,
            released: false,
        };
    };
    let (request, pipelined) = read_request_head(&mut stream);
    let mut released = false;
    for step in steps {
        match step {
            Step::Send(bytes) => {
                if stream.write_all(bytes).and_then(|()| stream.flush()).is_err() {
                    break;
                }
            }
            Step::Pause(pause) => thread::sleep(*pause),
            Step::AwaitRelease => {
                if release.recv_timeout(WITHHOLD_TIMEOUT).is_err() {
                    break;
                }
                released = true;
            }
        }
    }
    let extra = close_gracefully(listener, &mut stream);
    Report {
        request: Some(request),
        extra_activity: pipelined || extra,
        released,
    }
}

fn accept_configured(listener: &TcpListener) -> Option<TcpStream> {
    let deadline = Instant::now() + ACCEPT_TIMEOUT;
    let stream = loop {
        if let Ok((stream, _)) = listener.accept() {
            break stream;
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(POLL);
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
    Some(stream)
}

fn find_head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4)
}

/// Read through the end of the request head. Returns the head and whether any
/// bytes followed it (a GET carries no body).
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

/// Send FIN, drain until the peer closes or `LINGER` elapses, then check for
/// a second connection. Returns whether any extra client activity was seen.
fn close_gracefully(listener: &TcpListener, stream: &mut TcpStream) -> bool {
    let _ = stream.shutdown(Shutdown::Write);
    let _ = stream.set_read_timeout(Some(POLL));
    let deadline = Instant::now() + LINGER;
    let mut extra = false;
    let mut chunk = [0u8; 1024];
    while Instant::now() < deadline {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            // Keep draining so closing never turns into a reset.
            Ok(_) => extra = true,
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) => {}
            Err(_) => break,
        }
    }
    extra || listener.accept().is_ok()
}

// ---------------------------------------------------------------------------
// Response builders
// ---------------------------------------------------------------------------

fn head_raw(status_line: &str, headers: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status_line}\r\n").into_bytes();
    for (name, value) in headers {
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(value);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out
}

fn head(status_line: &str, headers: &[(&str, &str)]) -> Vec<u8> {
    let raw: Vec<(&str, &[u8])> = headers.iter().map(|&(n, v)| (n, v.as_bytes())).collect();
    head_raw(status_line, &raw)
}

fn content_range(range: ByteRange, total: u64) -> String {
    format!("bytes {}-{}/{total}", range.start, range.end)
}

/// `206` head with a matching `Content-Range`, a matching `Content-Length`
/// and any `extra` headers.
fn partial_head(range: ByteRange, total: u64, extra: &[(&str, &str)]) -> Vec<u8> {
    let cr = content_range(range, total);
    let cl = (range.end - range.start + 1).to_string();
    let mut headers = vec![("Content-Range", cr.as_str()), ("Content-Length", cl.as_str())];
    headers.extend_from_slice(extra);
    head("206 Partial Content", &headers)
}

fn cat(mut first: Vec<u8>, rest: &[u8]) -> Vec<u8> {
    first.extend_from_slice(rest);
    first
}

/// A fully valid `206` response carrying exactly `range`.
fn valid_response(range: ByteRange, total: u64) -> Vec<u8> {
    cat(partial_head(range, total, &[]), &body_for(range))
}

/// Chunked body: one frame per piece plus the terminating zero chunk.
fn chunked(pieces: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for piece in pieces {
        out.extend_from_slice(format!("{:X}\r\n", piece.len()).as_bytes());
        out.extend_from_slice(piece);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"0\r\n\r\n");
    out
}

/// Split `bytes` into separate `size`-byte writes with pauses between them.
fn trickle(bytes: &[u8], size: usize) -> Vec<Step> {
    bytes
        .chunks(size)
        .flat_map(|c| [Step::Send(c.to_vec()), Step::Pause(FRAGMENT_PAUSE)])
        .collect()
}

// ---------------------------------------------------------------------------
// Transfer driver and assertions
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

fn injected_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(IO_TIMEOUT)
        .timeout(CLIENT_TIMEOUT)
        .build()
        .expect("build injected reqwest client")
}

/// Run `transfer_segment` on a detached thread; the result arrives on the
/// returned channel.
fn spawn_transfer(
    url: reqwest::Url,
    range: ByteRange,
    total: u64,
    writer: Arc<OffsetWriter>,
) -> Receiver<SegmentResult> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let result = tauri::async_runtime::block_on(async move {
            let client = injected_client();
            transfer_segment(&client, url, range, total, &writer).await
        });
        let _ = tx.send(result);
    });
    rx
}

fn await_transfer(rx: &Receiver<SegmentResult>) -> SegmentResult {
    rx.recv_timeout(TRANSFER_TIMEOUT)
        .expect("transfer_segment did not return within its bounded window")
}

/// Asserts the server saw exactly one well-formed segment request and nothing
/// else. Checked before the outcome so the RED failure is "no request sent".
fn expect_segment_request(report: &Report, range: ByteRange) -> SeenRequest {
    let raw = report.request.as_deref().expect(
        "transfer_segment never connected to the loopback server: no HTTP request was sent",
    );
    assert!(
        raw.ends_with(b"\r\n\r\n"),
        "incomplete request head: {:?}",
        String::from_utf8_lossy(raw)
    );
    let req = SeenRequest::parse(raw);
    assert_eq!(req.request_line, format!("GET {SEGMENT_PATH} HTTP/1.1"));
    let expected_range = format!("bytes={}-{}", range.start, range.end);
    assert_eq!(req.values("range"), [expected_range.as_str()], "Range header");
    assert_eq!(
        req.values("accept-encoding"),
        ["identity"],
        "Accept-Encoding header"
    );
    for forbidden in ["cookie", "authorization", "proxy-authorization"] {
        assert!(
            req.values(forbidden).is_empty(),
            "segment request must not send `{forbidden}`"
        );
    }
    assert!(
        !report.extra_activity,
        "more than one request was sent (retry or second fetch)"
    );
    req
}

/// Serve `steps`, run one transfer into `target`, and verify the request.
fn transfer_against(
    steps: Vec<Step>,
    range: ByteRange,
    total: u64,
    target: &Target,
) -> SegmentResult {
    let server = SegmentServer::start(steps);
    let rx = spawn_transfer(server.url.clone(), range, total, target.writer());
    let result = await_transfer(&rx);
    let report = server.finish();
    expect_segment_request(&report, range);
    result
}

fn expect_ok(result: &SegmentResult, case: &str) {
    if let Err(err) = result {
        panic!("{case}: expected Ok(()), got Err({err:?})");
    }
}

fn expect_protocol(result: &SegmentResult, expected: &ProtocolError, case: &str) {
    match result {
        Err(SegmentError::Protocol(got)) => assert_eq!(got, expected, "{case}"),
        other => panic!("{case}: expected Err(Protocol({expected:?})), got {other:?}"),
    }
}

fn expect_transport(result: &SegmentResult, case: &str) {
    match result {
        Err(SegmentError::Transport(_)) => {}
        other => panic!("{case}: expected Err(Transport(_)), got {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// Request shape and successful placement
// ---------------------------------------------------------------------------

#[test]
fn segment_sends_single_get_with_exact_range_and_identity_without_credentials() {
    let target = Target::new("request-shape");
    let result = transfer_against(
        vec![Step::Send(valid_response(MID, TOTAL))],
        MID,
        TOTAL,
        &target,
    );
    expect_ok(&result, "request shape");
}

#[test]
fn segment_valid_206_places_bytes_exactly_in_preexisting_writer() {
    let target = Target::new("placement");
    let result = transfer_against(
        vec![Step::Send(valid_response(MID, TOTAL))],
        MID,
        TOTAL,
        &target,
    );
    expect_ok(&result, "valid 206");
    expect_placed(&target.contents(), MID, "valid 206");

    // The test still owns a usable writer afterwards.
    target
        .writer()
        .write_at(0, &[SENTINEL])
        .expect("writer remains usable by its owner");
}

#[test]
fn segment_ranges_at_file_edges_are_placed_exactly() {
    let cases = [
        (ByteRange { start: 0, end: 0 }, "first byte"),
        (
            ByteRange {
                start: TOTAL - 1,
                end: TOTAL - 1,
            },
            "last byte",
        ),
        (
            ByteRange {
                start: 0,
                end: TOTAL - 1,
            },
            "whole file",
        ),
    ];
    for (range, case) in cases {
        let target = Target::new("edges");
        let result = transfer_against(
            vec![Step::Send(valid_response(range, TOTAL))],
            range,
            TOTAL,
            &target,
        );
        expect_ok(&result, case);
        expect_placed(&target.contents(), range, case);
    }
}

#[test]
fn segment_identity_content_encoding_is_accepted() {
    let target = Target::new("identity");
    let response = cat(
        partial_head(MID, TOTAL, &[("Content-Encoding", "identity")]),
        &body_for(MID),
    );
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    expect_ok(&result, "Content-Encoding: identity");
    expect_placed(&target.contents(), MID, "Content-Encoding: identity");
}

// ---------------------------------------------------------------------------
// Fragmented / streamed bodies
// ---------------------------------------------------------------------------

#[test]
fn segment_fragmented_bodies_stream_into_place() {
    let body = body_for(MID);

    // Content-Length framing, body split into uneven TCP writes.
    let target = Target::new("fragments-length");
    let mut steps = vec![Step::Send(partial_head(MID, TOTAL, &[]))];
    let mut at = 0;
    for size in [1, 2, 3, 4, 6] {
        steps.push(Step::Pause(FRAGMENT_PAUSE));
        steps.push(Step::Send(body[at..at + size].to_vec()));
        at += size;
    }
    assert_eq!(at as u64, MID_LEN);
    let result = transfer_against(steps, MID, TOTAL, &target);
    expect_ok(&result, "fragmented Content-Length body");
    expect_placed(&target.contents(), MID, "fragmented Content-Length body");

    // Chunked framing, raw bytes trickled so writes split chunk-size lines.
    let target = Target::new("fragments-chunked");
    let cr = content_range(MID, TOTAL);
    let mut steps = vec![Step::Send(head(
        "206 Partial Content",
        &[("Content-Range", cr.as_str()), ("Transfer-Encoding", "chunked")],
    ))];
    let framed = chunked(&[&body[..5], &body[5..6], &body[6..13], &body[13..]]);
    steps.extend(trickle(&framed, 3));
    let result = transfer_against(steps, MID, TOTAL, &target);
    expect_ok(&result, "fragmented chunked body");
    expect_placed(&target.contents(), MID, "fragmented chunked body");
}

#[test]
fn segment_persists_streamed_fragment_before_rest_of_body_is_sent() {
    // The server sends the head and the first 6 body bytes, then withholds
    // the rest until the test has seen those 6 bytes on disk. An
    // implementation that collects the whole segment before writing never
    // persists them, and the server eventually closes short.
    let target = Target::new("incremental");
    let body = body_for(MID);
    let (first, rest) = body.split_at(6);
    let server = SegmentServer::start(vec![
        Step::Send(cat(partial_head(MID, TOTAL, &[]), first)),
        Step::AwaitRelease,
        Step::Send(rest.to_vec()),
    ]);
    let rx = spawn_transfer(server.url.clone(), MID, TOTAL, target.writer());

    let first_at = MID.start as usize..MID.start as usize + first.len();
    let deadline = Instant::now() + FIRST_FRAGMENT_DEADLINE;
    let mut early = None;
    let mut first_persisted = false;
    while Instant::now() < deadline {
        if let Ok(result) = rx.try_recv() {
            early = Some(result);
            break;
        }
        if target.contents()[first_at.clone()] == *first {
            first_persisted = true;
            break;
        }
        thread::sleep(POLL);
    }
    if first_persisted {
        server.release();
    }
    let result = match early {
        Some(result) => result,
        None => await_transfer(&rx),
    };
    let report = server.finish();

    expect_segment_request(&report, MID);
    assert!(
        first_persisted,
        "first {} body bytes were not written at offsets {first_at:?} while the rest was withheld; \
         the body must be persisted in bounded chunks as it streams (early result: {result:?})",
        first.len()
    );
    assert!(report.released, "server was not released");
    expect_ok(&result, "incremental stream");
    expect_placed(&target.contents(), MID, "incremental stream");
}

// ---------------------------------------------------------------------------
// Status refusal
// ---------------------------------------------------------------------------

#[test]
fn segment_non_206_status_is_refused_without_writing() {
    let target = Target::new("status");
    let whole = ByteRange {
        start: 0,
        end: TOTAL - 1,
    };
    let total_str = TOTAL.to_string();
    let len_str = MID_LEN.to_string();
    let cr = content_range(MID, TOTAL);
    let cases: [(Vec<u8>, u16, &str); 3] = [
        (
            // Server ignored the range and sent the whole resource.
            cat(
                head("200 OK", &[("Content-Length", total_str.as_str())]),
                &body_for(whole),
            ),
            200,
            "200 full body",
        ),
        (
            // A stray, otherwise valid Content-Range does not rescue a 200.
            cat(
                head(
                    "200 OK",
                    &[("Content-Range", cr.as_str()), ("Content-Length", len_str.as_str())],
                ),
                &body_for(MID),
            ),
            200,
            "200 with matching Content-Range",
        ),
        (
            head("404 Not Found", &[("Content-Length", "0")]),
            404,
            "404",
        ),
    ];
    for (response, status, case) in cases {
        let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
        expect_protocol(&result, &ProtocolError::UnexpectedStatus(status), case);
        expect_untouched(&target.contents(), case);
    }
}

// ---------------------------------------------------------------------------
// Header refusal: nothing may be written
// ---------------------------------------------------------------------------

#[test]
fn segment_mismatched_or_invalid_content_range_is_refused_without_writing() {
    let target = Target::new("content-range");
    let body = body_for(MID);
    let len_str = MID_LEN.to_string();
    let control = content_range(MID, TOTAL);
    assert!(
        validate_content_range(&control, MID, TOTAL),
        "fixture control Content-Range must be valid"
    );

    // Single, ASCII, but rejected by ranges::validate_content_range.
    let mismatched = [
        "bytes 15-30/64",
        "bytes 17-31/64",
        "bytes 16-30/64",
        "bytes 16-32/64",
        "bytes 16-31/65",
        "bytes 16-31/63",
        "bytes 16-31/*",
        "bytes */64",
        "items 16-31/64",
        "bytes  16-31/64",
    ];
    for cr in mismatched {
        assert!(
            !validate_content_range(cr, MID, TOTAL),
            "fixture {cr:?} must be rejected by validate_content_range"
        );
        let case = format!("Content-Range {cr:?}");
        let response = cat(
            head(
                "206 Partial Content",
                &[("Content-Range", cr), ("Content-Length", len_str.as_str())],
            ),
            &body,
        );
        let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
        expect_protocol(&result, &ProtocolError::ContentRangeMismatch, &case);
        expect_untouched(&target.contents(), &case);
    }

    // Missing.
    let response = cat(
        head("206 Partial Content", &[("Content-Length", len_str.as_str())]),
        &body,
    );
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    expect_protocol(&result, &ProtocolError::MissingContentRange, "missing Content-Range");
    expect_untouched(&target.contents(), "missing Content-Range");

    // Duplicated: two identical, individually valid values are ambiguous.
    let response = cat(
        head(
            "206 Partial Content",
            &[
                ("Content-Range", control.as_str()),
                ("Content-Range", control.as_str()),
                ("Content-Length", len_str.as_str()),
            ],
        ),
        &body,
    );
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    expect_protocol(&result, &ProtocolError::InvalidContentRange, "duplicate Content-Range");
    expect_untouched(&target.contents(), "duplicate Content-Range");

    // Non-ASCII: lossy decoding or stripping would yield the valid control.
    let non_ascii: [&[u8]; 2] = [b"bytes 16-31/64\xFF", b"bytes 16-31/6\xC3\xA94"];
    for cr in non_ascii {
        let case = format!(
            "non-ASCII Content-Range {:?}",
            String::from_utf8_lossy(cr)
        );
        let response = cat(
            head_raw(
                "206 Partial Content",
                &[("Content-Range", cr), ("Content-Length", len_str.as_bytes())],
            ),
            &body,
        );
        let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
        expect_protocol(&result, &ProtocolError::InvalidContentRange, &case);
        expect_untouched(&target.contents(), &case);
    }
}

#[test]
fn segment_content_length_not_matching_request_is_refused_without_writing() {
    let target = Target::new("content-length");
    let cr = content_range(MID, TOTAL);
    let excess = body_for(ByteRange {
        start: MID.start,
        end: MID.end + 1,
    });
    let cases: [(&str, &[u8]); 3] = [
        ("15", &excess[..15]),
        ("17", &excess[..17]),
        ("0", b""),
    ];
    for (cl, body) in cases {
        let case = format!("Content-Length {cl}");
        let declared: u64 = cl.parse().expect("fixture length");
        let response = cat(
            head(
                "206 Partial Content",
                &[("Content-Range", cr.as_str()), ("Content-Length", cl)],
            ),
            body,
        );
        let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
        expect_protocol(
            &result,
            &ProtocolError::ContentLengthMismatch {
                expected: MID_LEN,
                declared,
            },
            &case,
        );
        expect_untouched(&target.contents(), &case);
    }

    // Duplicated Content-Length: the HTTP stack may refuse it itself
    // (transport error) or pass both values through (protocol error); it must
    // never be usable and must never write.
    let len_str = MID_LEN.to_string();
    let response = cat(
        head(
            "206 Partial Content",
            &[
                ("Content-Range", cr.as_str()),
                ("Content-Length", len_str.as_str()),
                ("Content-Length", len_str.as_str()),
            ],
        ),
        &body_for(MID),
    );
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    match &result {
        Err(SegmentError::Protocol(ProtocolError::InvalidContentLength))
        | Err(SegmentError::Transport(_)) => {}
        other => panic!(
            "duplicate Content-Length: expected Protocol(InvalidContentLength) or Transport, got {other:?}"
        ),
    }
    expect_untouched(&target.contents(), "duplicate Content-Length");
}

#[test]
fn segment_unexpected_encoding_is_refused_without_writing() {
    let target = Target::new("encoding");
    let body = body_for(MID);
    for coding in ["gzip", "br", "deflate", "x-custom"] {
        let case = format!("Content-Encoding {coding}");
        let response = cat(
            partial_head(MID, TOTAL, &[("Content-Encoding", coding)]),
            &body,
        );
        let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
        expect_protocol(&result, &ProtocolError::UnexpectedContentEncoding, &case);
        expect_untouched(&target.contents(), &case);
    }

    // A transfer coding other than plain chunked leaves the payload encoded.
    let cr = content_range(MID, TOTAL);
    let response = cat(
        head(
            "206 Partial Content",
            &[
                ("Content-Range", cr.as_str()),
                ("Transfer-Encoding", "gzip, chunked"),
            ],
        ),
        &chunked(&[&body]),
    );
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    expect_protocol(
        &result,
        &ProtocolError::UnexpectedTransferEncoding,
        "Transfer-Encoding gzip, chunked",
    );
    expect_untouched(&target.contents(), "Transfer-Encoding gzip, chunked");
}

// ---------------------------------------------------------------------------
// Body length: truncation and excess
// ---------------------------------------------------------------------------

#[test]
fn segment_short_body_fails_and_never_writes_outside_range() {
    let body = body_for(MID);
    let short = &body[..10];
    let cr = content_range(MID, TOTAL);
    let truncated = ProtocolError::Truncated {
        expected: MID_LEN,
        received: 10,
    };

    // Content-Length 16, 10 bytes, then close. The HTTP stack itself detects
    // the incomplete body, so either a transport error or Truncated is valid.
    let target = Target::new("short-length");
    let response = cat(partial_head(MID, TOTAL, &[]), short);
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    match &result {
        Err(SegmentError::Transport(_)) => {}
        Err(SegmentError::Protocol(got)) if *got == truncated => {}
        other => panic!(
            "short Content-Length body: expected Transport or Protocol({truncated:?}), got {other:?}"
        ),
    }
    expect_confined(&target.contents(), MID, "short Content-Length body");

    // Well-formed chunked body that simply ends early.
    let target = Target::new("short-chunked");
    let response = cat(
        head(
            "206 Partial Content",
            &[("Content-Range", cr.as_str()), ("Transfer-Encoding", "chunked")],
        ),
        &chunked(&[&short[..4], &short[4..]]),
    );
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    expect_protocol(&result, &truncated, "short chunked body");
    expect_confined(&target.contents(), MID, "short chunked body");

    // Close-delimited body that ends early.
    let target = Target::new("short-close");
    let response = cat(
        head(
            "206 Partial Content",
            &[("Content-Range", cr.as_str()), ("Connection", "close")],
        ),
        short,
    );
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    expect_protocol(&result, &truncated, "short close-delimited body");
    expect_confined(&target.contents(), MID, "short close-delimited body");
}

#[test]
fn segment_excess_body_fails_and_never_writes_outside_range() {
    // 20 bytes for a 16-byte range: the extra 4 would land at offsets 32..36.
    let long = body_for(ByteRange {
        start: MID.start,
        end: MID.end + 4,
    });
    let cr = content_range(MID, TOTAL);
    let excess = ProtocolError::Excess { expected: MID_LEN };

    // Chunked: exact segment, then an extra chunk.
    let target = Target::new("excess-chunked-after");
    let response = cat(
        head(
            "206 Partial Content",
            &[("Content-Range", cr.as_str()), ("Transfer-Encoding", "chunked")],
        ),
        &chunked(&[&long[..16], &long[16..]]),
    );
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    expect_protocol(&result, &excess, "chunked excess after segment");
    expect_confined(&target.contents(), MID, "chunked excess after segment");

    // Chunked: a single chunk straddling the end of the range.
    let target = Target::new("excess-chunked-straddle");
    let mut steps = vec![Step::Send(head(
        "206 Partial Content",
        &[("Content-Range", cr.as_str()), ("Transfer-Encoding", "chunked")],
    ))];
    steps.extend(trickle(&chunked(&[&long[..12], &long[12..]]), 7));
    let result = transfer_against(steps, MID, TOTAL, &target);
    expect_protocol(&result, &excess, "chunked excess straddling range end");
    expect_confined(&target.contents(), MID, "chunked excess straddling range end");

    // Close-delimited.
    let target = Target::new("excess-close");
    let response = cat(
        head(
            "206 Partial Content",
            &[("Content-Range", cr.as_str()), ("Connection", "close")],
        ),
        &long,
    );
    let result = transfer_against(vec![Step::Send(response)], MID, TOTAL, &target);
    expect_protocol(&result, &excess, "close-delimited excess");
    expect_confined(&target.contents(), MID, "close-delimited excess");
}

// ---------------------------------------------------------------------------
// Local validation, transport and I/O categories
// ---------------------------------------------------------------------------

#[test]
fn segment_invalid_requested_bounds_are_rejected_before_any_network_io() {
    let target = Target::new("invalid-bounds");
    // Never accepted from: any connection attempt stays in the backlog.
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
    listener
        .set_nonblocking(true)
        .expect("set listener non-blocking");
    let url = loopback_url(&listener);

    let cases = [
        (ByteRange { start: 17, end: 16 }, TOTAL, "inverted range"),
        (ByteRange { start: 0, end: TOTAL }, TOTAL, "end == total"),
        (
            ByteRange {
                start: TOTAL,
                end: TOTAL + 4,
            },
            TOTAL,
            "range past end of resource",
        ),
        (ByteRange { start: 0, end: 0 }, 0, "zero total"),
        (
            ByteRange {
                start: u64::MAX,
                end: u64::MAX,
            },
            u64::MAX,
            "end == total == u64::MAX",
        ),
    ];
    for (range, total, case) in cases {
        let result = await_transfer(&spawn_transfer(url.clone(), range, total, target.writer()));
        match result {
            Err(SegmentError::InvalidRange {
                range: got_range,
                total: got_total,
            }) => {
                assert_eq!(got_range, range, "{case}: reported range");
                assert_eq!(got_total, total, "{case}: reported total");
            }
            other => panic!("{case}: expected Err(InvalidRange), got {other:?}"),
        }
        assert!(
            listener.accept().is_err(),
            "{case}: connected to the server despite invalid bounds"
        );
        expect_untouched(&target.contents(), case);
    }
}

#[test]
fn segment_connection_closed_before_response_is_transport_error() {
    let target = Target::new("transport");
    // Empty script: the server reads the request, then closes.
    let result = transfer_against(Vec::new(), MID, TOTAL, &target);
    expect_transport(&result, "closed before response");
    expect_untouched(&target.contents(), "closed before response");
}

#[test]
fn segment_writer_rejection_is_io_error() {
    // A valid response for a resource larger than the writer: the writer
    // refuses the out-of-file write, which must surface as I/O, not protocol.
    let target = Target::new("writer-io");
    let total = TOTAL * 2;
    let range = ByteRange {
        start: TOTAL + 32,
        end: TOTAL + 47,
    };
    let result = transfer_against(
        vec![Step::Send(valid_response(range, total))],
        range,
        total,
        &target,
    );
    match &result {
        Err(SegmentError::Io(err)) => assert_eq!(err.kind(), ErrorKind::InvalidInput),
        other => panic!("writer rejection: expected Err(Io(InvalidInput)), got {other:?}"),
    }
    expect_untouched(&target.contents(), "writer rejection");
}

// ---------------------------------------------------------------------------
// CORE-04C: ETag-verified transfer (TDD RED)
// ---------------------------------------------------------------------------
//
// Gate: `cargo test --offline -p velocitydm verified_`.
//
// RED expectation against the stubs: everything compiles and every
// `verified_` test fails. The grammar test fails on the first valid tag the
// stub parser rejects; the loopback tests fail while parsing their fixture
// tag. With only the parser GREEN, the loopback tests fail with "no HTTP
// request was sent" because the transfer stub performs no I/O.

/// Every `etagc` octet allowed here (`%x21 / %x23-7E`), in ascending order.
fn all_etagc() -> String {
    (0x21u8..=0x7E)
        .filter(|&b| b != b'"')
        .map(char::from)
        .collect()
}

/// Parse a fixture tag that the grammar must accept.
fn strong(tag: &str) -> StrongEtag {
    StrongEtag::parse(tag).unwrap_or_else(|err| {
        panic!("fixture ETag {tag:?} must be accepted by StrongEtag::parse, got {err:?}")
    })
}

/// A fully valid `206` for `MID` carrying `ETag: etag`.
fn etag_response(etag: &str) -> Vec<u8> {
    cat(partial_head(MID, TOTAL, &[("ETag", etag)]), &body_for(MID))
}

fn spawn_verified_transfer(
    url: reqwest::Url,
    range: ByteRange,
    total: u64,
    writer: Arc<OffsetWriter>,
    etag: StrongEtag,
) -> Receiver<SegmentResult> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let result = tauri::async_runtime::block_on(async move {
            let client = injected_client();
            transfer_segment_verified(&client, url, range, total, &writer, &etag).await
        });
        let _ = tx.send(result);
    });
    rx
}

/// Serve `steps`, run one verified transfer of `MID` into `target`, verify the
/// base segment request and that `If-Match` carried `etag` verbatim, once.
fn verified_transfer_against(
    steps: Vec<Step>,
    etag: &StrongEtag,
    target: &Target,
) -> SegmentResult {
    let server = SegmentServer::start(steps);
    let rx = spawn_verified_transfer(
        server.url.clone(),
        MID,
        TOTAL,
        target.writer(),
        etag.clone(),
    );
    let result = await_transfer(&rx);
    let report = server.finish();
    let req = expect_segment_request(&report, MID);
    assert_eq!(
        req.values("if-match"),
        [etag.as_str()],
        "If-Match must carry the expected strong ETag verbatim, exactly once"
    );
    result
}

#[test]
fn verified_strong_etag_grammar_accepts_only_single_strong_opaque_tags() {
    let full = format!("\"{}\"", all_etagc());
    let accepted = ["\"\"", "\"abc\"", "\"!\"", "\"~\"", "\"W/abc\"", full.as_str()];
    for tag in accepted {
        assert_eq!(strong(tag).as_str(), tag, "parsed ETag must be kept verbatim");
    }

    let rejected = [
        "",
        "abc",
        "*",
        "\"",
        "\"abc",
        "abc\"",
        "W/\"abc\"",
        "w/\"abc\"",
        "W/\"\"",
        "\"a\"b\"",
        "\"a\"\"b\"",
        "\"a\"\"\"",
        "\"a\", \"b\"",
        "\"a\" \"b\"",
        "\"abc\"x",
        "x\"abc\"",
        " \"abc\"",
        "\"abc\" ",
        "\"abc\"\t",
        "\"a b\"",
        "\"a\tb\"",
        "\"a\u{0}b\"",
        "\"a\rb\"",
        "\"a\nb\"",
        "\"a\u{7F}b\"",
        "\"\u{E9}\"",
    ];
    for tag in rejected {
        if let Ok(parsed) = StrongEtag::parse(tag) {
            panic!("{tag:?} must be rejected, got {parsed:?}");
        }
    }
}

#[test]
fn verified_sends_if_match_verbatim() {
    // Every allowed etagc octet, so any escaping or normalisation shows up.
    let target = Target::new("verified-if-match");
    let tag = format!("\"{}\"", all_etagc());
    let etag = strong(&tag);
    let result = verified_transfer_against(vec![Step::Send(etag_response(&tag))], &etag, &target);
    expect_ok(&result, "If-Match verbatim");
    expect_placed(&target.contents(), MID, "If-Match verbatim");
}

#[test]
fn verified_exactly_matching_strong_etag_places_bytes() {
    for tag in ["\"v1-3f9a\"", "\"\""] {
        let case = format!("matching ETag {tag}");
        let target = Target::new("verified-match");
        let etag = strong(tag);
        let result = verified_transfer_against(vec![Step::Send(etag_response(tag))], &etag, &target);
        expect_ok(&result, &case);
        expect_placed(&target.contents(), MID, &case);
    }
}

#[test]
fn verified_same_length_changed_etag_is_refused_without_writing() {
    // Same Content-Range and Content-Length; only the version differs.
    let target = Target::new("verified-changed");
    let etag = strong("\"v1-3f9a\"");
    for served in ["\"v1-3f9b\"", "\"V1-3f9a\"", "W/\"v1-3f9a\""] {
        let case = format!("served ETag {served}");
        let result =
            verified_transfer_against(vec![Step::Send(etag_response(served))], &etag, &target);
        expect_protocol(&result, &ProtocolError::EtagMismatch, &case);
        expect_untouched(&target.contents(), &case);
    }
}

#[test]
fn verified_missing_response_etag_is_refused_without_writing() {
    let target = Target::new("verified-missing");
    let etag = strong("\"v1-3f9a\"");
    let result = verified_transfer_against(
        vec![Step::Send(valid_response(MID, TOTAL))],
        &etag,
        &target,
    );
    expect_protocol(&result, &ProtocolError::MissingEtag, "missing ETag");
    expect_untouched(&target.contents(), "missing ETag");
}

#[test]
fn verified_412_precondition_failed_is_refused_without_writing() {
    let target = Target::new("verified-412");
    let etag = strong("\"v1-3f9a\"");
    let response = head(
        "412 Precondition Failed",
        &[("ETag", "\"v2-0000\""), ("Content-Length", "0")],
    );
    let result = verified_transfer_against(vec![Step::Send(response)], &etag, &target);
    expect_protocol(&result, &ProtocolError::PreconditionFailed, "412");
    expect_untouched(&target.contents(), "412");
}
