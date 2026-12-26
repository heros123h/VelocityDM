//! CORE-08B Wave 1 — admitted download then no-replace publish (TDD RED).
//!
//! Gate: `cargo test --offline -p velocitydm download_publish`.
//!
//! RED expectation against the stub (no validation, no I/O, always
//! `Err(Download(Worker))`): everything compiles, earlier tests are
//! unaffected, and every `download_publish_*` test fails without hanging:
//! - end-to-end, collision and failed download: "no probe request was sent";
//! - invalid names: expected `Err(InvalidFilename(InvalidInput))`, got
//!   `Err(Download(Worker))`.
//!
//! Server: a minimal std `TcpListener` on `127.0.0.1:0`, following the
//! `ranged_download_tests.rs` pattern but without gates or alternate modes. It
//! serves one synthetic 4 KiB resource (below the 2 MiB split threshold, so
//! the plan is exactly one full range), answers every exact
//! `Range: bytes=a-b` with a `206`, records every request head before
//! answering, and takes the `ETag` for request *n* from a per-test script
//! (the last entry repeats). All socket I/O has finite timeouts, the accept
//! loop stops when the server is dropped or its window ends, and no server
//! thread is joined.
//!
//! Download: `download_and_publish` runs on a detached thread under
//! `tauri::async_runtime::block_on`; the test waits with a timeout.
//!
//! Fixtures: each test owns a fresh, uniquely named directory under the OS
//! temp dir holding `stage` (the staging root) and `dest` (the destination
//! root), so both are on the same volume. The outer directory also guards
//! relative-traversal names. Cleanup removes only known paths, one at a time
//! and non-recursively; anything unexpected is left in place.
//!
//! Not tested (explicit non-guarantees): durability of the published
//! directory entry across power loss, and attacker-writable roots.

use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::admission::Admission;
use super::download_publish::{download_and_publish, DownloadPublishError, PublishedDownload};
use super::ranged_download::RangedDownloadError;
use super::ranges::{plan_ranges, ByteRange};
use super::segment_transfer::{ProtocolError, SegmentError};

/// Tiny synthetic resource: one planned range.
const TOTAL: u64 = 4096;
const FULL: ByteRange = ByteRange { start: 0, end: TOTAL - 1 };
const CONNECTIONS: usize = 2;

const RESOURCE_PATH: &str = "/files/tiny.bin";
const ETAG_V1: &str = "\"v1-4kib\"";
/// Same length as `ETAG_V1`: only the version differs.
const ETAG_V2: &str = "\"v2-4kib\"";
const PAYLOAD_FILE: &str = "payload.vdmpart";
const NAME: &str = "report-2026.bin";
const MARKER: &[u8] = b"pre-existing destination file: must survive";

const SERVE_WINDOW: Duration = Duration::from_secs(30);
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(10);
const MAX_REQUEST_HEAD: usize = 16 * 1024;

type PublishResult = Result<PublishedDownload, DownloadPublishError>;

// ---------------------------------------------------------------------------
// Synthetic resource
// ---------------------------------------------------------------------------

/// Never 0, so preallocated-but-unwritten bytes are visible.
fn byte_at(offset: u64) -> u8 {
    (offset % 251) as u8 + 1
}

fn body_for(range: ByteRange) -> Vec<u8> {
    (range.start..=range.end).map(byte_at).collect()
}

fn expect_exact_resource(path: &Path, what: &str) {
    let contents = fs::read(path).unwrap_or_else(|e| panic!("{what}: read {}: {e}", path.display()));
    assert_eq!(contents.len() as u64, TOTAL, "{what}: length");
    assert!(
        contents == body_for(FULL),
        "{what}: bytes must equal the resource bytes"
    );
}

// ---------------------------------------------------------------------------
// Test-owned directories
// ---------------------------------------------------------------------------

static DIR_SEQ: AtomicU64 = AtomicU64::new(0);

struct TestDirs {
    base: PathBuf,
    stage_root: PathBuf,
    dest_root: PathBuf,
    id: &'static str,
    /// Extra files to remove (non-recursively) on drop.
    cleanup: Vec<PathBuf>,
}

impl TestDirs {
    fn new(id: &'static str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for _ in 0..16 {
            let seq = DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let base = std::env::temp_dir().join(format!(
                "vdm-dlpub-{id}-{}-{nanos}-{seq}",
                std::process::id()
            ));
            match fs::create_dir(&base) {
                Ok(()) => {
                    let (stage_root, dest_root) = (base.join("stage"), base.join("dest"));
                    fs::create_dir(&stage_root).expect("create stage root");
                    fs::create_dir(&dest_root).expect("create destination root");
                    let published = dest_root.join(NAME);
                    return TestDirs {
                        base,
                        stage_root,
                        dest_root,
                        id,
                        cleanup: vec![published],
                    };
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("create test dir {}: {e}", base.display()),
            }
        }
        panic!("could not create a unique test dir for {id}");
    }

    fn stage_name(&self) -> String {
        format!(".velocitydm-{}", self.id)
    }

    fn stage_dir(&self) -> PathBuf {
        self.stage_root.join(self.stage_name())
    }

    fn payload(&self) -> PathBuf {
        self.stage_dir().join(PAYLOAD_FILE)
    }
}

impl Drop for TestDirs {
    fn drop(&mut self) {
        for path in &self.cleanup {
            let _ = fs::remove_file(path);
        }
        let _ = fs::remove_file(self.payload());
        let _ = fs::remove_dir(self.stage_dir());
        let _ = fs::remove_dir(&self.stage_root);
        let _ = fs::remove_dir(&self.dest_root);
        let _ = fs::remove_dir(&self.base);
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
// Minimal bounded loopback server
// ---------------------------------------------------------------------------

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

struct ResourceServer {
    url: reqwest::Url,
    log: RequestLog,
    stop: Arc<AtomicBool>,
}

impl ResourceServer {
    /// `etags[n]` is sent with request n (`None`: omitted); the last repeats.
    fn start(etags: Vec<Option<&'static str>>) -> Self {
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
        let etags = Arc::new(etags);
        // Detached on purpose: bounded by SERVE_WINDOW and the stop flag.
        thread::spawn(move || accept_loop(&listener, &etags, &thread_log, &thread_stop));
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
    etags: &Arc<Vec<Option<&'static str>>>,
    log: &RequestLog,
    stop: &AtomicBool,
) {
    let deadline = Instant::now() + SERVE_WINDOW;
    while !stop.load(Ordering::Relaxed) && Instant::now() < deadline {
        match listener.accept() {
            Ok((stream, _)) => {
                let (etags, log) = (Arc::clone(etags), Arc::clone(log));
                // Detached: every read and write has a finite timeout.
                thread::spawn(move || serve_connection(stream, &etags, &log));
            }
            Err(_) => thread::sleep(POLL),
        }
    }
}

fn serve_connection(mut stream: TcpStream, etags: &[Option<&'static str>], log: &RequestLog) {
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
        let etag = etags.get(index).or(etags.last()).copied().flatten();
        let response = respond(etag, &request);
        if stream.write_all(&response).and_then(|()| stream.flush()).is_err() {
            return;
        }
    }
}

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

fn respond(etag: Option<&str>, request: &SeenRequest) -> Vec<u8> {
    let mut out = String::new();
    let etag_line = etag.map(|tag| format!("ETag: {tag}\r\n")).unwrap_or_default();
    let Some(range) = requested_range(request) else {
        out.push_str("HTTP/1.1 416 Range Not Satisfiable\r\n");
        out.push_str(&etag_line);
        out.push_str(&format!("Content-Range: bytes */{TOTAL}\r\nContent-Length: 0\r\n\r\n"));
        return out.into_bytes();
    };
    out.push_str("HTTP/1.1 206 Partial Content\r\n");
    out.push_str(&etag_line);
    out.push_str(&format!(
        "Content-Range: bytes {}-{}/{TOTAL}\r\nContent-Length: {}\r\n\r\n",
        range.start,
        range.end,
        range.end - range.start + 1
    ));
    let mut response = out.into_bytes();
    response.extend_from_slice(&body_for(range));
    response
}

// ---------------------------------------------------------------------------
// Driver and assertions
// ---------------------------------------------------------------------------

fn new_admission() -> Arc<Admission> {
    Arc::new(Admission::new(1, TOTAL, TOTAL).expect("fixture: Admission::new(1, TOTAL, TOTAL)"))
}

/// The single slot and every byte are free again.
fn expect_released(admission: &Admission, case: &str) {
    if let Err(e) = admission.try_acquire(TOTAL).map(drop) {
        panic!("{case}: admission still held after the call returned: {e:?}");
    }
}

fn run(admission: &Arc<Admission>, url: reqwest::Url, dirs: &TestDirs, name: &str) -> PublishResult {
    let (tx, rx) = mpsc::channel();
    let admission = Arc::clone(admission);
    let (stage_root, dest_root) = (dirs.stage_root.clone(), dirs.dest_root.clone());
    let (id, name) = (dirs.id.to_owned(), name.to_owned());
    thread::spawn(move || {
        let result = tauri::async_runtime::block_on(download_and_publish(
            &admission,
            url,
            stage_root,
            id,
            CONNECTIONS,
            dest_root,
            name,
        ));
        let _ = tx.send(result);
    });
    rx.recv_timeout(DOWNLOAD_TIMEOUT)
        .expect("download_and_publish did not return within its bounded window")
}

/// Exactly one unconditional probe followed by one conditional GET of the
/// full range carrying the probed ETag; no retry.
fn expect_probe_and_one_segment(server: &ResourceServer, case: &str) {
    let requests = server.requests();
    assert!(
        !requests.is_empty(),
        "{case}: download_and_publish never contacted the loopback server: no probe request was sent"
    );
    assert_eq!(requests.len(), 2, "{case}: one probe and one segment request: {requests:#?}");
    for request in &requests {
        assert_eq!(
            request.request_line,
            format!("GET {RESOURCE_PATH} HTTP/1.1"),
            "{case}: request line"
        );
    }
    assert_eq!(requests[0].values("range"), ["bytes=0-0"], "{case}: probe Range");
    assert!(requests[0].values("if-match").is_empty(), "{case}: probe must be unconditional");
    assert_eq!(
        requests[1].values("range"),
        [format!("bytes=0-{}", TOTAL - 1).as_str()],
        "{case}: segment Range"
    );
    assert_eq!(requests[1].values("if-match"), [ETAG_V1], "{case}: segment If-Match");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn download_publish_end_to_end_publishes_exact_bytes_and_retains_stage() {
    assert_eq!(
        plan_ranges(TOTAL, CONNECTIONS, true),
        [FULL],
        "fixture: the tiny resource must plan exactly one full range"
    );
    let case = "end to end";
    let admission = new_admission();
    let dirs = TestDirs::new("pub-e2e");
    let server = ResourceServer::start(vec![Some(ETAG_V1)]);
    let result = run(&admission, server.url.clone(), &dirs, NAME);

    expect_probe_and_one_segment(&server, case);
    let published =
        result.unwrap_or_else(|err| panic!("{case}: expected Ok(PublishedDownload), got Err({err:?})"));
    assert_eq!(published.path, dirs.dest_root.join(NAME), "{case}: published path");
    assert_eq!(published.stage, dirs.payload(), "{case}: retained stage path");
    expect_exact_resource(&published.path, &format!("{case}: published file"));
    assert_eq!(entries(&dirs.dest_root), [NAME], "{case}: destination entries");
    // No cleanup: the synced stage stays in place.
    expect_exact_resource(&dirs.payload(), &format!("{case}: retained stage"));
    assert_eq!(entries(&dirs.stage_root), [dirs.stage_name()], "{case}: stage root entries");
    expect_released(&admission, case);
}

#[test]
fn download_publish_collision_never_overwrites_existing_destination() {
    let case = "collision";
    let admission = new_admission();
    let dirs = TestDirs::new("pub-collide");
    let existing = dirs.dest_root.join(NAME);
    fs::write(&existing, MARKER).expect("fixture: pre-existing destination file");
    let server = ResourceServer::start(vec![Some(ETAG_V1)]);
    let result = run(&admission, server.url.clone(), &dirs, NAME);

    // No existence pre-check: the download runs, then publication is refused.
    expect_probe_and_one_segment(&server, case);
    match &result {
        Err(DownloadPublishError::Publish { stage, source })
            if source.kind() == ErrorKind::AlreadyExists =>
        {
            assert_eq!(*stage, dirs.payload(), "{case}: error must carry the retained stage");
        }
        other => panic!("{case}: expected Err(Publish {{ AlreadyExists }}), got {other:?}"),
    }
    assert_eq!(
        fs::read(&existing).expect("read pre-existing destination file"),
        MARKER,
        "{case}: the existing destination file must be left untouched"
    );
    assert_eq!(entries(&dirs.dest_root), [NAME], "{case}: destination entries");
    expect_exact_resource(&dirs.payload(), &format!("{case}: retained stage"));
    expect_released(&admission, case);
}

#[test]
fn download_publish_failed_download_publishes_nothing() {
    let case = "failed download";
    let admission = new_admission();
    let dirs = TestDirs::new("pub-fail");
    // The probe sees v1; the segment response carries a same-length v2.
    let server = ResourceServer::start(vec![Some(ETAG_V1), Some(ETAG_V2)]);
    let result = run(&admission, server.url.clone(), &dirs, NAME);

    expect_probe_and_one_segment(&server, case);
    match &result {
        Err(DownloadPublishError::Download(RangedDownloadError::Segment {
            range,
            source: SegmentError::Protocol(ProtocolError::EtagMismatch),
        })) => assert_eq!(*range, FULL, "{case}: failed range"),
        other => panic!("{case}: expected Err(Download(Segment {{ EtagMismatch }})), got {other:?}"),
    }
    assert!(
        entries(&dirs.dest_root).is_empty(),
        "{case}: no file may become visible in the destination after a failed download"
    );
    // The incomplete stage is retained, not cleaned up.
    assert_eq!(entries(&dirs.stage_root), [dirs.stage_name()], "{case}: stage root entries");
    expect_released(&admission, case);
}

#[test]
fn download_publish_invalid_name_sends_no_request_and_creates_nothing() {
    let admission = new_admission();
    let mut dirs = TestDirs::new("pub-invalid");
    // A wrong implementation could only land a traversal inside the guard dir.
    dirs.cleanup.push(dirs.base.join("escape.bin"));
    let server = ResourceServer::start(vec![Some(ETAG_V1)]);

    for name in ["", "../escape.bin", "sub/inner.bin", "CON.bin", "bad name.bin", "trailing."] {
        let case = format!("invalid name {name:?}");
        let result = run(&admission, server.url.clone(), &dirs, name);
        match &result {
            Err(DownloadPublishError::InvalidFilename(err))
                if err.kind() == ErrorKind::InvalidInput => {}
            other => panic!("{case}: expected Err(InvalidFilename(InvalidInput)), got {other:?}"),
        }
        let requests = server.requests();
        assert!(
            requests.is_empty(),
            "{case}: no HTTP request may be sent for an invalid name: {requests:#?}"
        );
        assert!(entries(&dirs.stage_root).is_empty(), "{case}: no staging may be created");
        assert!(entries(&dirs.dest_root).is_empty(), "{case}: nothing may be published");
        assert_eq!(entries(&dirs.base), ["dest", "stage"], "{case}: guard dir entries");
        expect_released(&admission, &case);
    }
}
