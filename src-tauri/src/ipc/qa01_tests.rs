//! App-level acceptance regressions for Milestone A through the real command
//! path: a mock Tauri app built with the production registration
//! (`with_commands`), the real `DownloadManager` managed on a per-test
//! SQLite file, `get_ipc_response` from the local `main` webview, and the
//! synthetic loopback range server (`queue::test_server`). Each test uses its
//! own temp test-data directory; nothing outside it is written and nothing
//! leaves `127.0.0.1`.
//!
//! QA-01 (PRD): 512 MiB, eight streams, the process is "killed" near 45 %
//! (no final writes; only periodic flushes survive), the app is reopened on
//! the same data directory, the download is resumed via `resume_download`,
//! only missing ranges are fetched, and the SHA-256 is identical.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    App, Listener, Manager, WebviewWindow, WebviewWindowBuilder,
};

use crate::db::{SegmentRow, Store};
use crate::engine::checksum::{hash_file, ChecksumAlgo};
use crate::engine::multipart::plan_segments;
use crate::engine::staging::StagedPart;
use crate::queue::manager::{DownloadManager, ManagerConfig};
use crate::queue::manager_tests::{assert_no_refetch, wait_until, TestDir};
use crate::queue::test_server::{expected_sha256, TestServer};

const MIB: u64 = 1024 * 1024;
const ETAG: &str = "\"qa01-v1\"";

struct AppUnderTest {
    webview: WebviewWindow<MockRuntime>,
    app: App<MockRuntime>,
    events: Arc<Mutex<Vec<(String, Value)>>>,
}

impl AppUnderTest {
    fn open(db: &Path) -> Self {
        let app = super::with_commands(mock_builder())
            .build(mock_context(noop_assets()))
            .expect("mock app builds");
        let config = ManagerConfig {
            tick_interval: Duration::from_millis(100),
            ..ManagerConfig::default()
        };
        super::manage_download_engine(app.handle(), db, config).expect("engine opens");
        let events = Arc::new(Mutex::new(Vec::new()));
        for name in [super::STATE_EVENT, super::TICK_EVENT] {
            let sink = Arc::clone(&events);
            app.listen_any(name, move |event| {
                let payload = serde_json::from_str(event.payload()).unwrap_or(Value::Null);
                sink.lock().unwrap().push((name.to_owned(), payload));
            });
        }
        let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("main webview");
        Self {
            webview,
            app,
            events,
        }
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
        .map(|body| body.deserialize::<Value>().expect("JSON response"))
    }

    fn manager(&self) -> DownloadManager {
        self.app.state::<DownloadManager>().inner().clone()
    }

    fn list(&self) -> Vec<Value> {
        match self.invoke("list_downloads", json!({})).expect("list_downloads") {
            Value::Array(items) => items,
            other => panic!("list_downloads returned {other}"),
        }
    }

    fn item(&self, id: &str) -> Value {
        self.list()
            .into_iter()
            .find(|item| item["id"] == id)
            .unwrap_or_else(|| panic!("download {id} is listed"))
    }

    fn wait_status(&self, id: &str, wanted: &str, timeout: Duration) -> Value {
        let ok = wait_until(timeout, || {
            let status = self.item(id)["status"].as_str().unwrap_or_default().to_owned();
            status == wanted || status == "failed" || status == "expired_link"
        });
        let item = self.item(id);
        assert!(ok && item["status"] == wanted, "expected {wanted}, got {item}");
        item
    }

    fn saw_event(&self, name: &str, id: &str, status: &str) -> bool {
        self.events.lock().unwrap().iter().any(|(event, payload)| {
            event == name
                && match payload {
                    Value::Array(items) => items
                        .iter()
                        .any(|item| item["id"] == id && item["status"] == status),
                    item => item["id"] == id && item["status"] == status,
                }
        })
    }
}

fn create_input(url: &str, dir: &TestDir, name: &str) -> Value {
    json!({
        "url": url,
        "fileName": name,
        "saveDir": dir.downloads.to_str().expect("UTF-8 temp dir"),
        "category": "general",
        "engineKind": "multipart",
        "startImmediately": true,
        "maxConnections": 8
    })
}

#[test]
fn qa01_512mib_eight_streams_interrupted_near_45_percent_resumes_by_range_with_same_hash() {
    const TOTAL: u64 = 512 * MIB;
    const NAME: &str = "qa01-512mib.bin";
    let dir = TestDir::new("qa01");
    let server = TestServer::start(TOTAL, ETAG);
    // Phase 1: 8 x 6 MiB/s, so ~45 % is reached after a few seconds.
    server.set_per_connection_rate(6 * MIB);
    let url = server.url(&format!("/{NAME}"));

    // ---- Phase 1: create through IPC, interrupt near 45 % ------------------
    let first = AppUnderTest::open(&dir.db());
    let created = first
        .invoke("create_download", json!({ "input": create_input(&url, &dir, NAME) }))
        .expect("create_download");
    let id = created["id"].as_str().expect("id").to_owned();
    assert_eq!(created["totalBytes"], TOTAL);
    assert_eq!(created["resumable"], true);
    assert_eq!(created["maxConnections"], 8);
    assert_eq!(created["segments"].as_array().map(Vec::len), Some(8));

    let store = Store::open(&dir.db()).expect("open test store");
    let threshold = TOTAL * 45 / 100;
    assert!(
        wait_until(Duration::from_secs(300), || {
            store
                .get_download(&id)
                .ok()
                .flatten()
                .is_some_and(|row| row.downloaded_bytes >= threshold)
        }),
        "durable progress reaches 45 %"
    );
    // Simulated process kill: workers stop, no final flush, no transition.
    tauri::async_runtime::block_on(first.manager().abandon());
    drop(first);

    let row = store.get_download(&id).unwrap().unwrap();
    let persisted: Vec<SegmentRow> = store.segments(&id).unwrap();
    let persisted_done: u64 = persisted.iter().map(SegmentRow::done_bytes).sum();
    assert_eq!(row.status, "downloading", "a killed process leaves no transition");
    assert_eq!(row.downloaded_bytes, persisted_done);
    assert!(
        persisted_done >= threshold && persisted_done < TOTAL * 60 / 100,
        "interrupted near 45 %: {persisted_done} of {TOTAL}"
    );
    let mark = server.request_count();
    let phase1 = server.requests();
    for seg in plan_segments(TOTAL, 8, true) {
        assert!(
            phase1.iter().any(|r| r.range.map(|(a, _)| a) == Some(seg.start)),
            "eight parallel streams: segment at {} requested",
            seg.start
        );
    }

    // ---- Phase 2: reopen on the same data directory, resume -------------
    // Unthrottle, but keep the connection resuming the largest remaining
    // segment slow, so finished streams must split it (work stealing).
    let victim = persisted
        .iter()
        .filter(|seg| !seg.is_complete())
        .max_by_key(|seg| seg.end - seg.current)
        .expect("an incomplete segment");
    server.set_per_connection_rate(0);
    server.set_slow_start(Some(victim.current), 4 * MIB);

    let second = AppUnderTest::open(&dir.db());
    let recovered = second.item(&id);
    assert_eq!(recovered["status"], "paused", "startup recovery pauses the job");
    assert_eq!(recovered["downloadedBytes"], persisted_done);
    assert_eq!(recovered["resumable"], true);

    second
        .invoke("resume_download", json!({ "id": id }))
        .expect("resume_download");
    let done = second.wait_status(&id, "completed", Duration::from_secs(900));

    let segments = done["segments"].as_array().expect("segments");
    assert!(
        segments.len() > 8,
        "work stealing split segments: {} segments",
        segments.len()
    );
    assert_eq!(done["downloadedBytes"], TOTAL);
    let file = dir.downloads.join(NAME);
    assert_eq!(std::fs::metadata(&file).unwrap().len(), TOTAL);
    assert_eq!(
        hash_file(&file, ChecksumAlgo::Sha256).unwrap(),
        expected_sha256(TOTAL),
        "SHA-256 identical to the source"
    );
    assert!(!StagedPart::directory(&dir.downloads, &id).unwrap().exists());

    let resumed = &server.requests()[mark..];
    assert_no_refetch(resumed, &persisted, ETAG);
    for seg in persisted.iter().filter(|seg| !seg.is_complete()) {
        assert!(
            resumed.iter().any(|r| r.range.map(|(a, _)| a) == Some(seg.current)),
            "segment {} resumed at its persisted offset {}",
            seg.index,
            seg.current
        );
    }
    assert!(second.saw_event(super::STATE_EVENT, &id, "completed"));
    assert!(second.saw_event(super::TICK_EVENT, &id, "downloading"));
}

#[test]
fn create_download_ipc_rejects_forwarding_and_invalid_options_before_network() {
    let dir = TestDir::new("ipc-create-invalid");
    let server = TestServer::start(MIB, ETAG);
    let app = AppUnderTest::open(&dir.db());
    let url = server.url("/file.bin");
    let base = create_input(&url, &dir, "file.bin");
    let with = |key: &str, value: Value| {
        let mut input = base.clone();
        input[key] = value;
        input
    };
    let secret_url = format!("http://alice:s3cr3t@127.0.0.1:{}/file.bin", server.port());
    // Media engines (Milestone B, `downloads::validate_media`): a well-formed
    // media create on the same loopback server, without the multipart-only
    // `maxConnections`.
    let mut media_base = base.clone();
    media_base
        .as_object_mut()
        .expect("create input is an object")
        .remove("maxConnections");
    media_base["engineKind"] = json!("hls_dash");
    media_base["url"] = json!(server.url("/clip.m3u8"));
    media_base["fileName"] = json!("clip");
    media_base["mediaFormatId"] = json!("hls-720");
    let media_with = |key: &str, value: Value| {
        let mut input = media_base.clone();
        input[key] = value;
        input
    };
    let media_without_format = |engine: &str| {
        let mut input = media_with("engineKind", json!(engine));
        input
            .as_object_mut()
            .expect("create input is an object")
            .remove("mediaFormatId");
        input
    };
    let media_secret_url = format!("http://alice:s3cr3t@127.0.0.1:{}/clip.m3u8", server.port());

    let cases = [
        (with("headers", json!({ "Authorization": "Bearer s3cr3t" })), "RequestHeadersNotSupported"),
        (
            with(
                "cookies",
                json!([{ "name": "sid", "value": "s3cr3t", "domain": "127.0.0.1", "path": "/" }]),
            ),
            "CookiesNotSupported",
        ),
        // A media engine without a selected format: the format comes first.
        (with("engineKind", json!("ytdlp")), "MediaFormatRequired"),
        (with("engineKind", json!("hls_dash")), "MediaFormatRequired"),
        (media_without_format("ytdlp"), "MediaFormatRequired"),
        (media_without_format("hls_dash"), "MediaFormatRequired"),
        // Format ids outside the safe grammar are never offered.
        (media_with("mediaFormatId", json!("best --exec calc")), "MediaFormatNotOffered"),
        (media_with("mediaFormatId", json!("bv*+ba")), "MediaFormatNotOffered"),
        (media_with("mediaFormatId", json!("a+b+c")), "MediaFormatNotOffered"),
        (media_with("mediaFormatId", json!("")), "MediaFormatNotOffered"),
        // Multipart-only options are refused for media engines.
        (media_with("maxConnections", json!(8)), "UnsupportedOption"),
        (media_with("expectedChecksum", json!("sha256:00")), "UnsupportedOption"),
        (media_with("subtitleLangs", json!(["en"])), "UnsupportedOption"),
        // Same URL / forwarding policy as multipart.
        (media_with("url", json!(media_secret_url)), "CredentialsNotSupported"),
        (media_with("url", json!("file:///C:/Windows/win.ini")), "InvalidUrl"),
        (media_with("pageUrl", json!("javascript:alert(1)")), "InvalidPageUrl"),
        (
            media_with("headers", json!({ "Authorization": "Bearer s3cr3t" })),
            "RequestHeadersNotSupported",
        ),
        (
            media_with(
                "cookies",
                json!([{ "name": "sid", "value": "s3cr3t", "domain": "127.0.0.1", "path": "/" }]),
            ),
            "CookiesNotSupported",
        ),
        (media_with("fileName", json!("..\\evil")), "InvalidFileName"),
        // Fully valid, but this app manages no `MediaService`: the typed
        // production code, before any probe or persisted row.
        (media_base.clone(), "MediaToolsUnavailable"),
        (media_with("engineKind", json!("ytdlp")), "MediaToolsUnavailable"),
        // `mediaFormatId` belongs to the media engines, not to multipart.
        (with("mediaFormatId", json!("best")), "UnsupportedOption"),
        (with("maxConnections", json!(2.5)), "InvalidConnections"),
        (with("maxConnections", json!(0)), "InvalidConnections"),
        (with("maxConnections", json!(33)), "InvalidConnections"),
        (with("expectedChecksum", json!("sha1:abc")), "InvalidChecksum"),
        (with("url", json!(secret_url)), "CredentialsNotSupported"),
        (with("url", json!("file:///C:/Windows/win.ini")), "InvalidUrl"),
        (with("pageUrl", json!("javascript:alert(1)")), "InvalidPageUrl"),
        (with("fileName", json!("..\\evil.exe")), "InvalidFileName"),
        (with("saveDir", json!("relative\\dir")), "InvalidSaveDir"),
    ];
    for (input, code) in cases {
        let result = app.invoke("create_download", json!({ "input": input }));
        assert_eq!(result, Err(Value::String(code.into())), "{code}");
    }
    assert_eq!(server.request_count(), 0, "every rejection precedes network");
    assert!(app.list().is_empty());
    // Empty collections supply nothing and are accepted.
    let mut empty = base.clone();
    empty["headers"] = json!({});
    empty["cookies"] = json!([]);
    let created = app
        .invoke("create_download", json!({ "input": empty }))
        .expect("empty headers/cookies accepted");
    let id = created["id"].as_str().unwrap().to_owned();
    app.wait_status(&id, "completed", Duration::from_secs(60));
    let stored = Store::open(&dir.db()).unwrap().get_download(&id).unwrap().unwrap();
    assert!(!stored.url.contains("s3cr3t"));
}

#[test]
fn milestone_a_commands_drive_the_engine_and_emit_events() {
    let dir = TestDir::new("ipc-commands");
    let total = 3 * MIB;
    let server = TestServer::start(total, ETAG);
    let app = AppUnderTest::open(&dir.db());

    assert_eq!(
        app.invoke("set_global_speed_limit", json!({ "bytesPerSec": -1 })),
        Err(Value::String("InvalidSpeedLimit".into()))
    );
    app.invoke("set_global_speed_limit", json!({ "bytesPerSec": 0 }))
        .expect("unlimited");
    assert_eq!(
        app.invoke("pause_download", json!({ "id": "missing" })),
        Err(Value::String("NotFound".into()))
    );
    assert_eq!(
        app.invoke("set_download_speed_limit", json!({ "id": "missing", "bytesPerSec": 1 })),
        Err(Value::String("NotFound".into()))
    );

    let created = app
        .invoke(
            "create_download",
            json!({ "input": create_input(&server.url("/cmd.bin"), &dir, "cmd.bin") }),
        )
        .expect("create");
    let id = created["id"].as_str().unwrap().to_owned();
    assert!(matches!(created["status"].as_str(), Some("queued" | "downloading")));
    app.wait_status(&id, "completed", Duration::from_secs(60));
    assert!(app.saw_event(super::STATE_EVENT, &id, "completed"));
    let file = dir.downloads.join("cmd.bin");
    assert_eq!(hash_file(&file, ChecksumAlgo::Sha256).unwrap(), expected_sha256(total));
    assert_eq!(
        app.invoke("resume_download", json!({ "id": id })),
        Err(Value::String("InvalidState".into()))
    );

    app.invoke("delete_download", json!({ "id": id, "deleteFileOnDisk": false }))
        .expect("delete keeps the file");
    assert!(file.exists());
    assert!(app.list().is_empty());
}
