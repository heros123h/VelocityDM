use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    App, Builder, WebviewWindow, WebviewWindowBuilder,
};

use super::probe_adapter::{ProbeAdapter, ProbeError, ProbeLimiter, SaveDirSource};

// `probe_url` is no longer a stub (CORE-09); its expectations live in the
// `probe_ipc_*` tests below. Milestone A wired `pause_download`,
// `resume_download`, `delete_download` and `set_global_speed_limit` (plus the
// additive `list_downloads` / `set_download_speed_limit`) to the download
// manager: without a managed engine they answer `EngineUnavailable`, pinned by
// `milestone_a_commands_without_engine_are_engine_unavailable` below.
// `create_download` without an engine still reaches the reviewed fixture
// harness in test builds (`Unimplemented` without fixture authority).
// Milestone B wired `get_media_tools_status` and `update_ytdlp_verified` to the
// managed media service: without one they answer `MediaToolsUnavailable`,
// pinned by `milestone_b_media_tool_commands_without_service_are_media_tools_unavailable`
// below. Every other §4.2 command is still asserted to be an `Unimplemented`
// stub.
#[test]
fn every_section_4_2_command_except_probe_url_rejects_valid_invocations_as_unimplemented() {
    let app = super::with_commands(mock_builder())
        .build(mock_context(noop_assets()))
        .unwrap();
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let input = json!({
        "url": "https://example.invalid/file.zip",
        "fileName": "file.zip",
        "saveDir": ".",
        "category": "compressed",
        "engineKind": "multipart",
        "startImmediately": false
    });

    let cases = [
        ("create_download", json!({ "input": input })),
        ("create_batch_downloads", json!({ "inputs": [input] })),
        (
            "refresh_download_url",
            json!({
                "id": "test", "newUrl": "https://example.invalid/new.zip"
            }),
        ),
        (
            "control_queue",
            json!({ "queueId": "main", "action": "stop" }),
        ),
        ("update_queue_config", json!({ "config": {} })),
        (
            "open_completed_file",
            json!({ "id": "test", "revealInExplorer": true }),
        ),
        ("get_app_settings", json!({})),
        ("save_app_settings", json!({})),
        ("save_app_settings", json!({ "settings": {} })),
    ];

    for (command, arguments) in cases {
        let result = get_ipc_response(
            &webview,
            InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: if cfg!(windows) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .unwrap(),
                body: InvokeBody::Json(arguments),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        );
        assert_eq!(
            result.err(),
            Some(Value::String("Unimplemented".into())),
            "{command}"
        );
    }
}

#[test]
fn milestone_a_commands_without_engine_are_engine_unavailable() {
    let harness = Harness::new(super::with_commands(mock_builder()));
    let cases = [
        ("pause_download", json!({ "id": "test" })),
        ("resume_download", json!({ "id": "test" })),
        ("delete_download", json!({ "id": "test", "deleteFileOnDisk": true })),
        ("set_global_speed_limit", json!({ "bytesPerSec": 0 })),
        ("list_downloads", json!({})),
        ("set_download_speed_limit", json!({ "id": "test", "bytesPerSec": 0 })),
    ];
    for (command, arguments) in cases {
        let result = harness.invoke(command, arguments);
        expect_error(&result, "EngineUnavailable", command);
    }
}

#[test]
fn milestone_b_media_tool_commands_without_service_are_media_tools_unavailable() {
    // Production registration without the `MediaService` that the app setup
    // hook manages: the typed media code, never `Unimplemented`, never a
    // fabricated status, and `update_ytdlp_verified` never reaches the
    // updater (it returns before an HTTPS client is built).
    let harness = Harness::new(super::with_commands(mock_builder()));
    for command in ["get_media_tools_status", "update_ytdlp_verified"] {
        let result = harness.invoke(command, json!({}));
        expect_error(&result, "MediaToolsUnavailable", command);
    }
}

// ===========================================================================
// CORE-09 Wave 1 — `probe_url` direct HTTP(S) metadata probe (TDD RED).
//
// Gate: `cargo test --offline -p velocitydm probe_ipc`.
//
// Every probe goes through the real command path: a mock Tauri app built with
// the production command registration, `get_ipc_response`, the managed
// `ProbeAdapter`, and the engine probe transport. All network activity is
// loopback-only (`127.0.0.1`), against one-shot std `TcpListener` servers
// whose every step is time-bounded; server threads are never joined.
// Rejections that must happen "before network" are checked against a bound
// listener that must have no pending connection after the command returns.
// No file or directory is created; explicit save directories point at a
// unique, non-existent temp path that must still not exist afterwards.
// ===========================================================================

/// How long a server waits for the probe to connect.
const ACCEPT_TIMEOUT: Duration = Duration::from_secs(3);
/// Per-operation server socket read/write timeout.
const IO_TIMEOUT: Duration = Duration::from_secs(2);
/// Upper bound for holding a connection open while the test finishes.
const HOLD_MAX: Duration = Duration::from_secs(5);
/// Upper bound on waiting for a server report.
const REPORT_TIMEOUT: Duration = Duration::from_secs(15);
const POLL: Duration = Duration::from_millis(20);
const MAX_REQUEST_HEAD: usize = 16 * 1024;

/// Test adapter client timeouts (short, loopback only).
const TEST_CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const TEST_READ_TIMEOUT: Duration = Duration::from_secs(5);
const TEST_TOTAL_TIMEOUT: Duration = Duration::from_secs(5);

const PROBE_PATH: &str = "/media/sample.bin";
const LARGE: u64 = 64 * 1024 * 1024;
const LARGE_STR: &str = "67108864";
const SECRET: &str = "s3cr3t-token";
const USER: &str = "alice";

// ---------------------------------------------------------------------------
// Command-path harness
// ---------------------------------------------------------------------------

struct Harness {
    webview: WebviewWindow<MockRuntime>,
    _app: App<MockRuntime>,
}

impl Harness {
    fn new(builder: Builder<MockRuntime>) -> Self {
        let app = builder.build(mock_context(noop_assets())).unwrap();
        let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        Self { webview, _app: app }
    }

    /// Production registration with an injected (test-configured) adapter.
    fn with_adapter(save_dir: SaveDirSource) -> Self {
        Self::new(super::with_commands_and_probe_adapter(
            mock_builder(),
            ProbeAdapter::new(
                save_dir,
                TEST_CONNECT_TIMEOUT,
                TEST_READ_TIMEOUT,
                TEST_TOTAL_TIMEOUT,
            ),
        ))
    }

    /// Production registration with a test adapter admitted by `limiter`
    /// (the caller keeps a clone to observe or hold permits).
    fn with_limiter(limiter: ProbeLimiter) -> Self {
        Self::new(super::with_commands_and_probe_adapter(
            mock_builder(),
            ProbeAdapter::new(
                SaveDirSource::Unavailable,
                TEST_CONNECT_TIMEOUT,
                TEST_READ_TIMEOUT,
                TEST_TOTAL_TIMEOUT,
            )
            .with_limiter(limiter),
        ))
    }

    fn invoke(&self, command: &str, arguments: Value) -> Result<Value, Value> {
        get_ipc_response(
            &self.webview,
            InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: if cfg!(windows) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .unwrap(),
                body: InvokeBody::Json(arguments),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|body| {
            body.deserialize::<Value>()
                .expect("probe_url response must be JSON")
        })
    }

    /// Invoke the frozen `probe_url` command with `{ req }`.
    fn probe(&self, req: Value) -> Result<Value, Value> {
        self.invoke("probe_url", json!({ "req": req }))
    }
}

fn expect_ok(result: Result<Value, Value>, case: &str) -> Value {
    match result {
        Ok(value) => value,
        Err(err) => panic!("{case}: expected Ok(ProbeResult), got error {err}"),
    }
}

fn expect_error(result: &Result<Value, Value>, code: &str, case: &str) {
    match result {
        Ok(value) => panic!("{case}: expected error {code:?}, got Ok({value})"),
        Err(err) => assert_eq!(err, &Value::String(code.into()), "{case}"),
    }
}

fn expect_no_secret(result: &Result<Value, Value>, case: &str) {
    let text = match result {
        Ok(value) | Err(value) => value.to_string(),
    };
    for secret in [SECRET, USER, "sid="] {
        assert!(
            !text.contains(secret),
            "{case}: response must not echo `{secret}`: {text}"
        );
    }
}

/// A unique absolute temp path that does not exist (and must stay that way).
fn missing_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "velocitydm-probe-ipc-{tag}-{}-{nanos}",
        std::process::id()
    ));
    assert!(dir.is_absolute(), "temp dir must be absolute");
    assert!(!dir.exists(), "fixture dir unexpectedly exists: {dir:?}");
    dir
}

fn dir_str(dir: &Path) -> &str {
    dir.to_str().expect("test temp dir must be UTF-8")
}

// ---------------------------------------------------------------------------
// Bounded one-shot loopback server
// ---------------------------------------------------------------------------

enum Serve {
    /// Read the request head, write these raw bytes, hold the connection open
    /// (any undeclared body stays pending) until the test finishes.
    Respond(Vec<u8>),
    /// Read the request head, then close without answering.
    CloseAfterRequestHead,
    /// Record the first raw bytes received (e.g. a TLS ClientHello), close.
    CloseOnFirstBytes,
}

struct Served {
    /// Request head (or first raw bytes); `None` if nobody connected.
    request: Option<Vec<u8>>,
    /// Bytes followed the request head on the same connection.
    pipelined: bool,
    /// A second connection was pending once the test finished.
    extra_connection: bool,
}

struct LoopbackServer {
    port: u16,
    done: Sender<()>,
    report: Receiver<Served>,
}

impl LoopbackServer {
    fn start(mode: Serve) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
        listener
            .set_nonblocking(true)
            .expect("set listener non-blocking");
        let port = listener.local_addr().expect("listener local addr").port();
        let (done_tx, done_rx) = mpsc::channel();
        let (report_tx, report_rx) = mpsc::channel();
        // Detached on purpose: never joined, every step is time-bounded.
        thread::spawn(move || {
            let _ = report_tx.send(serve(&listener, mode, &done_rx));
        });
        Self {
            port,
            done: done_tx,
            report: report_rx,
        }
    }

    fn url(&self, scheme: &str, path: &str) -> String {
        format!("{scheme}://127.0.0.1:{}{path}", self.port)
    }

    /// Signal that the command returned, then collect the bounded report.
    fn finish(self) -> Served {
        let _ = self.done.send(());
        self.report
            .recv_timeout(REPORT_TIMEOUT)
            .expect("loopback server did not report within its bounded window")
    }
}

fn serve(listener: &TcpListener, mode: Serve, done: &Receiver<()>) -> Served {
    let Some(mut stream) = accept_before(listener, Instant::now() + ACCEPT_TIMEOUT) else {
        return Served {
            request: None,
            pipelined: false,
            extra_connection: false,
        };
    };
    // Accepted sockets can inherit non-blocking mode (Windows).
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    let (request, pipelined, held) = match mode {
        Serve::Respond(response) => {
            let (head, pipelined) = read_request_head(&mut stream);
            let _ = stream.write_all(&response);
            let _ = stream.flush();
            (head, pipelined, Some(stream))
        }
        Serve::CloseAfterRequestHead => {
            let (head, pipelined) = read_request_head(&mut stream);
            drop(stream);
            (head, pipelined, None)
        }
        Serve::CloseOnFirstBytes => {
            let mut chunk = [0u8; 1024];
            let first = match stream.read(&mut chunk) {
                Ok(n) => chunk[..n].to_vec(),
                Err(_) => Vec::new(),
            };
            drop(stream);
            (first, false, None)
        }
    };

    // Bounded: ends when the test signals, drops the sender, or times out.
    let _ = done.recv_timeout(HOLD_MAX);
    drop(held);
    let extra_connection = listener.accept().is_ok();
    Served {
        request: Some(request),
        pipelined,
        extra_connection,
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

fn read_request_head(stream: &mut TcpStream) -> (Vec<u8>, bool) {
    let deadline = Instant::now() + IO_TIMEOUT;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4) {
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

fn response(status_line: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status_line}\r\n").into_bytes();
    for (name, value) in headers {
        out.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body);
    out
}

fn valid_206() -> Vec<u8> {
    response(
        "206 Partial Content",
        &[("Content-Range", "bytes 0-0/1000"), ("Content-Length", "1")],
        b"X",
    )
}

/// A bound loopback port that must never be contacted.
struct NoTraffic {
    listener: TcpListener,
    port: u16,
}

impl NoTraffic {
    fn bind() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
        listener
            .set_nonblocking(true)
            .expect("set listener non-blocking");
        let port = listener.local_addr().expect("listener local addr").port();
        Self { listener, port }
    }

    fn url(&self, scheme: &str, path: &str) -> String {
        format!("{scheme}://127.0.0.1:{}{path}", self.port)
    }

    /// The command has already returned, so any attempt is in the backlog.
    fn assert_untouched(&self, case: &str) {
        match self.listener.accept() {
            Err(e) if e.kind() == ErrorKind::WouldBlock => {}
            Ok(_) => panic!("{case}: a network connection was made before validation"),
            Err(e) => panic!("{case}: unexpected listener error {e:?}"),
        }
    }
}

// ---------------------------------------------------------------------------
// Request assertions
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

/// Exactly one bounded `GET` probe with `Range: bytes=0-0`, no credentials,
/// no forwarded browser context, and nothing else on the wire.
fn expect_single_probe_request(served: &Served, path: Option<&str>, case: &str) {
    let raw = served.request.as_deref().unwrap_or_else(|| {
        panic!("{case}: probe_url never connected to the loopback server")
    });
    assert!(
        raw.ends_with(b"\r\n\r\n"),
        "{case}: incomplete request head: {:?}",
        String::from_utf8_lossy(raw)
    );
    let req = SeenRequest::parse(raw);
    match path {
        Some(path) => assert_eq!(
            req.request_line,
            format!("GET {path} HTTP/1.1"),
            "{case}: request line"
        ),
        None => assert!(
            req.request_line.starts_with("GET "),
            "{case}: probe must use GET: {}",
            req.request_line
        ),
    }
    assert_eq!(req.values("range"), ["bytes=0-0"], "{case}: Range header");
    for forbidden in ["cookie", "authorization", "proxy-authorization", "referer"] {
        assert!(
            req.values(forbidden).is_empty(),
            "{case}: probe must not send `{forbidden}`"
        );
    }
    assert!(!served.pipelined, "{case}: extra bytes after the request head");
    assert!(
        !served.extra_connection,
        "{case}: more than one connection (retry, redirect or media fetch)"
    );
}

/// Run one probe against a fresh one-shot server and return the result and
/// the server report.
fn probe_against(
    harness: &Harness,
    mode: Serve,
    path: &str,
    extra: Value,
) -> (Result<Value, Value>, Served, String) {
    let server = LoopbackServer::start(mode);
    let url = server.url("http", path);
    let mut req = json!({ "url": url });
    if let (Some(req), Some(extra)) = (req.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            req.insert(key.clone(), value.clone());
        }
    }
    let result = harness.probe(req);
    let served = server.finish();
    (result, served, url)
}

// ---------------------------------------------------------------------------
// Successful direct probes (206 / 200)
// ---------------------------------------------------------------------------

#[test]
fn probe_ipc_206_reports_known_size_without_claiming_resume() {
    let dir = missing_dir("206");
    let harness = Harness::with_adapter(SaveDirSource::Explicit(dir.clone()));
    let (result, served, url) = probe_against(
        &harness,
        Serve::Respond(valid_206()),
        PROBE_PATH,
        json!({}),
    );

    let got = expect_ok(result, "valid 206");
    // Whole-object equality pins the frozen field names, the explicit
    // `resumable: false` and the absence of optional media fields.
    assert_eq!(
        got,
        json!({
            "url": url,
            "finalUrl": url,
            "engineKind": "multipart",
            "suggestedFileName": "sample.bin",
            "suggestedSaveDir": dir_str(&dir),
            "category": "general",
            "totalBytes": 1000,
            "resumable": false
        }),
        "valid 206"
    );
    expect_single_probe_request(&served, Some(PROBE_PATH), "valid 206");
    assert!(!dir.exists(), "probe_url must not create the save directory");
}

#[test]
fn probe_ipc_200_with_length_reports_single_stream_size() {
    let dir = missing_dir("200-len");
    let harness = Harness::with_adapter(SaveDirSource::Explicit(dir.clone()));
    // Declares 64 MiB, sends only a prefix and holds the connection open.
    let (result, served, url) = probe_against(
        &harness,
        Serve::Respond(response(
            "200 OK",
            &[("Content-Length", LARGE_STR)],
            &[0u8; 4096],
        )),
        PROBE_PATH,
        json!({ "suggestedFileName": "Movie.MP4" }),
    );

    let got = expect_ok(result, "200 with length");
    assert_eq!(
        got,
        json!({
            "url": url,
            "finalUrl": url,
            "engineKind": "multipart",
            "suggestedFileName": "Movie.MP4",
            "suggestedSaveDir": dir_str(&dir),
            "category": "video",
            "totalBytes": LARGE,
            "resumable": false
        }),
        "200 with length"
    );
    expect_single_probe_request(&served, Some(PROBE_PATH), "200 with length");
    assert!(!dir.exists(), "probe_url must not create the save directory");
}

#[test]
fn probe_ipc_200_without_length_reports_unknown_size_as_null() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    // Close-delimited body: a probe that read it would stall.
    let (result, served, _url) = probe_against(
        &harness,
        Serve::Respond(response("200 OK", &[], &[0u8; 4096])),
        PROBE_PATH,
        json!({}),
    );

    let got = expect_ok(result, "200 without length");
    let object = got.as_object().expect("ProbeResult is a JSON object");
    assert!(
        object.contains_key("totalBytes"),
        "totalBytes must be present as null, not omitted"
    );
    assert_eq!(got["totalBytes"], Value::Null, "unknown size is null");
    assert_eq!(got["resumable"], json!(false));
    assert_eq!(got["engineKind"], json!("multipart"));
    assert_eq!(got["suggestedSaveDir"], json!(""), "no trusted save dir");
    expect_single_probe_request(&served, Some(PROBE_PATH), "200 without length");
}

#[test]
fn probe_ipc_200_zero_length_reports_zero_bytes() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let (result, served, _url) = probe_against(
        &harness,
        Serve::Respond(response("200 OK", &[("Content-Length", "0")], b"")),
        PROBE_PATH,
        json!({}),
    );
    let got = expect_ok(result, "200 zero length");
    assert_eq!(got["totalBytes"], json!(0));
    assert_eq!(got["resumable"], json!(false));
    expect_single_probe_request(&served, Some(PROBE_PATH), "200 zero length");
}

#[test]
fn probe_ipc_forced_multipart_valid_page_url_and_empty_collections_are_accepted() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    // Port 1 is never contacted: pageUrl is validated but not fetched or sent.
    let (result, served, _url) = probe_against(
        &harness,
        Serve::Respond(valid_206()),
        PROBE_PATH,
        json!({
            "pageUrl": "http://127.0.0.1:1/releases",
            "forceEngine": "multipart",
            "headers": {},
            "cookies": []
        }),
    );
    let got = expect_ok(result, "forced multipart with empty collections");
    assert_eq!(got["engineKind"], json!("multipart"));
    assert_eq!(got["totalBytes"], json!(1000));
    assert_eq!(got["resumable"], json!(false));
    expect_single_probe_request(
        &served,
        Some(PROBE_PATH),
        "forced multipart with empty collections",
    );
}

#[test]
fn probe_ipc_default_commands_probe_loopback_with_platform_save_dir() {
    // Production registration (`with_commands`): spec timeouts and the
    // platform downloads directory, which is reported verbatim or as "".
    let harness = Harness::new(super::with_commands(mock_builder()));
    let (result, served, url) = probe_against(
        &harness,
        Serve::Respond(valid_206()),
        PROBE_PATH,
        json!({}),
    );
    let got = expect_ok(result, "default commands 206");
    assert_eq!(got["url"], json!(url));
    assert_eq!(got["finalUrl"], json!(url));
    assert_eq!(got["totalBytes"], json!(1000));
    assert_eq!(got["resumable"], json!(false));
    let save_dir = got["suggestedSaveDir"]
        .as_str()
        .expect("suggestedSaveDir is a string");
    assert!(
        save_dir.is_empty() || Path::new(save_dir).is_absolute(),
        "platform save dir must be absolute or honestly empty, got {save_dir:?}"
    );
    expect_single_probe_request(&served, Some(PROBE_PATH), "default commands 206");
}

#[test]
fn probe_ipc_https_scheme_is_accepted_and_attempts_tls_on_loopback() {
    // A plain TCP server: the client must start a TLS handshake (record type
    // 0x16), which then fails. Proves `https` passes validation and is not
    // downgraded; no certificate is involved, nothing leaves loopback.
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let server = LoopbackServer::start(Serve::CloseOnFirstBytes);
    let url = server.url("https", PROBE_PATH);
    let result = harness.probe(json!({ "url": url }));
    let served = server.finish();

    expect_error(&result, "ProbeFailed", "https against plain TCP");
    let first = served
        .request
        .as_deref()
        .expect("https probe never connected to the loopback server");
    assert_eq!(
        first.first(),
        Some(&0x16),
        "https probe must begin with a TLS handshake record"
    );
    assert!(!served.extra_connection, "no retry or fallback connection");
}

// ---------------------------------------------------------------------------
// Suggested file name, category and save dir
// ---------------------------------------------------------------------------

#[test]
fn probe_ipc_suggested_file_name_is_single_safe_component_with_fallback() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let too_long = "a".repeat(129);
    // (request suggestedFileName, URL path, expected name, expected category)
    let cases: Vec<(Option<&str>, &str, &str, &str)> = vec![
        // A valid request name wins and decides the category.
        (Some("report.pdf"), PROBE_PATH, "report.pdf", "documents"),
        (Some("archive.tar.gz"), PROBE_PATH, "archive.tar.gz", "compressed"),
        (Some("song.FLAC"), PROBE_PATH, "song.FLAC", "music"),
        (Some("setup.msi"), PROBE_PATH, "setup.msi", "programs"),
        (Some("README"), PROBE_PATH, "README", "general"),
        // Unsafe request names fall through to the URL path segment.
        (Some("../../evil.exe"), PROBE_PATH, "sample.bin", "general"),
        (Some("C:\\Windows\\evil.exe"), PROBE_PATH, "sample.bin", "general"),
        (Some("sub/evil.exe"), PROBE_PATH, "sample.bin", "general"),
        (Some("CON.zip"), PROBE_PATH, "sample.bin", "general"),
        (Some("file name.zip"), PROBE_PATH, "sample.bin", "general"),
        (Some("\u{fc}nicode.zip"), PROBE_PATH, "sample.bin", "general"),
        (Some(".hidden"), PROBE_PATH, "sample.bin", "general"),
        (Some("trailing."), PROBE_PATH, "sample.bin", "general"),
        (Some("stream.zip:ads"), PROBE_PATH, "sample.bin", "general"),
        (Some(""), PROBE_PATH, "sample.bin", "general"),
        (Some(too_long.as_str()), PROBE_PATH, "sample.bin", "general"),
        // URL path: last segment, percent-decoded, query ignored.
        (None, "/media/release%2D1.0.zip", "release-1.0.zip", "compressed"),
        (None, "/media/sample.bin?token=abc", "sample.bin", "general"),
        (None, "/dl/Clip.webm", "Clip.webm", "video"),
        // Unsafe or missing URL names fall back to download.bin.
        (None, "/media/..%2F..%2Fevil.exe", "download.bin", "general"),
        (None, "/media/..%5C..%5Cevil.exe", "download.bin", "general"),
        (None, "/media/report%20final.pdf", "download.bin", "general"),
        (None, "/media/%FF.zip", "download.bin", "general"),
        (None, "/media/nul.txt", "download.bin", "general"),
        (None, "/media/", "download.bin", "general"),
        (None, "/", "download.bin", "general"),
        (Some("bad/name.zip"), "/downloads/", "download.bin", "general"),
    ];

    for (suggested, path, expected_name, expected_category) in cases {
        let case = format!("suggested {suggested:?}, path {path:?}");
        let extra = match suggested {
            Some(name) => json!({ "suggestedFileName": name }),
            None => json!({}),
        };
        let (result, served, _url) =
            probe_against(&harness, Serve::Respond(valid_206()), path, extra);
        let got = expect_ok(result, &case);
        assert_eq!(
            got["suggestedFileName"],
            json!(expected_name),
            "{case}: suggestedFileName"
        );
        assert_eq!(got["category"], json!(expected_category), "{case}: category");
        assert_eq!(got["suggestedSaveDir"], json!(""), "{case}: save dir");
        expect_single_probe_request(&served, None, &case);
    }
}

#[test]
fn probe_ipc_save_dir_is_explicit_absolute_or_honestly_empty() {
    let missing = missing_dir("save-dir");
    assert!(
        !Path::new("relative").exists(),
        "fixture precondition: `relative` must not exist in the test cwd"
    );
    let cases: Vec<(SaveDirSource, String, &str)> = vec![
        (
            SaveDirSource::Explicit(missing.clone()),
            dir_str(&missing).to_owned(),
            "explicit absolute dir is returned verbatim",
        ),
        (
            SaveDirSource::Explicit(PathBuf::from("relative").join("downloads")),
            String::new(),
            "relative dir is not a trusted location",
        ),
        (
            SaveDirSource::Unavailable,
            String::new(),
            "no trusted source is an empty string",
        ),
    ];
    for (source, expected, case) in cases {
        let harness = Harness::with_adapter(source);
        let (result, served, _url) = probe_against(
            &harness,
            Serve::Respond(valid_206()),
            PROBE_PATH,
            json!({}),
        );
        let got = expect_ok(result, case);
        assert_eq!(got["suggestedSaveDir"], json!(expected), "{case}");
        expect_single_probe_request(&served, Some(PROBE_PATH), case);
    }
    assert!(!missing.exists(), "probe_url must not create the save directory");
    assert!(
        !Path::new("relative").exists(),
        "probe_url must not create a relative save directory"
    );
}

// ---------------------------------------------------------------------------
// Validation before network
// ---------------------------------------------------------------------------

#[test]
fn probe_ipc_rejects_malformed_and_non_http_urls_before_network() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let guard = NoTraffic::bind();
    let port = guard.port;
    let cases = [
        String::new(),
        "   ".to_owned(),
        "not a url".to_owned(),
        format!("127.0.0.1:{port}/media/sample.bin"),
        format!("//127.0.0.1:{port}/media/sample.bin"),
        format!("ftp://127.0.0.1:{port}/media/sample.bin"),
        format!("ws://127.0.0.1:{port}/media/sample.bin"),
        "file:///C:/Windows/win.ini".to_owned(),
        "javascript:alert(1)".to_owned(),
        "data:text/plain,hello".to_owned(),
        format!("mailto:{USER}@127.0.0.1"),
        "http://".to_owned(),
        "https://".to_owned(),
    ];
    for url in cases {
        let case = format!("url {url:?}");
        let result = harness.probe(json!({ "url": url }));
        expect_error(&result, "InvalidUrl", &case);
        guard.assert_untouched(&case);
    }
}

#[test]
fn probe_ipc_rejects_url_userinfo_before_network_without_echoing_it() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let guard = NoTraffic::bind();
    let port = guard.port;
    let cases = [
        format!("http://{USER}:{SECRET}@127.0.0.1:{port}{PROBE_PATH}"),
        format!("https://{USER}:{SECRET}@127.0.0.1:{port}{PROBE_PATH}"),
        format!("http://{USER}@127.0.0.1:{port}{PROBE_PATH}"),
        format!("http://{USER}:@127.0.0.1:{port}{PROBE_PATH}"),
        format!("http://:{SECRET}@127.0.0.1:{port}{PROBE_PATH}"),
    ];
    for url in cases {
        let case = "credential-bearing url";
        let result = harness.probe(json!({ "url": url }));
        expect_error(&result, "CredentialsNotSupported", case);
        expect_no_secret(&result, case);
        guard.assert_untouched(case);
    }
}

#[test]
fn probe_ipc_rejects_supplied_headers_before_network() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let guard = NoTraffic::bind();
    let url = guard.url("http", PROBE_PATH);
    let cases = [
        json!({ "Cookie": format!("sid={SECRET}") }),
        json!({ "Authorization": format!("Bearer {SECRET}") }),
        json!({ "User-Agent": "Mozilla/5.0" }),
        json!({ "Referer": "http://127.0.0.1/releases" }),
    ];
    for headers in cases {
        let case = "supplied headers";
        let result = harness.probe(json!({ "url": url, "headers": headers }));
        expect_error(&result, "RequestHeadersNotSupported", case);
        expect_no_secret(&result, case);
        guard.assert_untouched(case);
    }
}

#[test]
fn probe_ipc_rejects_supplied_cookies_before_network() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let guard = NoTraffic::bind();
    let url = guard.url("http", PROBE_PATH);
    let result = harness.probe(json!({
        "url": url,
        "cookies": [
            { "name": "sid", "value": SECRET, "domain": "127.0.0.1", "path": "/" }
        ]
    }));
    expect_error(&result, "CookiesNotSupported", "supplied cookies");
    expect_no_secret(&result, "supplied cookies");
    guard.assert_untouched("supplied cookies");
}

#[test]
fn probe_ipc_validates_page_url_before_network() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let guard = NoTraffic::bind();
    let url = guard.url("http", PROBE_PATH);
    let cases = [
        ("not a url".to_owned(), "InvalidPageUrl"),
        ("file:///C:/Users/page.html".to_owned(), "InvalidPageUrl"),
        ("javascript:void(0)".to_owned(), "InvalidPageUrl"),
        (
            format!("http://{USER}:{SECRET}@127.0.0.1/releases"),
            "CredentialsNotSupported",
        ),
    ];
    for (page_url, code) in cases {
        let case = format!("pageUrl expecting {code}");
        let result = harness.probe(json!({ "url": url, "pageUrl": page_url }));
        expect_error(&result, code, &case);
        expect_no_secret(&result, &case);
        guard.assert_untouched(&case);
    }
}

#[test]
fn probe_ipc_forced_media_engines_without_media_service_are_explicit_before_network() {
    // Replaces the Wave 0 `probe_url` stub case (`forceEngine: hls_dash`) and
    // the Milestone A `UnsupportedEngine` answer: since Milestone B (SPEC
    // §3.4) a forced media engine routes to the media service
    // (`media_probe.rs` step 4). Through the production registration with no
    // managed `MediaService` it is the typed `MediaToolsUnavailable`, never
    // `Unimplemented` and never a silent multipart probe.
    let harness = Harness::new(super::with_commands(mock_builder()));
    let guard = NoTraffic::bind();
    let url = guard.url("http", PROBE_PATH);
    for engine in ["hls_dash", "ytdlp"] {
        let case = format!("forceEngine {engine}");
        let result = harness.probe(json!({
            "url": url,
            "suggestedFileName": "file.zip",
            "forceEngine": engine
        }));
        expect_error(&result, "MediaToolsUnavailable", &case);
        guard.assert_untouched(&case);
    }
}

#[test]
fn probe_ipc_forced_media_engines_still_validate_request_before_routing() {
    // Validation (media_probe.rs step 1) precedes routing: a forced media
    // engine never turns an invalid or credential-bearing request into a
    // media-service answer.
    let harness = Harness::new(super::with_commands(mock_builder()));
    let guard = NoTraffic::bind();
    let port = guard.port;
    let url = guard.url("http", PROBE_PATH);
    for engine in ["hls_dash", "ytdlp"] {
        let cases = [
            (json!({ "url": format!("ftp://127.0.0.1:{port}{PROBE_PATH}") }), "InvalidUrl"),
            (
                json!({ "url": format!("http://{USER}:{SECRET}@127.0.0.1:{port}{PROBE_PATH}") }),
                "CredentialsNotSupported",
            ),
            (json!({ "url": url, "pageUrl": "javascript:void(0)" }), "InvalidPageUrl"),
            (
                json!({ "url": url, "headers": { "Cookie": format!("sid={SECRET}") } }),
                "RequestHeadersNotSupported",
            ),
            (
                json!({
                    "url": url,
                    "cookies": [
                        { "name": "sid", "value": SECRET, "domain": "127.0.0.1", "path": "/" }
                    ]
                }),
                "CookiesNotSupported",
            ),
        ];
        for (mut req, code) in cases {
            let case = format!("forceEngine {engine}, expecting {code}");
            req["forceEngine"] = json!(engine);
            let result = harness.probe(req);
            expect_error(&result, code, &case);
            expect_no_secret(&result, &case);
            guard.assert_untouched(&case);
        }
    }
}

#[test]
fn probe_ipc_unknown_forced_engines_are_rejected_before_handler_and_network() {
    // `forceEngine` is the frozen `EngineKind` union; any other value fails
    // argument deserialization before the handler runs: no typed handler
    // code, no `Unimplemented`, no silent multipart fallback, no network.
    let harness = Harness::new(super::with_commands(mock_builder()));
    let guard = NoTraffic::bind();
    let url = guard.url("http", PROBE_PATH);
    for engine in ["ffmpeg", "HLS_DASH", "hls-dash", "yt-dlp", "auto", ""] {
        let case = format!("forceEngine {engine:?}");
        let result = harness.probe(json!({ "url": url, "forceEngine": engine }));
        let message = match &result {
            Ok(value) => panic!("{case}: expected a rejection, got Ok({value})"),
            Err(Value::String(message)) => message.clone(),
            Err(other) => panic!("{case}: rejection must be a string, got {other}"),
        };
        assert!(
            message.contains("unknown variant"),
            "{case}: expected an argument deserialization rejection, got {message:?}"
        );
        guard.assert_untouched(&case);
    }
}

// ---------------------------------------------------------------------------
// Unusable responses and transport failures
// ---------------------------------------------------------------------------

#[test]
fn probe_ipc_rejected_responses_and_redirects_are_errors_after_one_request() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let redirect_target = NoTraffic::bind();
    let location = redirect_target.url("http", "/elsewhere.bin");
    let cases: Vec<(&str, Vec<u8>)> = vec![
        (
            "404",
            response("404 Not Found", &[("Content-Length", "0")], b""),
        ),
        (
            "500",
            response("500 Internal Server Error", &[("Content-Length", "0")], b""),
        ),
        (
            "302 is not followed",
            response(
                "302 Found",
                &[("Location", location.as_str()), ("Content-Length", "0")],
                b"",
            ),
        ),
        (
            "206 malformed Content-Range",
            response(
                "206 Partial Content",
                &[("Content-Range", "bytes 0-0/*"), ("Content-Length", "1")],
                b"X",
            ),
        ),
        (
            "206 full body",
            response(
                "206 Partial Content",
                &[
                    ("Content-Range", "bytes 0-999/1000"),
                    ("Content-Length", "1000"),
                ],
                b"",
            ),
        ),
    ];
    for (case, raw) in cases {
        let (result, served, _url) =
            probe_against(&harness, Serve::Respond(raw), PROBE_PATH, json!({}));
        expect_error(&result, "ProbeRejected", case);
        expect_single_probe_request(&served, Some(PROBE_PATH), case);
        redirect_target.assert_untouched(case);
    }
}

#[test]
fn probe_ipc_connection_closed_before_response_is_probe_failed() {
    let harness = Harness::with_adapter(SaveDirSource::Unavailable);
    let (result, served, _url) = probe_against(
        &harness,
        Serve::CloseAfterRequestHead,
        PROBE_PATH,
        json!({}),
    );
    expect_error(&result, "ProbeFailed", "closed before response");
    expect_single_probe_request(&served, Some(PROBE_PATH), "closed before response");
}

// ===========================================================================
// CORE-09H — `probe_url` admission limit (TDD RED).
//
// Gate: `cargo test --offline -p velocitydm probe_harden`.
//
// One app-wide `ProbeLimiter` (clones share the count), nonblocking, default
// max four, max one here. A counted permit is taken after validation and
// before the client is built; it is released by RAII after success and after
// every error. Exhaustion is the fixed `ProbeBusy` code, without request data
// and without network activity. Loopback only, reusing the `probe_ipc_*`
// fixtures; every server step is time-bounded and never joined.
// ===========================================================================

fn expect_limiter_busy(limiter: &ProbeLimiter, case: &str) {
    match limiter.try_acquire() {
        Err(ProbeError::ProbeBusy) => {}
        Err(other) => panic!("{case}: expected ProbeBusy, got {other:?}"),
        Ok(_permit) => panic!("{case}: expected ProbeBusy, got a permit"),
    }
}

/// With every permit held elsewhere, `probe_url` fails at once with the
/// fixed code, echoes nothing and never touches the network.
fn expect_busy_command(harness: &Harness, case: &str) {
    let guard = NoTraffic::bind();
    let url = guard.url("http", &format!("{PROBE_PATH}?sid={SECRET}"));
    let result = harness.probe(json!({ "url": url }));
    expect_error(&result, "ProbeBusy", case);
    expect_no_secret(&result, case);
    guard.assert_untouched(case);
}

#[test]
fn probe_harden_limiter_max_one_exhausts_and_reuses_released_permit() {
    let limiter = ProbeLimiter::new(1);
    let shared = limiter.clone();

    let first = limiter.try_acquire().expect("first permit is free");
    expect_limiter_busy(&limiter, "second permit while the first is held");
    expect_limiter_busy(&shared, "a clone shares the same count");

    drop(first);
    let reused = shared
        .try_acquire()
        .expect("a released permit is reusable, also through a clone");
    expect_limiter_busy(&limiter, "the reused permit is counted again");
    drop(reused);

    for round in 0..8 {
        let permit = limiter
            .try_acquire()
            .unwrap_or_else(|err| panic!("round {round}: permit leaked: {err:?}"));
        drop(permit);
    }
    drop(limiter.try_acquire().expect("no permit leaked after reuse"));
}

#[test]
fn probe_harden_default_limiter_admits_four_concurrent_permits() {
    let limiter = ProbeLimiter::default();
    let mut held: Vec<_> = (0..4)
        .map(|i| {
            limiter
                .try_acquire()
                .unwrap_or_else(|err| panic!("default permit {i}: {err:?}"))
        })
        .collect();
    expect_limiter_busy(&limiter, "fifth default permit");

    drop(held.pop());
    held.push(limiter.try_acquire().expect("a released default permit is reusable"));
    expect_limiter_busy(&limiter, "fifth default permit after reuse");

    drop(held);
    drop(limiter.try_acquire().expect("all default permits released"));
}

#[test]
fn probe_harden_busy_command_is_fixed_error_before_network() {
    let limiter = ProbeLimiter::new(1);
    let harness = Harness::with_limiter(limiter.clone());

    let held = limiter.try_acquire().expect("test holds the only permit");
    expect_busy_command(&harness, "only permit held elsewhere");
    drop(held);

    let case = "after the held permit is released";
    let (result, served, _url) = probe_against(
        &harness,
        Serve::Respond(valid_206()),
        PROBE_PATH,
        json!({}),
    );
    let got = expect_ok(result, case);
    assert_eq!(got["totalBytes"], json!(1000), "{case}");
    expect_single_probe_request(&served, Some(PROBE_PATH), case);
    drop(
        limiter
            .try_acquire()
            .expect("the command released its permit after success"),
    );
}

#[test]
fn probe_harden_permit_is_held_during_request_and_released_after() {
    let limiter = ProbeLimiter::new(1);
    let harness = Harness::with_limiter(limiter.clone());

    // One-shot loopback server built from the shared fixture helpers: once
    // the request head arrives (the command is mid-request), it tries the
    // shared limiter, then answers a valid 206.
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
    listener
        .set_nonblocking(true)
        .expect("set listener non-blocking");
    let port = listener.local_addr().expect("listener local addr").port();
    let observer = limiter.clone();
    let (report_tx, report_rx) = mpsc::channel();
    // Detached on purpose: never joined, every step is time-bounded.
    thread::spawn(move || {
        let accepted = accept_before(&listener, Instant::now() + ACCEPT_TIMEOUT);
        let observed = accepted.map(|mut stream| {
            let _ = stream.set_nonblocking(false);
            let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
            let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
            let _ = read_request_head(&mut stream);
            // An acquired permit is dropped at once: the probe stays unblocked.
            let in_flight = observer.try_acquire().err();
            let _ = stream.write_all(&valid_206());
            let _ = stream.flush();
            in_flight
        });
        let _ = report_tx.send(observed);
    });

    let case = "permit held while the request is in flight";
    let url = format!("http://127.0.0.1:{port}{PROBE_PATH}");
    let result = harness.probe(json!({ "url": url }));
    let observed = report_rx
        .recv_timeout(REPORT_TIMEOUT)
        .expect("loopback server did not report within its bounded window");

    let got = expect_ok(result, case);
    assert_eq!(got["totalBytes"], json!(1000), "{case}");
    assert_eq!(
        observed,
        Some(Some(ProbeError::ProbeBusy)),
        "{case}: the in-flight probe must hold the only permit"
    );
    drop(
        limiter
            .try_acquire()
            .expect("the command released its permit after the request"),
    );
}

#[test]
fn probe_harden_permit_is_released_after_every_error() {
    let limiter = ProbeLimiter::new(1);

    // Client construction failure (zero connect timeout): no network, and the
    // permit is taken before the client is built, so busy wins over it.
    let unbuildable = Harness::new(super::with_commands_and_probe_adapter(
        mock_builder(),
        ProbeAdapter::new(
            SaveDirSource::Unavailable,
            Duration::ZERO,
            TEST_READ_TIMEOUT,
            TEST_TOTAL_TIMEOUT,
        )
        .with_limiter(limiter.clone()),
    ));
    let case = "client construction failure";
    let guard = NoTraffic::bind();
    let result = unbuildable.probe(json!({ "url": guard.url("http", PROBE_PATH) }));
    expect_error(&result, "ProbeFailed", case);
    guard.assert_untouched(case);
    let held = limiter
        .try_acquire()
        .unwrap_or_else(|err| panic!("{case}: permit not released: {err:?}"));
    expect_busy_command(&unbuildable, "busy before client construction");
    drop(held);

    // Transport failure and rejected response, through the shared limiter.
    let harness = Harness::with_limiter(limiter.clone());
    let failing: Vec<(&str, Serve, &str)> = vec![
        (
            "transport failure",
            Serve::CloseAfterRequestHead,
            "ProbeFailed",
        ),
        (
            "rejected 404",
            Serve::Respond(response("404 Not Found", &[("Content-Length", "0")], b"")),
            "ProbeRejected",
        ),
    ];
    for (case, mode, code) in failing {
        let (result, served, _url) = probe_against(&harness, mode, PROBE_PATH, json!({}));
        expect_error(&result, code, case);
        expect_single_probe_request(&served, Some(PROBE_PATH), case);
        let held = limiter
            .try_acquire()
            .unwrap_or_else(|err| panic!("{case}: permit not released: {err:?}"));
        expect_busy_command(&harness, case);
        drop(held);
    }

    let case = "success after errors";
    let (result, served, _url) = probe_against(
        &harness,
        Serve::Respond(valid_206()),
        PROBE_PATH,
        json!({}),
    );
    expect_ok(result, case);
    expect_single_probe_request(&served, Some(PROBE_PATH), case);
}

// ===========================================================================
// CORE-09ACLR — generated capability resolution in `MockRuntime` (test-only).
//
// Gate: `cargo test --offline -p velocitydm probe_acl_runtime`.
//
// Unlike every test above (plain `mock_context`, whose default `Resolved` has
// no app ACL manifest, so local app commands are never ACL-checked), these
// apps are built from the real `tauri::generate_context!()` output: the
// `tauri-build` app manifest (`AppManifest::commands`) and the unmodified
// `capabilities/probe-main.json` / `capabilities/app-main-compat.json`,
// resolved into the context's `RuntimeAuthority`. Only the assets are
// swapped for `noop_assets()`; the builder is the production registration
// (`with_commands`) on `mock_builder()`. This is Tauri 2.13.1's
// `Webview::on_message` path in `MockRuntime`, not a live WebView2.
//
// Origin fixture: `on_message` classifies `InvokeRequest::url`. The local
// native origin is the `tauri` protocol URL Tauri serves the app from
// (`http://tauri.localhost` on Windows without `use_https_scheme`,
// `tauri://localhost` elsewhere). The non-local origin is a reserved
// `.invalid` URL that is only parsed for ACL classification, never fetched.
// The probe input is syntactically invalid, so a request that reaches the
// handler returns the fixed `InvalidUrl` code before any HTTP client or
// request; a bound loopback listener must stay untouched in every case.
// ===========================================================================

/// The local origin Tauri serves the app from (see `is_local_url`).
fn acl_local_origin() -> &'static str {
    if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    }
}

/// A non-local origin; parsed for ACL classification only, never contacted.
const ACL_REMOTE_ORIGIN: &str = "https://example.invalid/acl-fixture";

/// Production registration built with the generated context (real ACL).
fn generated_acl_app() -> App<MockRuntime> {
    super::with_commands(mock_builder())
        .build(tauri::generate_context!(
            test = true,
            assets = tauri::test::noop_assets()
        ))
        .expect("mock app with the generated context must build")
}

fn acl_webview(app: &App<MockRuntime>, label: &str) -> WebviewWindow<MockRuntime> {
    WebviewWindowBuilder::new(app, label, Default::default())
        .build()
        .unwrap_or_else(|err| panic!("mock webview {label:?} must build: {err}"))
}

fn acl_invoke(
    webview: &WebviewWindow<MockRuntime>,
    origin: &str,
    command: &str,
    arguments: Value,
) -> Result<Value, Value> {
    get_ipc_response(
        webview,
        InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: origin.parse().expect("fixture origin must parse"),
            body: InvokeBody::Json(arguments),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.into(),
        },
    )
    .map(|body| {
        body.deserialize::<Value>()
            .expect("command response must be JSON")
    })
}

/// `probe_url` arguments with a scheme-less (syntactically invalid) URL that
/// names the guard's port, so any connection attempt would be observed.
fn acl_invalid_probe_args(guard: &NoTraffic) -> Value {
    json!({ "req": { "url": format!("127.0.0.1:{}{PROBE_PATH}", guard.port) } })
}

/// Rejected by the ACL check in `on_message`, which returns before
/// `run_invoke_handler`: never a handler code such as `InvalidUrl`.
fn expect_acl_denied(result: &Result<Value, Value>, command: &str, case: &str) {
    // The only capability granting `probe_url` is the generated `probe-main`.
    expect_acl_denied_by(result, command, "probe-main", case);
}

/// As [`expect_acl_denied`], for a command granted only by `capability`.
fn expect_acl_denied_by(
    result: &Result<Value, Value>,
    command: &str,
    capability: &str,
    case: &str,
) {
    let err = match result {
        Ok(value) => panic!("{case}: expected an ACL rejection, got Ok({value})"),
        Err(err) => err,
    };
    let message = err
        .as_str()
        .unwrap_or_else(|| panic!("{case}: ACL rejection must be a string, got {err}"));
    assert!(
        message.contains(command) && message.contains("not allowed"),
        "{case}: expected the ACL rejection for `{command}`, got {message:?}"
    );
    if cfg!(debug_assertions) {
        // Debug builds explain the denial from the resolved ACL, naming the
        // generated capability that would have granted the command.
        assert!(
            message.contains(capability),
            "{case}: rejection must come from the generated `{capability}` capability: {message:?}"
        );
    }
}

#[test]
fn probe_acl_runtime_local_main_reaches_handler_validation_without_network() {
    let app = generated_acl_app();
    let main = acl_webview(&app, "main");
    let guard = NoTraffic::bind();
    let case = "local main, invalid ProbeRequest";

    let result = acl_invoke(
        &main,
        acl_local_origin(),
        "probe_url",
        acl_invalid_probe_args(&guard),
    );

    expect_error(&result, "InvalidUrl", case);
    guard.assert_untouched(case);
}

#[test]
fn probe_acl_runtime_local_secondary_webview_is_denied_before_handler() {
    // Without the generated app ACL, a local request from any webview would
    // reach the handler and return `InvalidUrl`.
    let app = generated_acl_app();
    let _main = acl_webview(&app, "main");
    let secondary = acl_webview(&app, "secondary");
    let guard = NoTraffic::bind();
    let case = "local secondary webview";

    let result = acl_invoke(
        &secondary,
        acl_local_origin(),
        "probe_url",
        acl_invalid_probe_args(&guard),
    );

    expect_acl_denied(&result, "probe_url", case);
    guard.assert_untouched(case);
}

#[test]
fn probe_acl_runtime_non_local_main_is_denied_before_handler() {
    let app = generated_acl_app();
    let main = acl_webview(&app, "main");
    let guard = NoTraffic::bind();
    let case = "synthetic non-local origin on main";

    let result = acl_invoke(
        &main,
        ACL_REMOTE_ORIGIN,
        "probe_url",
        acl_invalid_probe_args(&guard),
    );

    expect_acl_denied(&result, "probe_url", case);
    guard.assert_untouched(case);
}

/// Media-tool commands granted only by the generated `app-main-compat`.
const ACL_MEDIA_TOOL_COMMANDS: [&str; 2] = ["get_media_tools_status", "update_ytdlp_verified"];

#[test]
fn probe_acl_runtime_local_main_reaches_media_tool_handlers_without_service() {
    // Granted by the generated `app-main-compat` capability: the request
    // reaches the production handler, which (no managed `MediaService` in
    // this app) answers the typed `MediaToolsUnavailable`, not an ACL
    // rejection and no longer the Wave 0 `Unimplemented` stub.
    let app = generated_acl_app();
    let main = acl_webview(&app, "main");

    for command in ACL_MEDIA_TOOL_COMMANDS {
        let case = format!("local main, {command} without media service");
        let result = acl_invoke(&main, acl_local_origin(), command, json!({}));
        expect_error(&result, "MediaToolsUnavailable", &case);
    }
}

#[test]
fn probe_acl_runtime_media_tool_commands_deny_secondary_and_non_local_callers() {
    // Same negative callers as `probe_url`: the ACL check rejects them before
    // the handler, so they never see `MediaToolsUnavailable`.
    let app = generated_acl_app();
    let main = acl_webview(&app, "main");
    let secondary = acl_webview(&app, "secondary");

    for command in ACL_MEDIA_TOOL_COMMANDS {
        let case = format!("local secondary webview, {command}");
        let result = acl_invoke(&secondary, acl_local_origin(), command, json!({}));
        expect_acl_denied_by(&result, command, "app-main-compat", &case);

        let case = format!("synthetic non-local origin on main, {command}");
        let result = acl_invoke(&main, ACL_REMOTE_ORIGIN, command, json!({}));
        expect_acl_denied_by(&result, command, "app-main-compat", &case);
    }
}

/// Native Messaging hand-off commands, granted only by `app-main-compat`.
fn acl_bridge_cases() -> [(&'static str, Value); 2] {
    [
        ("bridge_handoff_ready", json!({})),
        (
            "bridge_settle_handoff",
            json!({ "requestId": "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b", "accepted": true }),
        ),
    ]
}

#[test]
fn bridge_acl_runtime_local_main_reaches_handoff_handlers() {
    // No hub is managed in this app, so a request that passes the ACL gets
    // the handler's typed `BridgeUnavailable`, never an ACL rejection.
    let app = generated_acl_app();
    let main = acl_webview(&app, "main");
    for (command, args) in acl_bridge_cases() {
        let result = acl_invoke(&main, acl_local_origin(), command, args);
        expect_error(&result, "BridgeUnavailable", command);
    }
}

#[test]
fn bridge_acl_runtime_denies_secondary_and_non_local_callers() {
    let app = generated_acl_app();
    let main = acl_webview(&app, "main");
    let secondary = acl_webview(&app, "secondary");
    for (command, args) in acl_bridge_cases() {
        let case = format!("local secondary webview, {command}");
        let result = acl_invoke(&secondary, acl_local_origin(), command, args.clone());
        expect_acl_denied_by(&result, command, "app-main-compat", &case);

        let case = format!("synthetic non-local origin on main, {command}");
        let result = acl_invoke(&main, ACL_REMOTE_ORIGIN, command, args);
        expect_acl_denied_by(&result, command, "app-main-compat", &case);
    }
}
