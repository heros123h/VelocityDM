//! QA-02 (PRD): an explicitly opted-in browser hand-off of a cookie-gated
//! first-party `.zip` download, through the real production path.
//!
//! Gate: `cargo test -p velocitydm qa02`.
//!
//! What runs for real: the production command registration
//! (`with_commands`) on a mock Tauri runtime, the production
//! [`HandoffHub`] (browser requests parsed by the production
//! `velocity_nmh::protocol::parse_request`), `bridge_handoff_ready` /
//! `bridge_settle_handoff` / `probe_url` / `create_download` /
//! `resume_download` / `list_downloads` invoked from the local `main`
//! webview, the real `DownloadManager` on a per-test SQLite file, and the
//! synthetic loopback range server (`queue::test_server`) acting as a
//! cookie-gated site (`401` without exactly the expected `Cookie`).
//!
//! What is simulated: the browser (a synthetic request with synthetic cookie
//! values; no real browser profile, cookie store or user data is read), the
//! window (an in-memory presenter that is always displayable) and the user's
//! clicks (direct command calls). This is NOT runtime proof of the shipped
//! app, the extension or the < 250 ms dialog SLA.

use std::fs;
use std::path::Path;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    App, Listener, Manager, WebviewWindow, WebviewWindowBuilder,
};
use velocity_nmh::protocol::parse_request;

use super::handoff::{HandoffAuthority, HandoffHub, HubConfig, OpenAddDialogEvent, Presenter};
use crate::db::Store;
use crate::engine::checksum::{hash_file, ChecksumAlgo};
use crate::queue::manager::{DownloadManager, ManagerConfig};
use crate::queue::manager_tests::{wait_until, TestDir};
use crate::queue::test_server::{expected_sha256, TestServer};

const MIB: u64 = 1024 * 1024;
const ID_A: &str = "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b";
const ID_B: &str = "8d1c3e2a-5b6f-4a7e-8c9d-0e1f2a3b4c5d";
/// Synthetic fixture session value (never a real cookie).
const SESSION: &str = "fixture-session-7f3a9c";
/// Synthetic cookies for other scopes; they must never be sent anywhere.
const FOREIGN: [&str; 2] = ["foreign-cookie-1", "foreign-cookie-2"];
const REQUIRED: &str = "HandoffAuthorizationRequired";
const WAIT: Duration = Duration::from_secs(5);

/// The exact header the scoped cookies must produce: longer path first.
fn expected_cookie() -> String {
    format!("area=members; sid={SESSION}")
}

fn browser_payload(url: &str) -> Value {
    json!({
        "url": url,
        "pageUrl": "http://127.0.0.1/members",
        "suggestedFileName": "fixture.zip",
        "mimeType": "application/zip",
        "headers": { "User-Agent": "fixture-agent", "Referer": "http://127.0.0.1/members" },
        "cookies": [
            { "name": "sid", "value": SESSION, "domain": "127.0.0.1", "path": "/" },
            { "name": "area", "value": "members", "domain": "127.0.0.1", "path": "/files" },
            { "name": "elsewhere", "value": FOREIGN[0], "domain": "cdn.unrelated.test", "path": "/" },
            { "name": "private", "value": FOREIGN[1], "domain": "127.0.0.1", "path": "/private" }
        ]
    })
}

fn create_input(url: &str, dir: &TestDir, connections: u32) -> Value {
    json!({
        "url": url,
        "fileName": "fixture.zip",
        "saveDir": dir.downloads.to_str().expect("UTF-8 temp dir"),
        "category": "compressed",
        "engineKind": "multipart",
        "startImmediately": true,
        "maxConnections": connections
    })
}

fn manager_config() -> ManagerConfig {
    ManagerConfig {
        tick_interval: Duration::from_millis(100),
        ..ManagerConfig::default()
    }
}

/// No secret or foreign cookie, and no cookie syntax, in `text`.
fn assert_clean(text: &str, case: &str) {
    for needle in [SESSION, FOREIGN[0], FOREIGN[1], "sid=", "area=", "fixture-agent"] {
        assert!(!text.contains(needle), "{case}: leaked {needle:?}: {text}");
    }
}

/// Every file of the test data directory (SQLite database, WAL, SHM) is
/// free of the synthetic cookies.
fn assert_data_dir_clean(dir: &TestDir, case: &str) {
    for entry in fs::read_dir(&dir.data).expect("data dir") {
        let path = entry.expect("entry").path();
        if !path.is_file() {
            continue;
        }
        let bytes = fs::read(&path).unwrap_or_default();
        for needle in [SESSION, FOREIGN[0], FOREIGN[1], "sid=", "area="] {
            assert!(
                !bytes.windows(needle.len()).any(|w| w == needle.as_bytes()),
                "{case}: {needle:?} persisted in {}",
                path.display()
            );
        }
    }
}

fn sha256(path: &Path) -> String {
    hash_file(path, ChecksumAlgo::Sha256).expect("hash file")
}

struct RecordingPresenter {
    events: Mutex<Sender<Value>>,
}

impl Presenter for RecordingPresenter {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        let value = serde_json::to_value(event).expect("event serializes");
        let _ = self.events.lock().unwrap().send(value);
        true
    }

    fn can_display(&self) -> bool {
        true
    }
}

struct Harness {
    registration: u64,
    app: App<MockRuntime>,
    main: WebviewWindow<MockRuntime>,
    secondary: WebviewWindow<MockRuntime>,
    hub: Arc<HandoffHub>,
    handoff_events: Receiver<Value>,
    engine_events: Arc<Mutex<Vec<String>>>,
}

impl Harness {
    fn open(db: &Path, hub_config: HubConfig, config: ManagerConfig) -> Self {
        let hub = Arc::new(HandoffHub::new(hub_config));
        let (tx, rx) = mpsc::channel();
        hub.attach(Box::new(RecordingPresenter {
            events: Mutex::new(tx),
        }));
        let app = super::with_commands(mock_builder())
            .manage(Arc::clone(&hub))
            .build(mock_context(noop_assets()))
            .expect("mock app builds");
        super::manage_download_engine(app.handle(), db, config).expect("engine opens");
        let engine_events = Arc::new(Mutex::new(Vec::new()));
        for name in [super::STATE_EVENT, super::TICK_EVENT] {
            let sink = Arc::clone(&engine_events);
            app.listen_any(name, move |event| {
                sink.lock().unwrap().push(event.payload().to_owned());
            });
        }
        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("main webview");
        let secondary = WebviewWindowBuilder::new(&app, "secondary", Default::default())
            .build()
            .expect("secondary webview");
        let mut harness = Self {
            registration: 0,
            app,
            main,
            secondary,
            hub,
            handoff_events: rx,
            engine_events,
        };
        let ready = harness.invoke(&harness.main, "bridge_handoff_ready", json!({})).expect("register main");
        harness.registration = ready["registration"].as_u64().filter(|value| *value > 0).expect("positive registration");
        assert_eq!(ready, json!({ "registration": harness.registration }));
        harness
    }

    fn invoke(&self, webview: &WebviewWindow<MockRuntime>, command: &str, args: Value) -> Result<Value, Value> {
        get_ipc_response(
            webview,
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
                body: InvokeBody::Json(args),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize::<Value>().expect("JSON response"))
    }

    fn manager(&self) -> DownloadManager {
        self.app.state::<DownloadManager>().inner().clone()
    }

    /// Browser side: send the hand-off; returns the worker (the browser's
    /// answer) and the event the main view received.
    fn send_handoff(&self, id: &str, payload: Value) -> (thread::JoinHandle<bool>, Value) {
        let wire = json!({
            "protocolVersion": 1,
            "requestId": id,
            "type": "INTERCEPT_DOWNLOAD",
            "payload": payload,
        });
        let request = parse_request(&serde_json::to_vec(&wire).unwrap()).expect("crate parser accepts");
        let hub = Arc::clone(&self.hub);
        let worker = thread::spawn(move || hub.handle(request));
        let event = self
            .handoff_events
            .recv_timeout(WAIT)
            .expect("the main view receives the hand-off");
        (worker, event)
    }

    /// Hand-off plus the view's correlated acceptance through the command.
    fn accepted_handoff(&self, id: &str, payload: Value) -> Value {
        let (worker, event) = self.send_handoff(id, payload);
        assert_eq!(event["registration"], self.registration);
        let settled = self.invoke(
            &self.main,
            "bridge_settle_handoff",
            json!({ "requestId": id, "accepted": true, "registration": self.registration }),
        );
        assert_eq!(settled, Ok(json!({ "requestId": id, "registration": self.registration, "disposition": "recorded" })));
        assert!(worker.join().unwrap(), "the browser is told accepted");
        event
    }

    fn probe(&self, webview: &WebviewWindow<MockRuntime>, url: &str, ticket: Option<&str>) -> Result<Value, Value> {
        let mut args = json!({ "req": { "url": url } });
        if let Some(ticket) = ticket {
            args["handoffRequestId"] = json!(ticket);
        }
        self.invoke(webview, "probe_url", args)
    }

    fn create(&self, webview: &WebviewWindow<MockRuntime>, input: Value, ticket: Option<&str>) -> Result<Value, Value> {
        let mut args = json!({ "input": input });
        if let Some(ticket) = ticket {
            args["handoffRequestId"] = json!(ticket);
        }
        self.invoke(webview, "create_download", args)
    }

    fn list_text(&self) -> String {
        self.invoke(&self.main, "list_downloads", json!({}))
            .expect("list_downloads")
            .to_string()
    }

    fn item(&self, id: &str) -> Value {
        match self.invoke(&self.main, "list_downloads", json!({})).expect("list") {
            Value::Array(items) => items
                .into_iter()
                .find(|item| item["id"] == id)
                .unwrap_or_else(|| panic!("download {id} is listed")),
            other => panic!("list_downloads returned {other}"),
        }
    }

    /// Waits for `wanted`; any other terminal status ends the wait early.
    fn wait_status(&self, id: &str, wanted: &str, timeout: Duration) -> Value {
        let ok = wait_until(timeout, || {
            let status = self.item(id)["status"].as_str().unwrap_or_default().to_owned();
            status == wanted || matches!(status.as_str(), "completed" | "failed" | "expired_link")
        });
        let item = self.item(id);
        assert!(ok && item["status"] == wanted, "expected {wanted}, got {item}");
        item
    }

    fn engine_events_text(&self) -> String {
        self.engine_events.lock().unwrap().join("\n")
    }
}

fn err(code: &str) -> Option<Value> {
    Some(Value::String(code.to_owned()))
}

// ---------------------------------------------------------------------------
// Success: single and ranged, exact cookie scope, cookie-free traces
// ---------------------------------------------------------------------------

#[test]
fn qa02_authorized_handoff_downloads_cookie_gated_zip_single_and_ranged() {
    // Empty ETag => `206` without a validator => one connection, one range.
    for (etag, connections, case) in [("", 1u32, "single"), ("\"qa02-v1\"", 4u32, "ranged")] {
        let dir = TestDir::new(&format!("qa02-{case}"));
        let total = 4 * MIB + 321;
        let server = TestServer::start(total, etag);
        let expected = expected_cookie();
        server.require_cookie(Some(expected.as_str()));
        server.set_per_connection_rate(MIB);
        let url = server.url("/files/fixture.zip");
        let h = Harness::open(&dir.db(), HubConfig::production(), manager_config());

        let event = h.accepted_handoff(ID_A, browser_payload(&url));
        assert_eq!(event["authorization"], "browser_session", "{case}");
        assert_eq!(event["probeRequest"]["url"], url.as_str(), "{case}: exact URL");
        assert_eq!(event["probeRequest"]["suggestedFileName"], "fixture.zip");
        assert_clean(&event.to_string(), case);

        // The ordinary path stays cookie-free (and the gated site refuses it).
        assert_eq!(h.probe(&h.main, &url, None).err(), err("ProbeRejected"), "{case}");
        // DTO cookies stay rejected, ticket or not, before any request.
        let dto = h.invoke(
            &h.main,
            "probe_url",
            json!({
                "req": { "url": url, "cookies": [{ "name": "sid", "value": "dto", "domain": "127.0.0.1", "path": "/" }] },
                "handoffRequestId": ID_A
            }),
        );
        assert_eq!(dto.err(), err("CookiesNotSupported"), "{case}");
        let mut dto_create = create_input(&url, &dir, connections);
        dto_create["cookies"] = json!([{ "name": "sid", "value": "dto", "domain": "127.0.0.1", "path": "/" }]);
        assert_eq!(h.create(&h.main, dto_create, Some(ID_A)).err(), err("CookiesNotSupported"));
        assert_eq!(server.request_count(), 1, "{case}: only the plain probe reached the site");

        let probed = h.probe(&h.main, &url, Some(ID_A)).expect("authorized probe");
        assert_eq!(probed["totalBytes"], total, "{case}");
        assert_eq!(probed["suggestedFileName"], "fixture.zip");
        assert_eq!(probed["category"], "compressed");
        assert_eq!(probed["resumable"], !etag.is_empty(), "{case}");
        assert_clean(&probed.to_string(), case);

        let created = h
            .create(&h.main, create_input(&url, &dir, connections), Some(ID_A))
            .expect("authorized create");
        let id = created["id"].as_str().expect("id").to_owned();
        assert_clean(&created.to_string(), case);
        {
            // While open, the row holds only the constant marker.
            let store = Store::open(&dir.db()).expect("open store");
            let row = store.get_download(&id).unwrap().unwrap();
            if row.status != "completed" {
                assert!(store.requires_browser_session(&id).unwrap(), "{case}: marker while open");
            }
        }
        // One download per hand-off: the ticket was consumed.
        assert_eq!(
            h.create(&h.main, create_input(&url, &dir, connections), Some(ID_A)).err(),
            err(REQUIRED),
            "{case}"
        );

        h.wait_status(&id, "completed", Duration::from_secs(120));
        let file = dir.downloads.join("fixture.zip");
        assert_eq!(fs::metadata(&file).unwrap().len(), total, "{case}");
        assert_eq!(sha256(&file), expected_sha256(total), "{case}: exact bytes");

        // Every request after the plain probe carried exactly the scoped
        // cookies (probe, create probe, identity probe, every range, every
        // retry); nothing unauthenticated, nothing foreign.
        let cookies = server.cookie_headers();
        assert_eq!(cookies[0], None, "{case}: the plain probe had no cookie");
        assert!(cookies.len() >= 4, "{case}: {cookies:?}");
        for cookie in &cookies[1..] {
            assert_eq!(cookie.as_deref(), Some(expected.as_str()), "{case}");
        }
        let transfers: Vec<_> = server
            .requests()
            .into_iter()
            .filter(|r| r.range != Some((0, 0)))
            .collect();
        if etag.is_empty() {
            assert_eq!(transfers.len(), 1, "{case}: one ranged GET for the whole file");
            assert!(transfers[0].if_match.is_none());
        } else {
            assert!(transfers.len() >= 2, "{case}: several segments");
            assert!(transfers.iter().all(|r| r.if_match.as_deref() == Some(etag)));
        }

        // Memory, persistence and traces.
        assert_eq!(h.manager().session_grants(), 0, "{case}: dropped after completion");
        assert_eq!(h.hub.ticket_count(), 0, "{case}");
        let store = Store::open(&dir.db()).expect("open store");
        assert!(!store.requires_browser_session(&id).unwrap(), "{case}: marker cleared");
        drop(store);
        assert_clean(&h.list_text(), case);
        assert_clean(&h.engine_events_text(), case);
        assert_data_dir_clean(&dir, case);
    }
}

// ---------------------------------------------------------------------------
// Scope: cross-origin, other URL, redirects
// ---------------------------------------------------------------------------

#[test]
fn qa02_cookies_never_reach_another_url_or_follow_a_redirect() {
    let dir = TestDir::new("qa02-scope");
    let total = MIB;
    let origin = TestServer::start(total, "\"qa02-o\"");
    let other = TestServer::start(total, "\"qa02-x\"");
    let expected = expected_cookie();
    origin.require_cookie(Some(expected.as_str()));
    let url = origin.url("/files/fixture.zip");
    let h = Harness::open(&dir.db(), HubConfig::production(), manager_config());
    h.accepted_handoff(ID_A, browser_payload(&url));

    for wrong in [
        other.url("/files/fixture.zip"),
        origin.url("/files/other.zip"),
        origin.url("/files/fixture.zip?x=1"),
        format!("http://localhost:{}/files/fixture.zip", origin.port()),
    ] {
        assert_eq!(h.probe(&h.main, &wrong, Some(ID_A)).err(), err(REQUIRED), "{wrong}");
        assert_eq!(
            h.create(&h.main, create_input(&wrong, &dir, 2), Some(ID_A)).err(),
            err(REQUIRED),
            "{wrong}"
        );
    }
    assert_eq!(other.request_count(), 0, "another origin is never contacted");
    assert_eq!(origin.request_count(), 0, "refused before any request");

    // A redirect is a rejection: the cookies went only to the exact URL and
    // the redirect target is never contacted (with or without cookies).
    origin.redirect_to(Some(other.url("/files/fixture.zip").as_str()));
    assert_eq!(h.probe(&h.main, &url, Some(ID_A)).err(), err("ProbeRejected"));
    assert_eq!(
        h.create(&h.main, create_input(&url, &dir, 2), Some(ID_A)).err(),
        err("ProbeRejected")
    );
    assert_eq!(other.request_count(), 0, "redirect target never contacted");
    assert_eq!(origin.cookie_headers(), vec![Some(expected.clone()); 2]);
    assert_eq!(h.hub.ticket_count(), 1, "a failed create releases, never consumes");
    assert_eq!(h.manager().session_grants(), 0);

    // Same accepted hand-off, redirect gone: it still downloads.
    origin.redirect_to(None);
    let created = h
        .create(&h.main, create_input(&url, &dir, 2), Some(ID_A))
        .expect("create after the redirect is gone");
    let id = created["id"].as_str().unwrap().to_owned();
    h.wait_status(&id, "completed", Duration::from_secs(60));
    assert!(origin
        .cookie_headers()
        .iter()
        .all(|cookie| cookie.as_deref() == Some(expected.as_str())));
    assert_eq!(other.request_count(), 0);
    assert_data_dir_clean(&dir, "scope");
}

// ---------------------------------------------------------------------------
// Tickets: missing, pending, wrong, foreign caller, expired, media
// ---------------------------------------------------------------------------

#[test]
fn qa02_missing_wrong_foreign_or_expired_tickets_never_authorize() {
    let dir = TestDir::new("qa02-tickets");
    let server = TestServer::start(MIB, "\"qa02-t\"");
    let expected = expected_cookie();
    server.require_cookie(Some(expected.as_str()));
    let url = server.url("/files/fixture.zip");
    let h = Harness::open(
        &dir.db(),
        HubConfig {
            ticket_ttl: Duration::from_millis(1_500),
            ..HubConfig::production()
        },
        manager_config(),
    );

    // No hand-off at all.
    assert_eq!(h.probe(&h.main, &url, Some(ID_A)).err(), err(REQUIRED));
    assert_eq!(h.create(&h.main, create_input(&url, &dir, 1), Some(ID_A)).err(), err(REQUIRED));

    // Delivered but not yet accepted by the view.
    let (worker, event) = h.send_handoff(ID_A, browser_payload(&url));
    assert_eq!(event["authorization"], "browser_session");
    assert_eq!(h.probe(&h.main, &url, Some(ID_A)).err(), err(REQUIRED), "pending");
    let settled = h.invoke(
        &h.main,
        "bridge_settle_handoff",
        json!({ "requestId": ID_A, "accepted": true, "registration": h.registration }),
    );
    assert_eq!(settled, Ok(json!({ "requestId": ID_A, "registration": h.registration, "disposition": "recorded" })));
    assert!(worker.join().unwrap());

    // Wrong IDs and a foreign caller.
    assert_eq!(h.probe(&h.main, &url, Some(ID_B)).err(), err(REQUIRED));
    assert_eq!(h.probe(&h.main, &url, Some("not-a-uuid")).err(), err(REQUIRED));
    assert_eq!(h.probe(&h.main, &url, Some(&ID_A.to_ascii_uppercase())).err(), err(REQUIRED));
    assert_eq!(h.probe(&h.secondary, &url, Some(ID_A)).err(), err("Forbidden"));
    assert_eq!(
        h.create(&h.secondary, create_input(&url, &dir, 1), Some(ID_A)).err(),
        err("Forbidden")
    );
    // Media routes never use browser cookies.
    let media = server.url("/files/live.m3u8");
    assert_eq!(h.probe(&h.main, &media, Some(ID_A)).err(), err("CookiesNotSupported"));
    assert_eq!(server.request_count(), 0, "nothing reached the site");

    // The right ticket works.
    let probed = h.probe(&h.main, &url, Some(ID_A)).expect("authorized probe");
    assert_eq!(probed["totalBytes"], MIB);
    assert_eq!(server.request_count(), 1);

    // Expired: fresh browser authorization required, no request made.
    thread::sleep(Duration::from_millis(1_700));
    assert_eq!(h.probe(&h.main, &url, Some(ID_A)).err(), err(REQUIRED), "expired");
    assert_eq!(h.create(&h.main, create_input(&url, &dir, 1), Some(ID_A)).err(), err(REQUIRED));
    assert_eq!(h.hub.ticket_count(), 0);
    assert_eq!(server.request_count(), 1);
    assert!(server
        .cookie_headers()
        .iter()
        .all(|cookie| cookie.as_deref() == Some(expected.as_str())));

    // Direct authority checks (same code path as the commands).
    let authority = HandoffAuthority::for_test(&h.hub, "main", ID_A);
    let target = reqwest::Url::parse(&url).unwrap();
    assert_eq!(authority.session_for_probe(&target).err(), Some(REQUIRED));
    assert_eq!(authority.claim(&target).err(), Some(REQUIRED));
}

// ---------------------------------------------------------------------------
// Fail closed: expiry before the run, restart, retry
// ---------------------------------------------------------------------------

#[test]
fn qa02_expired_engine_authorization_fails_closed_and_retry_stays_failed() {
    let dir = TestDir::new("qa02-grant-expired");
    let server = TestServer::start(MIB, "\"qa02-e\"");
    let expected = expected_cookie();
    server.require_cookie(Some(expected.as_str()));
    let url = server.url("/files/fixture.zip");
    // Zero TTL: the create's authorized probe succeeds, but no run may start.
    let h = Harness::open(
        &dir.db(),
        HubConfig::production(),
        ManagerConfig {
            session_ttl: Duration::ZERO,
            ..manager_config()
        },
    );
    h.accepted_handoff(ID_A, browser_payload(&url));
    let created = h
        .create(&h.main, create_input(&url, &dir, 2), Some(ID_A))
        .expect("authorized create");
    let id = created["id"].as_str().unwrap().to_owned();
    let failed = h.wait_status(&id, "failed", Duration::from_secs(30));
    assert_eq!(failed["errorMessage"], REQUIRED);
    assert_eq!(server.request_count(), 1, "only the create's authorized probe");

    // A user retry stays failed and never fetches unauthenticated.
    assert_eq!(h.invoke(&h.main, "resume_download", json!({ "id": id })), Ok(Value::Null));
    thread::sleep(Duration::from_millis(500));
    let item = h.wait_status(&id, "failed", Duration::from_secs(30));
    assert_eq!(item["errorMessage"], REQUIRED);
    assert_eq!(server.request_count(), 1);
    assert_eq!(server.cookie_headers(), vec![Some(expected)]);
    assert_eq!(h.manager().session_grants(), 0);
    assert!(!dir.downloads.join("fixture.zip").exists(), "nothing published");
    assert_data_dir_clean(&dir, "grant-expired");
}

#[test]
fn qa02_restart_loses_authorization_and_resume_requires_a_fresh_handoff() {
    let dir = TestDir::new("qa02-restart");
    let total = 16 * MIB;
    let server = TestServer::start(total, "\"qa02-r\"");
    let expected = expected_cookie();
    server.require_cookie(Some(expected.as_str()));
    server.set_per_connection_rate(MIB);
    let url = server.url("/files/fixture.zip");

    let first = Harness::open(&dir.db(), HubConfig::production(), manager_config());
    first.accepted_handoff(ID_B, browser_payload(&url));
    let created = first
        .create(&first.main, create_input(&url, &dir, 2), Some(ID_B))
        .expect("authorized create");
    let id = created["id"].as_str().unwrap().to_owned();
    let store = Store::open(&dir.db()).expect("open store");
    assert!(
        wait_until(Duration::from_secs(60), || {
            store
                .get_download(&id)
                .ok()
                .flatten()
                .is_some_and(|row| row.downloaded_bytes >= MIB)
        }),
        "durable progress"
    );
    // Simulated process kill: the in-memory authorization is gone with it.
    tauri::async_runtime::block_on(first.manager().abandon());
    drop(first);
    let mark = server.request_count();

    let second = Harness::open(&dir.db(), HubConfig::production(), manager_config());
    assert_eq!(second.item(&id)["status"], "paused", "recovered as resumable");
    assert!(store.requires_browser_session(&id).unwrap(), "constant marker survives");
    assert_eq!(second.invoke(&second.main, "resume_download", json!({ "id": id })), Ok(Value::Null));
    let failed = second.wait_status(&id, "failed", Duration::from_secs(30));
    assert_eq!(failed["errorMessage"], REQUIRED);
    assert_eq!(server.request_count(), mark, "no request without browser authorization");
    assert!(server
        .cookie_headers()
        .iter()
        .all(|cookie| cookie.as_deref() == Some(expected.as_str())));
    drop(store);
    assert_clean(&second.list_text(), "restart");
    assert_data_dir_clean(&dir, "restart");
}
