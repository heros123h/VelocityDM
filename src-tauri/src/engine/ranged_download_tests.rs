//! CORE-06A Wave 1 — end-to-end ranged download into staging (TDD RED).
//!
//! Gate: `cargo test --offline -p velocitydm ranged_download`.
//!
//! RED expectation against the stub: everything compiles and every test fails
//! with "no probe request was sent", because the stub performs no I/O.
//!
//! Server: a std `TcpListener` on `127.0.0.1:0` serving one synthetic 2 MiB
//! resource. It accepts any number of connections and keep-alive requests
//! inside a bounded window, records every request head (in arrival order)
//! before answering, and stops accepting when dropped. All socket I/O has
//! finite timeouts and no server thread is ever joined. The `ETag` sent with
//! request *n* comes from a per-test script (the last entry repeats); the
//! server ignores `If-Match`, so ETag checks rest on the response header.
//!
//! Download: `download_ranged` runs on a detached thread under
//! `tauri::async_runtime::block_on`; the test waits with a timeout.
//!
//! Root: each test owns a fresh, uniquely named, existing root directory in
//! the system temp dir. Cleanup removes only the known payload, staging entry
//! and root, all non-recursively.
//!
//! ## CORE-06B — parallel ranged download (TDD RED)
//!
//! Gate: `cargo test --offline -p velocitydm ranged_parallel`.
//!
//! The `ranged_parallel_*` tests drive `download_ranged_parallel` against the
//! same loopback server, with a [`SegmentGate`] in front of it. The gate holds
//! the response to every request after the probe until both segment request
//! heads have arrived, or until [`GATE_WAIT`] elapses. Each release is
//! recorded *before* any response byte is written, so the tests prove both
//! GETs were in flight before either range body went out, rather than only
//! checking the final file. The wait is a `Condvar` with a finite timeout and
//! no sleeps or polling, so it is deterministic and bounded.
//!
//! RED expectation against the stub (which routes to the sequential path):
//! everything compiles, the probe/request-shape assertions pass, and both
//! tests fail on the concurrency proof. The first segment response is only
//! released after `GATE_WAIT` timed out with 1 of 2 segment GETs received.
//!
//! ## CORE-07C — admission-checked parallel download (TDD RED)
//!
//! Gate: `cargo test --offline -p velocitydm ranged_admission`.
//!
//! The `ranged_admission_*` tests drive `download_ranged_admitted` with a
//! test-owned [`Admission`] against the same loopback server. Capacity is
//! observed only through `try_acquire` outcomes. To inspect the budget while
//! the worker is mid-transfer, a *manual* [`SegmentGate`] holds every segment
//! response until the test opens it (bounded by [`MANUAL_GATE_WAIT`]; a
//! [`GateOpener`] opens it on every exit path). Waiting for segment arrivals
//! uses the gate's `Condvar` with a finite timeout ([`ARRIVAL_WAIT`]). The
//! dropped-waiter test aborts the awaiting task on Tauri's runtime and then
//! polls the budget (bounded by `DOWNLOAD_TIMEOUT`) to see the detached
//! worker release its permit.
//!
//! RED expectation against the stub (no admission, no I/O, always
//! `Err(Worker)`): everything compiles, earlier tests are unaffected, and
//! every `ranged_admission_*` test fails, none hangs:
//! - exhausted job count: the request/file checks pass, then the result is
//!   `Err(Worker)` instead of `Err(Admission(TooManyJobs))`;
//! - limits after the probe and failure release: "no probe request was sent";
//! - success and dropped-waiter: 0 of 2 segment GETs arrived within
//!   `ARRIVAL_WAIT`.

use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::admission::{Admission, AdmissionError};
use super::probe::ProbeDecision;
use super::ranged_download::{
    download_ranged, download_ranged_admitted, download_ranged_parallel, RangedDownloadError,
};
use super::ranges::{plan_ranges, ByteRange};
use super::segment_transfer::{ProtocolError, SegmentError};

/// Exactly 2 MiB: the smallest resource that is split in two.
const TOTAL: u64 = 2 * 1024 * 1024;
const HALF: u64 = TOTAL / 2;
const FIRST: ByteRange = ByteRange { start: 0, end: HALF - 1 };
const SECOND: ByteRange = ByteRange { start: HALF, end: TOTAL - 1 };
const CONNECTIONS: usize = 2;

const RESOURCE_PATH: &str = "/media/stable.bin";
const ETAG_V1: &str = "\"v1-2mib\"";
/// Same length as `ETAG_V1`: only the version differs.
const ETAG_V2: &str = "\"v2-2mib\"";
const PAYLOAD_FILE: &str = "payload.vdmpart";

/// How long the server keeps accepting connections.
const SERVE_WINDOW: Duration = Duration::from_secs(40);
/// Server-side per-read/write timeout and per-request-head deadline.
const IO_TIMEOUT: Duration = Duration::from_secs(5);
/// Upper bound on waiting for `download_ranged` to return.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(10);
const MAX_REQUEST_HEAD: usize = 16 * 1024;
/// Longest a gated segment response waits for its peer's request head. It
/// stays finite and well below `DOWNLOAD_TIMEOUT` and the client's 30 s read
/// timeout, so a sequential caller is still answered, just after the timeout.
const GATE_WAIT: Duration = Duration::from_secs(5);
/// Longest a manual gate holds a segment response before releasing it on its
/// own. Above `ARRIVAL_WAIT` (so the test can inspect the budget first) and
/// below the client's 30 s read timeout and `DOWNLOAD_TIMEOUT`.
const MANUAL_GATE_WAIT: Duration = Duration::from_secs(15);
/// Upper bound on waiting for the worker's segment GETs to reach the server.
const ARRIVAL_WAIT: Duration = Duration::from_secs(10);

type DownloadResult = Result<PathBuf, RangedDownloadError>;

// ---------------------------------------------------------------------------
// Synthetic resource
// ---------------------------------------------------------------------------

/// Resource byte at `offset`: never 0 (so preallocated-but-unwritten bytes are
/// visible), and because `HALF % 251 != 0` the two halves differ at every
/// relative offset (so swapped or misplaced halves are visible).
fn byte_at(offset: u64) -> u8 {
    (offset % 251) as u8 + 1
}

fn body_for(range: ByteRange) -> Vec<u8> {
    (range.start..=range.end).map(byte_at).collect()
}

/// First offset in `range` whose byte is not the resource byte.
fn first_mismatch(contents: &[u8], range: ByteRange) -> Option<u64> {
    (range.start..=range.end).find(|&o| contents.get(o as usize) != Some(&byte_at(o)))
}

// ---------------------------------------------------------------------------
// Test-owned root
// ---------------------------------------------------------------------------

static ROOT_SEQ: AtomicU64 = AtomicU64::new(0);

struct TestRoot {
    root: PathBuf,
    id: &'static str,
}

impl TestRoot {
    fn new(id: &'static str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for _ in 0..16 {
            let seq = ROOT_SEQ.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "velocitydm-ranged-{id}-{}-{nanos}-{seq}",
                std::process::id()
            ));
            match fs::create_dir(&root) {
                Ok(()) => return TestRoot { root, id },
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("create test root {}: {e}", root.display()),
            }
        }
        panic!("could not create a unique test root for {id}");
    }

    fn stage_name(&self) -> String {
        format!(".velocitydm-{}", self.id)
    }

    fn stage(&self) -> PathBuf {
        self.root.join(self.stage_name())
    }

    fn payload(&self) -> PathBuf {
        self.stage().join(PAYLOAD_FILE)
    }
}

impl Drop for TestRoot {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.payload());
        let _ = fs::remove_dir(self.stage());
        let _ = fs::remove_file(self.stage());
        let _ = fs::remove_dir(&self.root);
    }
}

fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("list {}: {e}", dir.display()))
        .map(|entry| {
            entry
                .expect("directory entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

// ---------------------------------------------------------------------------
// Bounded loopback resource server
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Mode {
    /// Answer `Range: bytes=a-b` with an exact `206`.
    Ranged,
    /// Ignore `Range` and send the whole resource with `200`.
    IgnoreRange,
}

struct Fixture {
    mode: Mode,
    /// `ETag` for request n (`None`: omit); the last entry repeats.
    etags: Vec<Option<&'static str>>,
}

impl Fixture {
    fn ranged(etags: Vec<Option<&'static str>>) -> Self {
        Fixture {
            mode: Mode::Ranged,
            etags,
        }
    }
}

#[derive(Clone, Debug)]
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

type RequestLog = Arc<Mutex<Vec<SeenRequest>>>;

/// Holds the response to every segment request (any request after the probe,
/// i.e. log index > 0) until `expected` segment request heads have been
/// recorded, or until [`GATE_WAIT`] elapses, whichever comes first. Each
/// release is recorded before the server writes any byte of that response.
///
/// A *manual* gate ([`SegmentGate::manual`]) never fills up: it holds every
/// segment response until [`SegmentGate::open`] is called, or until
/// [`MANUAL_GATE_WAIT`] elapses.
struct SegmentGate {
    expected: usize,
    /// Longest a single response is held.
    wait: Duration,
    state: Mutex<GateState>,
    arrived_cv: Condvar,
}

#[derive(Default)]
struct GateState {
    /// Segment request heads recorded so far.
    arrived: usize,
    /// Set by [`SegmentGate::open`]: release everything now and from now on.
    opened: bool,
    releases: Vec<GateRelease>,
}

#[derive(Clone, Copy, Debug)]
struct GateRelease {
    /// Index of the released request in the server's request log.
    request_index: usize,
    /// Segment request heads already recorded when this response was released.
    arrived: usize,
    /// The release happened because `GATE_WAIT` elapsed, not because all
    /// expected segment requests arrived.
    timed_out: bool,
}

impl SegmentGate {
    fn new(expected: usize) -> Arc<Self> {
        Self::with(expected, GATE_WAIT)
    }

    /// A gate that only [`SegmentGate::open`] (or [`MANUAL_GATE_WAIT`]) releases.
    fn manual() -> Arc<Self> {
        Self::with(usize::MAX, MANUAL_GATE_WAIT)
    }

    fn with(expected: usize, wait: Duration) -> Arc<Self> {
        Arc::new(Self {
            expected,
            wait,
            state: Mutex::new(GateState::default()),
            arrived_cv: Condvar::new(),
        })
    }

    /// Release every held response and every later one.
    fn open(&self) {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .opened = true;
        self.arrived_cv.notify_all();
    }

    /// Block (bounded by `timeout`) until at least `count` segment request
    /// heads have been recorded; returns how many were.
    fn wait_for_arrivals(&self, count: usize, timeout: Duration) -> usize {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let (state, _) = self
            .arrived_cv
            .wait_timeout_while(state, timeout, |s| s.arrived < count)
            .unwrap_or_else(PoisonError::into_inner);
        state.arrived
    }

    /// Count this segment request as arrived, then block (bounded by
    /// `self.wait`) until all expected segment requests have arrived or the
    /// gate was opened.
    fn hold(&self, request_index: usize) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.arrived += 1;
        self.arrived_cv.notify_all();
        // `wait_timeout_while` re-checks the condition on spurious wake-ups and
        // never waits longer than `self.wait` in total.
        let (mut state, wait) = self
            .arrived_cv
            .wait_timeout_while(state, self.wait, |s| !s.opened && s.arrived < self.expected)
            .unwrap_or_else(PoisonError::into_inner);
        let arrived = state.arrived;
        state.releases.push(GateRelease {
            request_index,
            arrived,
            timed_out: wait.timed_out(),
        });
    }

    fn releases(&self) -> Vec<GateRelease> {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .releases
            .clone()
    }
}

/// Opens its gate when dropped, so a failing test never leaves a worker
/// parked on held responses until `MANUAL_GATE_WAIT`.
struct GateOpener<'a>(&'a SegmentGate);

impl Drop for GateOpener<'_> {
    fn drop(&mut self) {
        self.0.open();
    }
}

struct ResourceServer {
    url: reqwest::Url,
    log: RequestLog,
    stop: Arc<AtomicBool>,
}

impl ResourceServer {
    fn start(fixture: Fixture) -> Self {
        Self::start_with_gate(fixture, None)
    }

    /// Like [`ResourceServer::start`], but every segment response passes
    /// through `gate` first.
    fn start_gated(fixture: Fixture, gate: &Arc<SegmentGate>) -> Self {
        Self::start_with_gate(fixture, Some(Arc::clone(gate)))
    }

    fn start_with_gate(fixture: Fixture, gate: Option<Arc<SegmentGate>>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
        listener
            .set_nonblocking(true)
            .expect("set listener non-blocking");
        let port = listener.local_addr().expect("listener local addr").port();
        let url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}{RESOURCE_PATH}"))
            .expect("loopback url");
        let log = RequestLog::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (thread_log, thread_stop) = (Arc::clone(&log), Arc::clone(&stop));
        // Detached on purpose: bounded by SERVE_WINDOW and the stop flag.
        let fixture = Arc::new(fixture);
        thread::spawn(move || accept_loop(&listener, &fixture, &thread_log, &thread_stop, &gate));
        Self { url, log, stop }
    }

    fn requests(&self) -> Vec<SeenRequest> {
        self.log
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

impl Drop for ResourceServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn accept_loop(
    listener: &TcpListener,
    fixture: &Arc<Fixture>,
    log: &RequestLog,
    stop: &AtomicBool,
    gate: &Option<Arc<SegmentGate>>,
) {
    let deadline = Instant::now() + SERVE_WINDOW;
    while !stop.load(Ordering::Relaxed) && Instant::now() < deadline {
        match listener.accept() {
            Ok((stream, _)) => {
                let (fixture, log, gate) = (Arc::clone(fixture), Arc::clone(log), gate.clone());
                // Detached: every read/write and the gate wait have a finite timeout.
                thread::spawn(move || serve_connection(stream, &fixture, &log, gate.as_deref()));
            }
            Err(_) => thread::sleep(POLL),
        }
    }
}

/// Serve keep-alive requests until EOF, timeout or a write error.
fn serve_connection(
    mut stream: TcpStream,
    fixture: &Fixture,
    log: &RequestLog,
    gate: Option<&SegmentGate>,
) {
    // Accepted sockets can inherit non-blocking mode (Windows).
    if stream.set_nonblocking(false).is_err()
        || stream.set_read_timeout(Some(IO_TIMEOUT)).is_err()
        || stream.set_write_timeout(Some(IO_TIMEOUT)).is_err()
    {
        return;
    }
    let mut pending = Vec::new();
    while let Some(head) = read_request_head(&mut stream, &mut pending) {
        let request = SeenRequest::parse(&head);
        let index = {
            let mut log = log.lock().unwrap_or_else(PoisonError::into_inner);
            log.push(request.clone());
            log.len() - 1
        };
        // Index 0 is always the probe; everything after it is a segment.
        if let Some(gate) = gate.filter(|_| index > 0) {
            gate.hold(index);
        }
        let response = respond(fixture, index, &request);
        if stream.write_all(&response).and_then(|()| stream.flush()).is_err() {
            return;
        }
    }
}

/// Next request head from `pending` + the stream; leftover bytes stay pending.
fn read_request_head(stream: &mut TcpStream, pending: &mut Vec<u8>) -> Option<Vec<u8>> {
    let deadline = Instant::now() + IO_TIMEOUT;
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(end) = pending.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = pending.split_off(end + 4);
            return Some(std::mem::replace(pending, rest));
        }
        if Instant::now() >= deadline || pending.len() >= MAX_REQUEST_HEAD {
            return None;
        }
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(n) => pending.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(_) => return None,
        }
    }
}

/// `Range: bytes=a-b` with `a <= b < TOTAL`, present exactly once.
fn requested_range(request: &SeenRequest) -> Option<ByteRange> {
    let values = request.values("range");
    let [value] = values.as_slice() else {
        return None;
    };
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    let range = ByteRange {
        start: start.parse().ok()?,
        end: end.parse().ok()?,
    };
    (range.start <= range.end && range.end < TOTAL).then_some(range)
}

fn respond(fixture: &Fixture, index: usize, request: &SeenRequest) -> Vec<u8> {
    let etag = fixture
        .etags
        .get(index)
        .or(fixture.etags.last())
        .copied()
        .flatten();
    let mut headers: Vec<(&str, String)> = Vec::new();
    if let Some(tag) = etag {
        headers.push(("ETag", tag.to_owned()));
    }
    let range = match fixture.mode {
        Mode::IgnoreRange => ByteRange { start: 0, end: TOTAL - 1 },
        Mode::Ranged => match requested_range(request) {
            Some(range) => range,
            None => {
                headers.push(("Content-Range", format!("bytes */{TOTAL}")));
                headers.push(("Content-Length", "0".to_owned()));
                return head("416 Range Not Satisfiable", &headers);
            }
        },
    };
    let status = match fixture.mode {
        Mode::Ranged => {
            headers.push((
                "Content-Range",
                format!("bytes {}-{}/{TOTAL}", range.start, range.end),
            ));
            "206 Partial Content"
        }
        Mode::IgnoreRange => "200 OK",
    };
    headers.push(("Content-Length", (range.end - range.start + 1).to_string()));
    let mut response = head(status, &headers);
    response.extend_from_slice(&body_for(range));
    response
}

fn head(status_line: &str, headers: &[(&str, String)]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status_line}\r\n");
    for (name, value) in headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str("\r\n");
    out.into_bytes()
}

// ---------------------------------------------------------------------------
// Driver and request assertions
// ---------------------------------------------------------------------------

fn run_download(url: reqwest::Url, root: &TestRoot) -> DownloadResult {
    let (tx, rx) = mpsc::channel();
    let (dir, id) = (root.root.clone(), root.id.to_owned());
    thread::spawn(move || {
        let result =
            tauri::async_runtime::block_on(download_ranged(url, dir, id, CONNECTIONS));
        let _ = tx.send(result);
    });
    rx.recv_timeout(DOWNLOAD_TIMEOUT)
        .expect("download_ranged did not return within its bounded window")
}

/// Like [`run_download`], but through `download_ranged_parallel`.
fn run_parallel_download(url: reqwest::Url, root: &TestRoot) -> DownloadResult {
    let (tx, rx) = mpsc::channel();
    let (dir, id) = (root.root.clone(), root.id.to_owned());
    thread::spawn(move || {
        let result = tauri::async_runtime::block_on(download_ranged_parallel(
            url,
            dir,
            id,
            CONNECTIONS,
        ));
        let _ = tx.send(result);
    });
    rx.recv_timeout(DOWNLOAD_TIMEOUT)
        .expect("download_ranged_parallel did not return within its bounded window")
}

/// Start `download_ranged_admitted` on a detached thread; the result arrives
/// on the returned channel.
fn spawn_admitted_download(
    admission: &Arc<Admission>,
    url: reqwest::Url,
    root: &TestRoot,
) -> mpsc::Receiver<DownloadResult> {
    let (tx, rx) = mpsc::channel();
    let (admission, dir, id) = (Arc::clone(admission), root.root.clone(), root.id.to_owned());
    thread::spawn(move || {
        let result = tauri::async_runtime::block_on(download_ranged_admitted(
            &admission,
            url,
            dir,
            id,
            CONNECTIONS,
        ));
        let _ = tx.send(result);
    });
    rx
}

fn recv_admitted(rx: &mpsc::Receiver<DownloadResult>) -> DownloadResult {
    rx.recv_timeout(DOWNLOAD_TIMEOUT)
        .expect("download_ranged_admitted did not return within its bounded window")
}

/// Like [`run_download`], but through `download_ranged_admitted`.
fn run_admitted_download(
    admission: &Arc<Admission>,
    url: reqwest::Url,
    root: &TestRoot,
) -> DownloadResult {
    recv_admitted(&spawn_admitted_download(admission, url, root))
}

/// Test budgets always use `max_file_bytes == max_reserved_bytes == budget`,
/// so a single `try_acquire(budget)` proves every reserved byte is free.
fn new_admission(max_jobs: usize, budget: u64) -> Arc<Admission> {
    Arc::new(Admission::new(max_jobs, budget, budget).unwrap_or_else(|e| {
        panic!("fixture: Admission::new({max_jobs}, {budget}, {budget}) failed: {e:?}")
    }))
}

/// One `try_acquire(expected)`, released immediately.
fn try_slot(admission: &Admission, expected: u64) -> Result<(), AdmissionError> {
    admission.try_acquire(expected).map(drop)
}

/// Proves every job slot and every reserved byte is free right now:
/// `max_jobs` permits are admitted at once, the first for the whole budget.
fn expect_fully_released(admission: &Admission, max_jobs: usize, budget: u64, case: &str) {
    let mut held = Vec::with_capacity(max_jobs);
    for i in 0..max_jobs {
        let expected = if i == 0 { budget } else { 0 };
        match admission.try_acquire(expected) {
            Ok(permit) => held.push(permit),
            Err(e) => panic!(
                "{case}: admission still held after the call returned: \
                 try_acquire({expected}) for slot {} of {max_jobs} -> {e:?}",
                i + 1
            ),
        }
    }
}

/// Polls (bounded by `timeout`) until `try_acquire(budget)` is admitted.
fn wait_until_admissible(admission: &Admission, budget: u64, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if try_slot(admission, budget).is_ok() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(POLL);
    }
}

/// Payload is exactly the resource and nothing else exists under root.
fn expect_staged_exact(root: &TestRoot, case: &str) {
    let contents =
        fs::read(root.payload()).unwrap_or_else(|e| panic!("{case}: read staged payload: {e}"));
    assert_eq!(contents.len() as u64, TOTAL, "{case}: payload length");
    for range in [FIRST, SECOND] {
        assert_eq!(
            first_mismatch(&contents, range),
            None,
            "{case}: payload bytes in {range:?} must equal the resource bytes"
        );
    }
    assert_eq!(entries(&root.root), [root.stage_name()], "{case}: root entries");
    assert_eq!(entries(&root.stage()), [PAYLOAD_FILE], "{case}: stage entries");
}

/// Checks that the requests after the probe are exactly the two planned
/// halves, in any arrival order, each a conditional GET with exact disjoint
/// ranges. Returns the range of each segment request in log order.
fn expect_parallel_segments(requests: &[SeenRequest], case: &str) -> Vec<ByteRange> {
    assert_eq!(
        requests.len(),
        1 + CONNECTIONS,
        "{case}: exactly one probe and one request per planned range, no retry: {requests:#?}"
    );
    let ranges: Vec<ByteRange> = requests[1..]
        .iter()
        .enumerate()
        .map(|(i, request)| {
            requested_range(request).unwrap_or_else(|| {
                panic!("{case}: segment request {} lacks one exact Range: {request:#?}", i + 1)
            })
        })
        .collect();
    for (i, (request, range)) in requests[1..].iter().zip(&ranges).enumerate() {
        expect_segment_request(request, *range, ETAG_V1, &format!("{case}: segment request {}", i + 1));
    }
    let mut sorted = ranges.clone();
    sorted.sort_by_key(|range| range.start);
    assert_eq!(
        sorted,
        [FIRST, SECOND],
        "{case}: segment requests must cover the two disjoint planned halves exactly once"
    );
    ranges
}

/// Proves that every segment response was released only after both segment
/// GETs had reached the server, i.e. before either range body was returned.
fn expect_both_in_flight_before_any_body(gate: &SegmentGate, case: &str) {
    let releases = gate.releases();
    assert_eq!(
        releases.len(),
        CONNECTIONS,
        "{case}: one gated release per segment request: {releases:?}"
    );
    for release in &releases {
        assert!(
            !release.timed_out && release.arrived == CONNECTIONS,
            "{case}: response to request {} was released with only {} of {CONNECTIONS} \
             segment GETs received (gate timed out after {GATE_WAIT:?}: {}); the ranges were \
             not in flight concurrently before a range body was returned",
            release.request_index,
            release.arrived,
            release.timed_out,
        );
    }
}

fn expect_base_request(request: &SeenRequest, range: &str, what: &str) {
    assert_eq!(
        request.request_line,
        format!("GET {RESOURCE_PATH} HTTP/1.1"),
        "{what}: request line"
    );
    assert_eq!(request.values("range"), [range], "{what}: Range header");
    assert_eq!(
        request.values("accept-encoding"),
        ["identity"],
        "{what}: Accept-Encoding header"
    );
    for forbidden in [
        "cookie",
        "authorization",
        "proxy-authorization",
        "referer",
        "user-agent",
    ] {
        assert!(
            request.values(forbidden).is_empty(),
            "{what}: must not send `{forbidden}`"
        );
    }
}

/// All recorded requests; the first must be the single unconditional probe.
fn requests_after_probe(server: &ResourceServer, case: &str) -> Vec<SeenRequest> {
    let requests = server.requests();
    assert!(
        !requests.is_empty(),
        "{case}: download_ranged never contacted the loopback server: no probe request was sent"
    );
    expect_base_request(&requests[0], "bytes=0-0", &format!("{case}: probe"));
    assert!(
        requests[0].values("if-match").is_empty(),
        "{case}: probe must not be conditional"
    );
    requests
}

fn expect_segment_request(request: &SeenRequest, range: ByteRange, etag: &str, what: &str) {
    expect_base_request(
        request,
        &format!("bytes={}-{}", range.start, range.end),
        what,
    );
    assert_eq!(
        request.values("if-match"),
        [etag],
        "{what}: If-Match must carry the probed strong ETag verbatim, once"
    );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn ranged_download_two_disjoint_ranges_stage_exact_bytes() {
    assert_eq!(
        plan_ranges(TOTAL, CONNECTIONS, true),
        [FIRST, SECOND],
        "fixture: 2 MiB with 2 connections must plan two disjoint halves"
    );
    assert!(
        (0..HALF).all(|i| byte_at(i) != byte_at(HALF + i)),
        "fixture: halves must differ at every relative offset"
    );

    let root = TestRoot::new("dl-success");
    let server = ResourceServer::start(Fixture::ranged(vec![Some(ETAG_V1)]));
    let result = run_download(server.url.clone(), &root);

    let requests = requests_after_probe(&server, "success");
    assert_eq!(
        requests.len(),
        3,
        "exactly one probe and two segment requests, sequential: {requests:#?}"
    );
    expect_segment_request(&requests[1], FIRST, ETAG_V1, "first segment");
    expect_segment_request(&requests[2], SECOND, ETAG_V1, "second segment");

    let path = result.unwrap_or_else(|err| panic!("expected Ok(payload path), got Err({err:?})"));
    assert_eq!(path, root.payload(), "must return the owned .vdmpart path");
    let contents = fs::read(&path).expect("read staged payload");
    assert_eq!(contents.len() as u64, TOTAL, "payload length");
    for range in [FIRST, SECOND] {
        assert_eq!(
            first_mismatch(&contents, range),
            None,
            "payload bytes in {range:?} must equal the resource bytes"
        );
    }
    // Nothing renamed, published or added.
    assert_eq!(entries(&root.root), [root.stage_name()]);
    assert_eq!(entries(&root.stage()), [PAYLOAD_FILE]);
}

#[test]
fn ranged_download_changed_etag_is_refused_without_success() {
    let root = TestRoot::new("dl-changed-etag");
    // Probe and first segment see v1; the second segment sees a same-length v2.
    let server = ResourceServer::start(Fixture::ranged(vec![
        Some(ETAG_V1),
        Some(ETAG_V1),
        Some(ETAG_V2),
    ]));
    let result = run_download(server.url.clone(), &root);

    let requests = requests_after_probe(&server, "changed ETag");
    assert_eq!(
        requests.len(),
        3,
        "probe plus two segments, then stop; no retry or restart: {requests:#?}"
    );
    expect_segment_request(&requests[1], FIRST, ETAG_V1, "first segment");
    expect_segment_request(&requests[2], SECOND, ETAG_V1, "second segment");

    match &result {
        Err(RangedDownloadError::Segment {
            range,
            source: SegmentError::Protocol(ProtocolError::EtagMismatch),
        }) => assert_eq!(*range, SECOND, "failed range"),
        other => panic!("expected Err(Segment {{ SECOND, EtagMismatch }}), got {other:?}"),
    }

    // The incomplete artifact stays in place: never renamed or deleted, and
    // no byte of the changed version was written.
    assert_eq!(entries(&root.root), [root.stage_name()]);
    assert_eq!(entries(&root.stage()), [PAYLOAD_FILE]);
    let contents = fs::read(root.payload()).expect("read staged payload");
    assert_eq!(contents.len() as u64, TOTAL, "payload length");
    if let Some(i) = contents[HALF as usize..].iter().position(|&b| b != 0) {
        panic!("changed-version bytes were written at offset {}", HALF + i as u64);
    }
}

#[test]
fn ranged_download_missing_etag_or_non_ranged_refused_before_stage_creation() {
    let cases = [
        ("missing ETag", "dl-missing-etag", Fixture::ranged(vec![None])),
        (
            "weak ETag",
            "dl-weak-etag",
            Fixture::ranged(vec![Some("W/\"v1-2mib\"")]),
        ),
        (
            "server ignores ranges",
            "dl-not-ranged",
            Fixture {
                mode: Mode::IgnoreRange,
                etags: vec![Some(ETAG_V1)],
            },
        ),
    ];
    for (case, id, fixture) in cases {
        let not_ranged = matches!(fixture.mode, Mode::IgnoreRange);
        let root = TestRoot::new(id);
        let server = ResourceServer::start(fixture);
        let result = run_download(server.url.clone(), &root);

        let requests = requests_after_probe(&server, case);
        assert_eq!(
            requests.len(),
            1,
            "{case}: only the single probe may be sent: {requests:#?}"
        );
        match (&result, not_ranged) {
            (Err(RangedDownloadError::NoStrongEtag), false) => {}
            (
                Err(RangedDownloadError::NotRanged(ProbeDecision::Single { total: Some(TOTAL) })),
                true,
            ) => {}
            (other, _) => panic!("{case}: unexpected result {other:?}"),
        }
        assert!(
            entries(&root.root).is_empty(),
            "{case}: nothing may be created under root before a usable probe"
        );
    }
}

#[test]
fn ranged_download_never_overwrites_or_reuses_existing_stage() {
    const MARKER: &[u8] = b"pre-existing artifact";
    for (case, id, as_dir) in [
        ("existing staging directory", "dl-collision-dir", true),
        ("existing file at staging path", "dl-collision-file", false),
    ] {
        let root = TestRoot::new(id);
        let marker_path = if as_dir {
            fs::create_dir(root.stage()).expect("pre-create staging dir");
            root.payload()
        } else {
            root.stage()
        };
        fs::write(&marker_path, MARKER).expect("write pre-existing artifact");

        let server = ResourceServer::start(Fixture::ranged(vec![Some(ETAG_V1)]));
        let result = run_download(server.url.clone(), &root);

        let requests = requests_after_probe(&server, case);
        assert_eq!(
            requests.len(),
            1,
            "{case}: no segment request after a refused stage: {requests:#?}"
        );
        match &result {
            Err(RangedDownloadError::Stage(err)) if err.kind() == ErrorKind::AlreadyExists => {}
            other => panic!("{case}: expected Err(Stage(AlreadyExists)), got {other:?}"),
        }
        assert_eq!(
            fs::read(&marker_path).expect("read pre-existing artifact"),
            MARKER,
            "{case}: pre-existing artifact must be left untouched"
        );
        assert_eq!(entries(&root.root), [root.stage_name()], "{case}: root entries");
        if as_dir {
            assert_eq!(entries(&root.stage()), [PAYLOAD_FILE], "{case}: stage entries");
        }
    }
}

// ---------------------------------------------------------------------------
// CORE-06B: parallel ranged download
// ---------------------------------------------------------------------------

#[test]
fn ranged_parallel_two_ranges_in_flight_before_any_body_and_stage_exact_bytes() {
    assert_eq!(
        plan_ranges(TOTAL, CONNECTIONS, true),
        [FIRST, SECOND],
        "fixture: 2 MiB with 2 connections must plan two disjoint halves"
    );

    let root = TestRoot::new("par-success");
    let gate = SegmentGate::new(CONNECTIONS);
    let server = ResourceServer::start_gated(Fixture::ranged(vec![Some(ETAG_V1)]), &gate);
    let result = run_parallel_download(server.url.clone(), &root);

    let case = "parallel success";
    let requests = requests_after_probe(&server, case);
    expect_parallel_segments(&requests, case);
    // The core claim: both GETs reached the server before either body left it.
    expect_both_in_flight_before_any_body(&gate, case);

    let path = result.unwrap_or_else(|err| panic!("expected Ok(payload path), got Err({err:?})"));
    assert_eq!(path, root.payload(), "must return the owned .vdmpart path");
    let contents = fs::read(&path).expect("read staged payload");
    assert_eq!(contents.len() as u64, TOTAL, "payload length");
    for range in [FIRST, SECOND] {
        assert_eq!(
            first_mismatch(&contents, range),
            None,
            "payload bytes in {range:?} must equal the resource bytes"
        );
    }
    // Nothing renamed, published or added.
    assert_eq!(entries(&root.root), [root.stage_name()]);
    assert_eq!(entries(&root.stage()), [PAYLOAD_FILE]);
}

#[test]
fn ranged_parallel_changed_etag_with_in_flight_peer_never_succeeds_or_publishes() {
    let root = TestRoot::new("par-changed-etag");
    let gate = SegmentGate::new(CONNECTIONS);
    // Probe and the first segment request to arrive see v1; the second
    // segment request to arrive (its peer already in flight) sees a
    // same-length v2.
    let server = ResourceServer::start_gated(
        Fixture::ranged(vec![Some(ETAG_V1), Some(ETAG_V1), Some(ETAG_V2)]),
        &gate,
    );
    let result = run_parallel_download(server.url.clone(), &root);

    let case = "parallel changed ETag";
    let requests = requests_after_probe(&server, case);
    let ranges = expect_parallel_segments(&requests, case);
    // Both requests were in flight when the changed version answered.
    expect_both_in_flight_before_any_body(&gate, case);

    // Log index 2 received v2; log index 1 is its in-flight v1 peer.
    let (peer, changed) = (ranges[0], ranges[1]);
    match &result {
        Err(RangedDownloadError::Segment {
            range,
            source: SegmentError::Protocol(ProtocolError::EtagMismatch),
        }) => assert_eq!(*range, changed, "failed range must be the one answered with v2"),
        other => panic!("expected Err(Segment {{ {changed:?}, EtagMismatch }}), got {other:?}"),
    }

    // Staging stays in place: never renamed, published or deleted.
    assert_eq!(entries(&root.root), [root.stage_name()]);
    assert_eq!(entries(&root.stage()), [PAYLOAD_FILE]);
    let contents = fs::read(root.payload()).expect("read staged payload");
    assert_eq!(contents.len() as u64, TOTAL, "payload length");
    // No byte of the changed version was written.
    let changed_bytes = &contents[changed.start as usize..=changed.end as usize];
    if let Some(i) = changed_bytes.iter().position(|&b| b != 0) {
        panic!("changed-version bytes were written at offset {}", changed.start + i as u64);
    }
    // The in-flight peer was drained (awaited to completion) before returning,
    // not abandoned mid-transfer.
    assert_eq!(
        first_mismatch(&contents, peer),
        None,
        "in-flight peer {peer:?} must be drained to completion before the call returns"
    );
}

// ---------------------------------------------------------------------------
// CORE-07C: admission-checked parallel download
// ---------------------------------------------------------------------------

#[test]
fn ranged_admission_exhausted_job_count_sends_no_request_and_creates_nothing() {
    let case = "exhausted job count";
    let admission = new_admission(1, TOTAL);
    let other_job = admission
        .try_acquire(0)
        .expect("fixture: another job takes the only slot");
    let root = TestRoot::new("adm-no-slot");
    let server = ResourceServer::start(Fixture::ranged(vec![Some(ETAG_V1)]));
    let result = run_admitted_download(&admission, server.url.clone(), &root);

    let requests = server.requests();
    assert!(
        requests.is_empty(),
        "{case}: no HTTP request may be sent without a job slot: {requests:#?}"
    );
    assert!(
        entries(&root.root).is_empty(),
        "{case}: nothing may be created under root without a job slot"
    );
    match &result {
        Err(RangedDownloadError::Admission(AdmissionError::TooManyJobs)) => {}
        other => panic!("{case}: expected Err(Admission(TooManyJobs)), got {other:?}"),
    }

    // The refused call reserved nothing: the other job still holds the only
    // slot, and once it ends the whole budget is free again.
    assert_eq!(
        try_slot(&admission, 0),
        Err(AdmissionError::TooManyJobs),
        "{case}: the other job must still hold the only slot"
    );
    drop(other_job);
    expect_fully_released(&admission, 1, TOTAL, case);
}

#[test]
fn ranged_admission_limits_exceeded_after_probe_send_only_the_probe_and_create_no_stage() {
    // (case, root id, max jobs, budget, bytes held by another job, refusal)
    let cases = [
        (
            "per-file limit",
            "adm-file-limit",
            1,
            TOTAL - 1,
            None,
            AdmissionError::FileTooLarge,
        ),
        (
            "reserved-byte budget",
            "adm-byte-budget",
            2,
            TOTAL,
            Some(1),
            AdmissionError::BytesUnavailable,
        ),
    ];
    for (case, id, max_jobs, budget, other_bytes, refusal) in cases {
        let admission = new_admission(max_jobs, budget);
        let other_job = other_bytes.map(|bytes| {
            admission.try_acquire(bytes).unwrap_or_else(|e| {
                panic!("{case}: fixture: another job reserves {bytes} B: {e:?}")
            })
        });
        let root = TestRoot::new(id);
        let server = ResourceServer::start(Fixture::ranged(vec![Some(ETAG_V1)]));
        let result = run_admitted_download(&admission, server.url.clone(), &root);

        let requests = requests_after_probe(&server, case);
        assert_eq!(
            requests.len(),
            1,
            "{case}: only the probe may be sent when the probed total cannot be reserved: \
             {requests:#?}"
        );
        assert!(
            entries(&root.root).is_empty(),
            "{case}: no staging may be created when the probed total cannot be reserved"
        );
        match &result {
            Err(RangedDownloadError::Admission(err)) if *err == refusal => {}
            other => panic!("{case}: expected Err(Admission({refusal:?})), got {other:?}"),
        }

        // The job slot taken before the probe was released on failure.
        drop(other_job);
        expect_fully_released(&admission, max_jobs, budget, case);
    }
}

#[test]
fn ranged_admission_success_holds_slot_and_total_until_worker_exit_then_releases() {
    const JOBS: usize = 2;
    let case = "admitted success";
    let admission = new_admission(JOBS, TOTAL);
    let root = TestRoot::new("adm-success");
    let gate = SegmentGate::manual();
    let _opener = GateOpener(&gate);
    let server = ResourceServer::start_gated(Fixture::ranged(vec![Some(ETAG_V1)]), &gate);
    let pending = spawn_admitted_download(&admission, server.url.clone(), &root);

    let arrived = gate.wait_for_arrivals(CONNECTIONS, ARRIVAL_WAIT);
    assert_eq!(
        arrived, CONNECTIONS,
        "{case}: worker never reached segment transfer: {arrived} of {CONNECTIONS} segment \
         GETs arrived within {ARRIVAL_WAIT:?}"
    );

    // Mid-transfer, the worker holds exactly one slot and the whole probed
    // total: one more byte does not fit, one more slot does, two do not.
    assert_eq!(
        try_slot(&admission, 1),
        Err(AdmissionError::BytesUnavailable),
        "{case}: the probed total must stay reserved while ranges are in flight"
    );
    let second = admission
        .try_acquire(0)
        .unwrap_or_else(|e| panic!("{case}: the second slot must be free mid-transfer: {e:?}"));
    assert_eq!(
        try_slot(&admission, 0),
        Err(AdmissionError::TooManyJobs),
        "{case}: the worker must hold its job slot while ranges are in flight"
    );
    drop(second);

    gate.open();
    let result = recv_admitted(&pending);

    let requests = requests_after_probe(&server, case);
    expect_parallel_segments(&requests, case);
    let path =
        result.unwrap_or_else(|err| panic!("{case}: expected Ok(payload path), got Err({err:?})"));
    assert_eq!(path, root.payload(), "{case}: must return the owned .vdmpart path");
    expect_staged_exact(&root, case);

    // Released on successful worker exit, before the result was delivered.
    expect_fully_released(&admission, JOBS, TOTAL, case);
}

#[test]
fn ranged_admission_dropped_waiter_keeps_permit_until_worker_finishes() {
    let case = "dropped waiter";
    let admission = new_admission(1, TOTAL);
    let root = TestRoot::new("adm-waiter-gone");
    let gate = SegmentGate::manual();
    let _opener = GateOpener(&gate);
    let server = ResourceServer::start_gated(Fixture::ranged(vec![Some(ETAG_V1)]), &gate);

    let waiter = {
        let (admission, url) = (Arc::clone(&admission), server.url.clone());
        let (dir, id) = (root.root.clone(), root.id.to_owned());
        tauri::async_runtime::spawn(async move {
            download_ranged_admitted(&admission, url, dir, id, CONNECTIONS).await
        })
    };

    let arrived = gate.wait_for_arrivals(CONNECTIONS, ARRIVAL_WAIT);
    assert_eq!(
        arrived, CONNECTIONS,
        "{case}: worker never reached segment transfer: {arrived} of {CONNECTIONS} segment \
         GETs arrived within {ARRIVAL_WAIT:?}"
    );

    // The waiter goes away while both range responses are still held.
    waiter.abort();
    let joined = tauri::async_runtime::block_on(waiter);
    assert!(
        joined.is_err(),
        "{case}: the awaiting task must have been cancelled mid-transfer, got {joined:?}"
    );
    assert_eq!(
        try_slot(&admission, 0),
        Err(AdmissionError::TooManyJobs),
        "{case}: the worker must keep its job slot after the waiter went away"
    );

    // The detached worker finishes on its own and only then releases.
    gate.open();
    assert!(
        wait_until_admissible(&admission, TOTAL, DOWNLOAD_TIMEOUT),
        "{case}: the detached worker never released its permit within {DOWNLOAD_TIMEOUT:?}"
    );
    let requests = requests_after_probe(&server, case);
    expect_parallel_segments(&requests, case);
    expect_staged_exact(&root, case);
    expect_fully_released(&admission, 1, TOTAL, case);
}

#[test]
fn ranged_admission_failures_release_the_permit() {
    let cases = [
        (
            "missing ETag (after the slot, before byte reservation)",
            "adm-missing-etag",
            Fixture::ranged(vec![None]),
            false,
        ),
        (
            "changed ETag (after byte reservation and stage)",
            "adm-changed-etag",
            Fixture::ranged(vec![Some(ETAG_V1), Some(ETAG_V1), Some(ETAG_V2)]),
            true,
        ),
    ];
    for (case, id, fixture, staged) in cases {
        let admission = new_admission(1, TOTAL);
        let root = TestRoot::new(id);
        let server = ResourceServer::start(fixture);
        let result = run_admitted_download(&admission, server.url.clone(), &root);

        let requests = requests_after_probe(&server, case);
        if staged {
            // Log index 2 received v2.
            let ranges = expect_parallel_segments(&requests, case);
            match &result {
                Err(RangedDownloadError::Segment {
                    range,
                    source: SegmentError::Protocol(ProtocolError::EtagMismatch),
                }) => assert_eq!(*range, ranges[1], "{case}: failed range"),
                other => {
                    panic!("{case}: expected Err(Segment {{ .., EtagMismatch }}), got {other:?}")
                }
            }
            // The incomplete artifact stays in place: never renamed or deleted.
            assert_eq!(entries(&root.root), [root.stage_name()], "{case}: root entries");
            assert_eq!(entries(&root.stage()), [PAYLOAD_FILE], "{case}: stage entries");
        } else {
            assert_eq!(
                requests.len(),
                1,
                "{case}: only the single probe may be sent: {requests:#?}"
            );
            match &result {
                Err(RangedDownloadError::NoStrongEtag) => {}
                other => panic!("{case}: expected Err(NoStrongEtag), got {other:?}"),
            }
            assert!(
                entries(&root.root).is_empty(),
                "{case}: nothing may be created under root before a usable probe"
            );
        }

        // Released on failure, before the result was delivered.
        expect_fully_released(&admission, 1, TOTAL, case);
    }
}
