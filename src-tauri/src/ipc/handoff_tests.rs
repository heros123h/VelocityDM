//! Native Messaging hand-off (SPEC 3.3 / 4.3): hub behaviour and the
//! `bridge_*` command path.
//!
//! Gate: `cargo test -p velocitydm handoff`.
//!
//! Every request is a synthetic local fixture parsed by the production
//! `velocity_nmh::protocol::parse_request` (the same parser the pipe server
//! uses). The presenter is an in-memory double that records the emitted event
//! as JSON; nothing touches a pipe, a window, the network or the disk. The
//! "browser" outcome is the hub's return value, which the pipe server maps
//! 1:1 to `accepted`.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::test::mock_builder;
use velocity_nmh::protocol::{parse_request, BridgeRequest};

use super::handoff::{HandoffHub, HubConfig, LaunchMode, OpenAddDialogEvent, Presenter};

const ID_A: &str = "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b";
const ID_B: &str = "8d1c3e2a-5b6f-4a7e-8c9d-0e1f2a3b4c5d";
const ID_C: &str = "c0ffee00-1234-4abc-9def-0123456789ab";
const URL_A: &str = "https://dl.example.test/files/archive.zip?sig=abc%2B1";
const URL_B: &str = "https://dl.example.test/files/other.zip";
const SECRET: &str = "s3cr3t-cookie-value";
const WAIT: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

struct FakePresenter {
    events: Mutex<Sender<Value>>,
    presents: AtomicUsize,
    has_view: AtomicBool,
    displayable: AtomicBool,
}

impl Presenter for FakePresenter {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        self.presents.fetch_add(1, Ordering::SeqCst);
        if !self.has_view.load(Ordering::SeqCst) {
            return false;
        }
        let value = serde_json::to_value(event).expect("event serializes");
        assert_eq!(value["requestId"], event.request_id());
        let _ = self.events.lock().unwrap().send(value);
        true
    }

    fn can_display(&self) -> bool {
        self.displayable.load(Ordering::SeqCst)
    }
}

struct Fixture {
    hub: Arc<HandoffHub>,
    presenter: Arc<FakePresenter>,
    events: Receiver<Value>,
}

/// Forwards to a shared fake so the test can inspect it after `attach`.
struct SharedPresenter(Arc<FakePresenter>);

impl Presenter for SharedPresenter {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        self.0.present(event)
    }
    fn can_display(&self) -> bool {
        self.0.can_display()
    }
}

fn config(budget_ms: u64) -> HubConfig {
    HubConfig {
        handler_budget: Duration::from_millis(budget_ms),
        ..HubConfig::production()
    }
}

fn fixture_with(config: HubConfig, ready: bool) -> Fixture {
    let (tx, rx) = mpsc::channel();
    let presenter = Arc::new(FakePresenter {
        events: Mutex::new(tx),
        presents: AtomicUsize::new(0),
        has_view: AtomicBool::new(true),
        displayable: AtomicBool::new(true),
    });
    let hub = Arc::new(HandoffHub::new(config));
    hub.attach(Box::new(SharedPresenter(Arc::clone(&presenter))));
    if ready {
        hub.mark_ready("main").expect("main may register");
    }
    Fixture {
        hub,
        presenter,
        events: rx,
    }
}

fn fixture(budget_ms: u64) -> Fixture {
    fixture_with(config(budget_ms), true)
}

fn request(id: &str, kind: &str, payload: Value) -> BridgeRequest {
    let wire = json!({
        "protocolVersion": 1,
        "requestId": id,
        "type": kind,
        "payload": payload,
    });
    parse_request(&serde_json::to_vec(&wire).unwrap()).expect("fixture must pass the crate parser")
}

fn download(id: &str, payload: Value) -> BridgeRequest {
    request(id, "INTERCEPT_DOWNLOAD", payload)
}

fn full_payload() -> Value {
    json!({
        "url": URL_A,
        "pageUrl": "https://www.example.test/releases",
        "pageTitle": "  Example Releases  ",
        "suggestedFileName": "archive.zip",
        "mimeType": "Application/Zip; charset=binary",
        "fileSize": 1073741824u64,
        "headers": { "User-Agent": "Mozilla/5.0 test", "Referer": "https://www.example.test/releases" },
        "cookies": [
            { "name": "other", "value": SECRET, "domain": "cdn.unrelated.test", "path": "/" }
        ]
    })
}

fn spawn_handle(hub: &Arc<HandoffHub>, request: BridgeRequest) -> JoinHandle<(bool, Duration)> {
    let hub = Arc::clone(hub);
    thread::spawn(move || {
        let started = Instant::now();
        let accepted = hub.handle(request);
        (accepted, started.elapsed())
    })
}

fn next_event(fixture: &Fixture) -> Value {
    fixture
        .events
        .recv_timeout(WAIT)
        .expect("the main view must receive the hand-off event")
}

fn assert_no_secrets(value: &Value, case: &str) {
    let text = value.to_string();
    for needle in [SECRET, "cookies", "headers", "Mozilla", "Authorization", "token-xyz"] {
        assert!(!text.contains(needle), "{case}: event leaked {needle:?}: {text}");
    }
}

// ---------------------------------------------------------------------------
// Success
// ---------------------------------------------------------------------------

#[test]
fn handoff_accepts_only_after_main_view_settles_matching_id() {
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, full_payload()));

    let event = next_event(&f);
    assert_eq!(event["requestId"], ID_A);
    assert_eq!(event["probeRequest"]["url"], URL_A, "exact URL, signed query untouched");
    assert_eq!(event["probeRequest"]["pageUrl"], "https://www.example.test/releases");
    assert_eq!(event["probeRequest"]["suggestedFileName"], "archive.zip");
    assert_eq!(event["source"]["kind"], "download");
    assert_eq!(event["source"]["pageTitle"], "Example Releases");
    assert_eq!(event["source"]["mimeType"], "application/zip");
    assert_eq!(event["source"]["fileSize"], 1073741824u64);
    assert_no_secrets(&event, "success event");

    // Emitting and showing is not acceptance: the worker is still waiting.
    thread::sleep(Duration::from_millis(100));
    assert!(!worker.is_finished(), "no acceptance before the view settles");

    f.hub.settle("main", ID_A, true).expect("matching settle succeeds");
    let (accepted, _) = worker.join().unwrap();
    assert!(accepted, "accepted only after the main view accepted the exact ID");
    assert_eq!(f.presenter.presents.load(Ordering::SeqCst), 1);
}

#[test]
fn handoff_media_kinds_map_to_display_kinds() {
    for (wire, kind, id) in [
        ("DOWNLOAD_MEDIA_STREAM", "media_stream", ID_A),
        ("DOWNLOAD_SOCIAL_VIDEO", "social_video", ID_B),
    ] {
        let f = fixture(3_000);
        let worker = spawn_handle(&f.hub, request(id, wire, json!({ "url": URL_B })));
        let event = next_event(&f);
        assert_eq!(event["source"]["kind"], kind);
        f.hub.settle("main", id, true).unwrap();
        assert!(worker.join().unwrap().0, "{wire}");
    }
}

#[test]
fn handoff_explicit_decline_is_not_accepted() {
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    f.hub.settle("main", ID_A, false).expect("decline is recorded");
    let (accepted, elapsed) = worker.join().unwrap();
    assert!(!accepted);
    assert!(elapsed < Duration::from_secs(2), "decline answers immediately");
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"));
}

// ---------------------------------------------------------------------------
// Fail open: timeout, no view, hidden view, reload, shutdown
// ---------------------------------------------------------------------------

#[test]
fn handoff_timeout_without_ack_fails_open_and_late_ack_is_refused() {
    let f = fixture(200);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    let (accepted, elapsed) = worker.join().unwrap();
    assert!(!accepted, "no acknowledgement → browser keeps its download");
    assert!(elapsed >= Duration::from_millis(200) && elapsed < Duration::from_secs(2));
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffExpired"));
}

#[test]
fn handoff_production_budget_stays_below_host_reply_deadline() {
    let budget = HubConfig::production().handler_budget;
    assert!(budget < velocity_nmh::host::IO_TIMEOUT, "must answer before the host gives up");
    assert!(budget >= Duration::from_millis(1_000));
}

#[test]
fn handoff_without_registered_view_fails_open_without_presenting() {
    let f = fixture_with(config(200), false);
    let (accepted, elapsed) = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })))
        .join()
        .unwrap();
    assert!(!accepted);
    assert!(elapsed >= Duration::from_millis(200));
    assert_eq!(f.presenter.presents.load(Ordering::SeqCst), 0, "nothing shown");
    assert_eq!(f.hub.entry_count(), 0, "nothing cached");
}

#[test]
fn handoff_without_presenter_fails_open() {
    let hub = Arc::new(HandoffHub::new(config(150)));
    hub.mark_ready("main").unwrap();
    assert!(!hub.is_ready(), "no presenter attached yet");
    assert!(!hub.handle(download(ID_A, json!({ "url": URL_A }))));
}

#[test]
fn handoff_waits_for_late_view_registration_within_budget() {
    // `--background` cold start: the request arrives before the view.
    let f = fixture_with(config(3_000), false);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    thread::sleep(Duration::from_millis(100));
    assert_eq!(f.presenter.presents.load(Ordering::SeqCst), 0);
    f.hub.mark_ready("main").unwrap();
    next_event(&f);
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(worker.join().unwrap().0);
}

#[test]
fn handoff_missing_main_view_fails_open_immediately() {
    let f = fixture(3_000);
    f.presenter.has_view.store(false, Ordering::SeqCst);
    let (accepted, elapsed) = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })))
        .join()
        .unwrap();
    assert!(!accepted);
    assert!(elapsed < Duration::from_secs(2), "no view → no wait");
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"));
}

#[test]
fn handoff_accept_while_window_hidden_is_refused() {
    let f = fixture(3_000);
    f.presenter.displayable.store(false, Ordering::SeqCst);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    assert_eq!(f.hub.settle("main", ID_A, true), Err("ViewUnavailable"));
    assert!(!worker.join().unwrap().0, "a dialog that can't be seen is not acceptance");
}

#[test]
fn handoff_view_reload_declines_events_sent_to_the_old_page() {
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    f.hub.mark_ready("main").unwrap(); // reloaded page registers again
    assert!(!worker.join().unwrap().0);
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"));
}

#[test]
fn handoff_view_destroyed_declines_pending() {
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    f.hub.mark_unready();
    assert!(!worker.join().unwrap().0);
    assert!(!f.hub.is_ready());
}

#[test]
fn handoff_shutdown_releases_waiting_worker_and_refuses_new_requests() {
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    f.hub.close();
    let (accepted, elapsed) = worker.join().unwrap();
    assert!(!accepted);
    assert!(elapsed < Duration::from_secs(2));
    assert!(!f.hub.handle(download(ID_B, json!({ "url": URL_B }))));
    assert_eq!(f.hub.mark_ready("main"), Err("BridgeUnavailable"));
}

// ---------------------------------------------------------------------------
// Request ID and caller scoping
// ---------------------------------------------------------------------------

#[test]
fn handoff_wrong_request_id_never_accepts() {
    let f = fixture(300);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    assert_eq!(f.hub.settle("main", ID_B, true), Err("UnknownHandoff"));
    assert_eq!(f.hub.settle("main", "not-a-uuid", true), Err("InvalidRequestId"));
    // Same UUID with different letter case is a different ID (echoed exactly).
    assert_eq!(
        f.hub.settle("main", &ID_A.to_ascii_uppercase(), true),
        Err("UnknownHandoff")
    );
    assert!(!worker.join().unwrap().0, "only the exact ID could accept");
}

#[test]
fn handoff_only_main_caller_may_register_or_settle() {
    let f = fixture(300);
    assert_eq!(f.hub.mark_ready("secondary"), Err("Forbidden"));
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    assert_eq!(f.hub.settle("secondary", ID_A, true), Err("Forbidden"));
    assert_eq!(f.hub.settle("Main", ID_A, true), Err("Forbidden"));
    assert!(!worker.join().unwrap().0);
}

// ---------------------------------------------------------------------------
// Duplicates and bounds
// ---------------------------------------------------------------------------

#[test]
fn handoff_duplicate_request_id_is_rejected_without_second_dialog() {
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    // Replayed while pending, and after acceptance.
    assert!(!f.hub.handle(download(ID_A, json!({ "url": URL_B }))));
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(worker.join().unwrap().0);
    assert!(!f.hub.handle(download(ID_A, json!({ "url": URL_A }))));
    assert_eq!(f.presenter.presents.load(Ordering::SeqCst), 1, "one dialog only");
}

#[test]
fn handoff_duplicate_url_while_pending_is_rejected() {
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    assert!(!f.hub.handle(download(ID_B, json!({ "url": URL_A }))));
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(worker.join().unwrap().0);
}

#[test]
fn handoff_pending_queue_is_bounded() {
    let f = fixture_with(
        HubConfig {
            max_pending: 1,
            ..config(3_000)
        },
        true,
    );
    let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
    next_event(&f);
    let started = Instant::now();
    assert!(!f.hub.handle(download(ID_B, json!({ "url": URL_B }))), "busy → fail open");
    assert!(started.elapsed() < Duration::from_secs(1), "busy answers immediately");
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(worker.join().unwrap().0);
}

#[test]
fn handoff_cache_is_bounded_and_expires() {
    let f = fixture_with(
        HubConfig {
            settled_ttl: Duration::from_millis(100),
            max_entries: 2,
            ..config(3_000)
        },
        true,
    );
    for (id, url) in [(ID_A, URL_A), (ID_B, URL_B), (ID_C, "https://dl.example.test/c.bin")] {
        let worker = spawn_handle(&f.hub, download(id, json!({ "url": url })));
        next_event(&f);
        f.hub.settle("main", id, false).unwrap();
        assert!(!worker.join().unwrap().0);
        assert!(f.hub.entry_count() <= 2, "bounded");
    }
    thread::sleep(Duration::from_millis(250));
    assert_eq!(f.hub.entry_count(), 0, "settled entries are purged after the TTL");
}

// ---------------------------------------------------------------------------
// PING
// ---------------------------------------------------------------------------

#[test]
fn handoff_ping_reports_readiness_without_side_effects() {
    let f = fixture_with(config(200), false);
    let ping = || request(ID_A, "PING", json!({}));
    assert!(!f.hub.handle(ping()), "no registered view → not accepted");
    f.hub.mark_ready("main").unwrap();
    assert!(f.hub.handle(ping()), "registered view → accepted");
    assert_eq!(f.presenter.presents.load(Ordering::SeqCst), 0, "PING never shows anything");
    assert_eq!(f.hub.entry_count(), 0, "PING never creates an entry");
    // A PING ID can't be settled and doesn't block a later download ID.
    assert_eq!(f.hub.settle("main", ID_A, true), Err("UnknownHandoff"));
}

// ---------------------------------------------------------------------------
// Input policy: cookies, headers, URLs, metadata
// ---------------------------------------------------------------------------

fn expect_rejected_before_view(payload: Value, case: &str) {
    let f = fixture(3_000);
    let started = Instant::now();
    assert!(!f.hub.handle(download(ID_A, payload)), "{case}: must be rejected");
    assert!(started.elapsed() < Duration::from_secs(1), "{case}: rejected immediately");
    assert_eq!(f.presenter.presents.load(Ordering::SeqCst), 0, "{case}: nothing shown");
    assert_eq!(f.hub.entry_count(), 0, "{case}: nothing cached");
}

fn expect_presented(payload: Value, case: &str) -> Value {
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, payload));
    let event = next_event(&f);
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(worker.join().unwrap().0, "{case}: should be accepted");
    assert_no_secrets(&event, case);
    event
}

fn with_cookie(url: &str, domain: &str, path: &str) -> Value {
    json!({
        "url": url,
        "cookies": [{ "name": "session_id", "value": SECRET, "domain": domain, "path": path }]
    })
}

/// QA-02: the accepted hand-off's bound `Cookie` header for `url`, read back
/// through the production ticket API (main caller, exact request ID / URL).
fn accepted_cookie_header(f: &Fixture, id: &str, url: &str) -> String {
    let target = reqwest::Url::parse(url).unwrap();
    let session = f
        .hub
        .session_for_probe("main", id, &target)
        .expect("accepted ticket is usable for its exact URL");
    session
        .header_for(&target)
        .expect("bound to the exact URL")
        .to_str()
        .unwrap()
        .to_owned()
}

/// Presents, accepts and returns the event plus the bound header.
fn expect_authorized(payload: Value, url: &str, case: &str) -> (Value, String) {
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, payload));
    let event = next_event(&f);
    assert_eq!(event["authorization"], "browser_session", "{case}");
    assert_no_secrets(&event, case);
    assert!(!event.to_string().contains("session_id"), "{case}: no cookie names");
    // Not usable before the view accepted the exact ID.
    let target = reqwest::Url::parse(url).unwrap();
    assert_eq!(
        f.hub.session_for_probe("main", ID_A, &target).err(),
        Some("HandoffAuthorizationRequired"),
        "{case}: pending ticket is not usable"
    );
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(worker.join().unwrap().0, "{case}: should be accepted");
    let header = accepted_cookie_header(&f, ID_A, url);
    (event, header)
}

#[test]
fn handoff_cookies_scoped_to_selected_url_become_an_authorized_session() {
    let url = "https://dl.example.test/files/archive.zip";
    for (domain, path, case) in [
        ("dl.example.test", "/", "host-only cookie, root path"),
        ("DL.Example.Test", "/files", "case-insensitive host, parent path"),
        (".example.test", "/files/", "domain cookie for a subdomain"),
        ("example.test", "/files/archive.zip", "exact path"),
    ] {
        let (event, header) = expect_authorized(with_cookie(url, domain, path), url, case);
        assert_eq!(event["probeRequest"]["url"], url, "{case}");
        assert_eq!(header, format!("session_id={SECRET}"), "{case}");
    }
    // Loopback plain HTTP is a trustworthy target (synthetic fixtures).
    let loopback = "http://127.0.0.1:8080/files/a.zip";
    let (_, header) = expect_authorized(with_cookie(loopback, "127.0.0.1", "/"), loopback, "loopback");
    assert_eq!(header, format!("session_id={SECRET}"));
}

#[test]
fn handoff_session_keeps_only_applicable_cookies_longest_path_first() {
    let url = "https://dl.example.test/files/archive.zip";
    let payload = json!({
        "url": url,
        "cookies": [
            { "name": "sid", "value": SECRET, "domain": ".example.test", "path": "/" },
            { "name": "area", "value": "\"members\"", "domain": "dl.example.test", "path": "/files" },
            { "name": "other", "value": "x", "domain": "cdn.unrelated.test", "path": "/" },
            { "name": "priv", "value": "y", "domain": "dl.example.test", "path": "/private" },
            { "name": "sid", "value": "z", "domain": "dl.example.test", "path": "/files/" }
        ]
    });
    let (_, header) = expect_authorized(payload, url, "mixed");
    assert_eq!(header, format!("sid=z; area=\"members\"; sid={SECRET}"));
}

#[test]
fn handoff_malformed_or_unsupported_cookies_fail_open() {
    let url = "https://dl.example.test/files/archive.zip";
    let cookie = |name: &str, value: &str, domain: &str, path: &str| {
        json!({ "url": url, "cookies": [{ "name": name, "value": value, "domain": domain, "path": path }] })
    };
    for (payload, case) in [
        (cookie("session_id", SECRET, "bücher.test", "/"), "non-ASCII domain can't be judged"),
        (cookie("session_id", SECRET, "dl.example.test ", "/"), "whitespace in domain"),
        (cookie("session_id", SECRET, "dl..example.test", "/"), "empty domain label"),
        (cookie("session_id", SECRET, "dl.example.test", "/a;b"), "semicolon in path"),
        (cookie("session_id", SECRET, "cdn.unrelated.test", "/a b"), "malformed path, other host"),
        (cookie("bad name", SECRET, "dl.example.test", "/"), "space in name"),
        (cookie("a=b", SECRET, "dl.example.test", "/"), "separator in name"),
        (cookie("session_id", "a;b", "dl.example.test", "/"), "semicolon in value"),
        (cookie("session_id", "a b", "dl.example.test", "/"), "space in value"),
        (cookie("session_id", "\"open", "dl.example.test", "/"), "unbalanced quote"),
        (cookie("session_id", "a\\b", "dl.example.test", "/"), "backslash in value"),
        (cookie("session_id", "\u{e9}", "dl.example.test", "/"), "non-ASCII value"),
        (cookie("session_id", "v".repeat(4_097).as_str(), "dl.example.test", "/"), "oversized value"),
        (
            json!({ "url": url, "cookies": [
                { "name": "sid", "value": "1", "domain": "dl.example.test", "path": "/" },
                { "name": "sid", "value": "2", "domain": "DL.example.test", "path": "/" }
            ]}),
            "exact duplicate",
        ),
        (
            json!({ "url": url, "cookies": (0..65)
                .map(|i| json!({ "name": format!("c{i}"), "value": "v", "domain": "dl.example.test", "path": "/" }))
                .collect::<Vec<_>>() }),
            "too many applicable cookies",
        ),
        (
            with_cookie("http://dl.example.test/files/archive.zip", "dl.example.test", "/"),
            "remote plain HTTP could leak secure cookies",
        ),
        (
            with_cookie("https://dl.example.test/live/index.m3u8", "dl.example.test", "/"),
            "media route never gets cookies",
        ),
    ] {
        expect_rejected_before_view(payload, case);
    }
    for kind in ["DOWNLOAD_MEDIA_STREAM", "DOWNLOAD_SOCIAL_VIDEO"] {
        let f = fixture(3_000);
        let payload = with_cookie(url, "dl.example.test", "/");
        assert!(!f.hub.handle(request(ID_A, kind, payload)), "{kind}");
        assert_eq!(f.presenter.presents.load(Ordering::SeqCst), 0, "{kind}");
        assert_eq!(f.hub.ticket_count(), 0, "{kind}");
    }
}

#[test]
fn handoff_ticket_is_scoped_to_view_request_id_url_and_lifetime() {
    let url = "https://dl.example.test/files/archive.zip";
    let target = reqwest::Url::parse(url).unwrap();

    // Declined: the ticket is dropped.
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, with_cookie(url, "dl.example.test", "/")));
    next_event(&f);
    assert_eq!(f.hub.ticket_count(), 1);
    f.hub.settle("main", ID_A, false).unwrap();
    assert!(!worker.join().unwrap().0);
    assert_eq!(f.hub.ticket_count(), 0, "declined → no authorization");

    // Timed out: dropped.
    let f = fixture(200);
    let worker = spawn_handle(&f.hub, download(ID_A, with_cookie(url, "dl.example.test", "/")));
    next_event(&f);
    assert!(!worker.join().unwrap().0);
    assert_eq!(f.hub.ticket_count(), 0, "unanswered → no authorization");

    // Accepted, then scoped checks.
    let f = fixture_with(
        HubConfig {
            ticket_ttl: Duration::from_millis(600),
            ..config(3_000)
        },
        true,
    );
    let worker = spawn_handle(&f.hub, download(ID_A, with_cookie(url, "dl.example.test", "/")));
    next_event(&f);
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(worker.join().unwrap().0);
    assert!(f.hub.session_for_probe("main", ID_A, &target).is_ok());
    let required = Some("HandoffAuthorizationRequired");
    assert_eq!(f.hub.session_for_probe("secondary", ID_A, &target).err(), Some("Forbidden"));
    assert_eq!(f.hub.session_for_probe("main", ID_B, &target).err(), required);
    assert_eq!(f.hub.session_for_probe("main", "not-a-uuid", &target).err(), required);
    assert_eq!(
        f.hub.session_for_probe("main", &ID_A.to_ascii_uppercase(), &target).err(),
        required
    );
    for other in [
        "https://dl.example.test/files/other.zip",
        "https://dl.example.test/files/archive.zip?x=1",
        "https://dl.example.test:444/files/archive.zip",
        "http://dl.example.test/files/archive.zip",
        "https://cdn.example.test/files/archive.zip",
    ] {
        let other = reqwest::Url::parse(other).unwrap();
        assert_eq!(f.hub.session_for_probe("main", ID_A, &other).err(), required, "{other}");
    }
    thread::sleep(Duration::from_millis(700));
    assert_eq!(f.hub.session_for_probe("main", ID_A, &target).err(), required, "expired");
    assert_eq!(f.hub.ticket_count(), 0);

    // A reload of the view (new registration) drops accepted tickets.
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, with_cookie(url, "dl.example.test", "/")));
    next_event(&f);
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(worker.join().unwrap().0);
    f.hub.mark_ready("main").unwrap();
    assert_eq!(f.hub.session_for_probe("main", ID_A, &target).err(), required, "reload");

    // View destroyed and shutdown drop them too.
    for teardown in [HandoffHub::mark_unready as fn(&HandoffHub), HandoffHub::close] {
        let f = fixture(3_000);
        let worker = spawn_handle(&f.hub, download(ID_A, with_cookie(url, "dl.example.test", "/")));
        next_event(&f);
        f.hub.settle("main", ID_A, true).unwrap();
        assert!(worker.join().unwrap().0);
        teardown(&f.hub);
        assert!(f.hub.session_for_probe("main", ID_A, &target).is_err());
        assert_eq!(f.hub.ticket_count(), 0);
    }
}

#[test]
fn handoff_ticket_claim_is_exclusive_and_consumed_once() {
    let url = "https://dl.example.test/files/archive.zip";
    let target = reqwest::Url::parse(url).unwrap();
    let f = fixture(3_000);
    let worker = spawn_handle(&f.hub, download(ID_A, with_cookie(url, "dl.example.test", "/")));
    next_event(&f);
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(worker.join().unwrap().0);

    let claim = f.hub.claim_session("main", ID_A, &target).expect("claim");
    assert!(format!("{claim:?}").contains("redacted"));
    assert_eq!(f.hub.claim_session("main", ID_A, &target).err(), Some("HandoffBusy"));
    drop(claim); // failed create: released
    let claim = f.hub.claim_session("main", ID_A, &target).expect("released claim");
    claim.commit(); // created: consumed
    assert_eq!(f.hub.ticket_count(), 0);
    assert_eq!(
        f.hub.claim_session("main", ID_A, &target).err(),
        Some("HandoffAuthorizationRequired"),
        "one download per hand-off"
    );
}

#[test]
fn handoff_tickets_are_bounded() {
    let f = fixture_with(
        HubConfig {
            max_tickets: 1,
            ..config(3_000)
        },
        true,
    );
    let first = spawn_handle(
        &f.hub,
        download(ID_A, with_cookie(URL_A, "dl.example.test", "/")),
    );
    next_event(&f);
    f.hub.settle("main", ID_A, true).unwrap();
    assert!(first.join().unwrap().0);
    // A second authorized hand-off fails open while the first is held.
    assert!(!f.hub.handle(download(ID_B, with_cookie(URL_B, "dl.example.test", "/"))));
    // A cookie-free hand-off is unaffected.
    let plain = spawn_handle(&f.hub, download(ID_C, json!({ "url": URL_B })));
    let event = next_event(&f);
    assert!(event.get("authorization").is_none());
    f.hub.settle("main", ID_C, true).unwrap();
    assert!(plain.join().unwrap().0);
}

#[test]
fn handoff_cookies_for_other_origins_or_paths_are_discarded_not_forwarded() {
    let url = "https://dl.example.test/files/archive.zip";
    for (domain, path, case) in [
        ("cdn.unrelated.test", "/", "other site (no cross-origin forwarding)"),
        ("evil-example.test", "/", "suffix without a dot boundary"),
        ("other.example.test", "/", "sibling subdomain"),
        ("dl.example.test", "/private", "path outside the selected URL"),
        ("dl.example.test", "/fil", "path prefix without a segment boundary"),
        ("example.test.evil", "/", "domain extended on the right"),
    ] {
        let event = expect_presented(with_cookie(url, domain, path), case);
        assert_eq!(event["probeRequest"]["url"], url, "{case}");
    }
    // An IP literal host only matches exactly, never as a domain suffix.
    let event = expect_presented(with_cookie("http://127.0.0.1/a.bin", "0.0.1", "/"), "IP suffix");
    assert!(event.get("authorization").is_none(), "nothing applied");
    let (_, header) = expect_authorized(
        with_cookie("http://127.0.0.1/a.bin", "127.0.0.1", "/"),
        "http://127.0.0.1/a.bin",
        "IP exact",
    );
    assert_eq!(header, format!("session_id={SECRET}"));
}

#[test]
fn handoff_headers_carrying_credentials_or_options_are_rejected() {
    for header in ["Authorization", "Cookie", "Proxy-Authorization", "X-Api-Key", "Range"] {
        expect_rejected_before_view(
            json!({ "url": URL_A, "headers": { header: "token-xyz" } }),
            header,
        );
    }
    let event = expect_presented(
        json!({
            "url": URL_A,
            "headers": {
                "user-agent": "Mozilla/5.0 test",
                "Accept": "*/*",
                "Accept-Language": "vi-VN",
                "Referer": "https://www.example.test/"
            }
        }),
        "ignorable headers",
    );
    assert!(event["probeRequest"].get("headers").is_none());
}

#[test]
fn handoff_urls_are_validated_like_the_dialog() {
    for (url, case) in [
        ("https://user:pass@dl.example.test/a.zip", "userinfo"),
        ("https://trusted.test@evil.test/a.zip", "@ spoof"),
        ("https://dl.example.test/a b.zip", "space"),
        ("https://dl.example.test/a\\b.zip", "backslash"),
        ("https://dl.example.test/a\u{202e}piz.exe", "bidi override"),
        ("https://dl.example.test/a\u{200b}.zip", "zero-width"),
        ("https://[::1/a.zip", "malformed host"),
    ] {
        expect_rejected_before_view(json!({ "url": url }), case);
    }
    expect_rejected_before_view(
        json!({ "url": URL_A, "pageUrl": "https://user:pw@www.example.test/" }),
        "page URL credentials",
    );

    let event = expect_presented(
        json!({ "url": "https://dl.example.test/a.zip#part", "pageUrl": "https://www.example.test/p#top" }),
        "fragments",
    );
    assert_eq!(event["probeRequest"]["url"], "https://dl.example.test/a.zip", "fragment dropped");
    assert_eq!(event["probeRequest"]["pageUrl"], "https://www.example.test/p");
}

#[test]
fn handoff_declared_metadata_is_validated() {
    for mime in ["zip", "application/", "/zip", "application/zip/x", "appl ication/zip"] {
        expect_rejected_before_view(json!({ "url": URL_A, "mimeType": mime }), mime);
    }
    // Display hints that fail the engine/display rules are omitted, not shown.
    let event = expect_presented(
        json!({
            "url": URL_A,
            "suggestedFileName": "..\\..\\evil.exe",
            "pageTitle": "Release \u{202e}exe.zip"
        }),
        "unsafe hints",
    );
    assert!(event["probeRequest"].get("suggestedFileName").is_none());
    assert!(event["source"].get("pageTitle").is_none());
    for name in ["CON.txt", "a:b.zip", " leading.zip"] {
        let event = expect_presented(
            json!({ "url": URL_A, "suggestedFileName": name }),
            name,
        );
        assert!(event["probeRequest"].get("suggestedFileName").is_none(), "{name}");
    }
}

// ---------------------------------------------------------------------------
// Launch mode
// ---------------------------------------------------------------------------

#[test]
fn launch_mode_recognises_only_the_exact_background_flag() {
    assert!(LaunchMode::from_args(["--background"]).background);
    assert!(LaunchMode::from_args(["--other", "--background"]).background);
    for args in [vec![], vec!["--Background"], vec!["--background=1"], vec!["background"]] {
        assert!(!LaunchMode::from_args(args.clone()).background, "{args:?}");
    }
}

// ---------------------------------------------------------------------------
// Command path (production registration, mock runtime)
// ---------------------------------------------------------------------------

mod commands {
    use super::*;
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
        webview::InvokeRequest,
        App, WebviewWindow, WebviewWindowBuilder,
    };

    fn local_origin() -> &'static str {
        if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        }
    }

    fn invoke(webview: &WebviewWindow<MockRuntime>, command: &str, args: Value) -> Result<Value, Value> {
        get_ipc_response(
            webview,
            InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: local_origin().parse().unwrap(),
                body: InvokeBody::Json(args),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize::<Value>().expect("JSON response"))
    }

    fn app_with(hub: Option<Arc<HandoffHub>>) -> (App<MockRuntime>, WebviewWindow<MockRuntime>, WebviewWindow<MockRuntime>) {
        let builder = super::super::with_commands(mock_builder());
        let builder = match hub {
            Some(hub) => builder.manage(hub),
            None => builder,
        };
        let app = builder.build(mock_context(noop_assets())).unwrap();
        let main = WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let secondary = WebviewWindowBuilder::new(&app, "secondary", Default::default())
            .build()
            .unwrap();
        (app, main, secondary)
    }

    #[test]
    fn handoff_commands_without_hub_are_bridge_unavailable() {
        let (_app, main, _) = app_with(None);
        let ready = invoke(&main, "bridge_handoff_ready", json!({}));
        assert_eq!(ready.err(), Some(Value::String("BridgeUnavailable".into())));
        let settle = invoke(
            &main,
            "bridge_settle_handoff",
            json!({ "requestId": ID_A, "accepted": true, "registration": 1 }),
        );
        assert_eq!(settle.err(), Some(Value::String("BridgeUnavailable".into())));
    }

    #[test]
    fn handoff_command_path_accepts_through_main_and_refuses_other_callers() {
        let f = fixture_with(config(5_000), false);
        let (_app, main, secondary) = app_with(Some(Arc::clone(&f.hub)));

        // Label check in the hub, independent of the ACL (see the generated
        // ACL tests in tests.rs for the capability side).
        let denied = invoke(&secondary, "bridge_handoff_ready", json!({}));
        assert_eq!(denied.err(), Some(Value::String("Forbidden".into())));
        assert!(!f.hub.is_ready());

        assert_eq!(
            invoke(&main, "bridge_handoff_ready", json!({})),
            Ok(json!({ "registration": 1 }))
        );
        assert!(f.hub.is_ready());

        let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
        let event = next_event(&f);
        assert_eq!(event["registration"], 1, "the event names its registration");
        let settle = |id: &str, extra: Value| {
            let mut args = json!({ "requestId": id, "accepted": true });
            if let (Some(args), Some(extra)) = (args.as_object_mut(), extra.as_object()) {
                args.extend(extra.clone());
            }
            args
        };
        let denied = invoke(&secondary, "bridge_settle_handoff", settle(ID_A, json!({ "registration": 1 })));
        assert_eq!(denied.err(), Some(Value::String("Forbidden".into())));
        let wrong = invoke(&main, "bridge_settle_handoff", settle(ID_B, json!({ "registration": 1 })));
        assert_eq!(wrong.err(), Some(Value::String("UnknownHandoff".into())));
        let unbound = invoke(&main, "bridge_settle_handoff", settle(ID_A, json!({})));
        assert_eq!(unbound.err(), Some(Value::String("RegistrationRequired".into())));
        let stale = invoke(&main, "bridge_settle_handoff", settle(ID_A, json!({ "registration": 2 })));
        assert_eq!(stale.err(), Some(Value::String("StaleView".into())));
        assert!(!worker.is_finished());

        let ok = invoke(&main, "bridge_settle_handoff", settle(ID_A, json!({ "registration": 1 })));
        assert_eq!(
            ok,
            Ok(json!({ "requestId": ID_A, "registration": 1, "disposition": "recorded" }))
        );
        assert!(worker.join().unwrap().0);
    }
}
