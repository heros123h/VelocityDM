//! Hand-off presentation order (QA-02 latency work) without weakening the
//! acceptance contract.
//!
//! Gate: `cargo test -p velocitydm handoff_presenter`.
//!
//! The production [`present_in`] runs against an in-memory window double that
//! records every operation (and the emitted event) in order. Nothing touches
//! a real window, a pipe, the network or the disk. The hub-level cases attach
//! a presenter built on the same `present_in` and check that, on every path,
//! the browser outcome is `accepted` only after the matching settle while
//! the window is displayable, and fails open otherwise. No timing
//! thresholds: only order and outcomes are asserted.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde_json::{json, Value};
use velocity_nmh::protocol::{parse_request, BridgeRequest};

use super::handoff::{
    present_in, window_path, HandoffHub, HubConfig, MainWindow, OpenAddDialogEvent, Presenter,
    WindowPath,
};

const ID_A: &str = "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b";
const ID_B: &str = "8d1c3e2a-5b6f-4a7e-8c9d-0e1f2a3b4c5d";
const URL_A: &str = "https://dl.example.test/files/archive.zip";
const URL_B: &str = "https://dl.example.test/files/other.zip";
const SECRET: &str = "s3cr3t-cookie-value";
const WAIT: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------------------
// Window double
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct WindowState {
    visible: Option<bool>,
    minimized: Option<bool>,
    /// `show()` is accepted by the platform.
    show_ok: bool,
    /// `show()` / `unminimize()` actually change the state (a platform that
    /// silently ignores them keeps the window undisplayable).
    effective: bool,
}

impl WindowState {
    const READY: Self = Self {
        visible: Some(true),
        minimized: Some(false),
        show_ok: true,
        effective: true,
    };
    const HIDDEN: Self = Self {
        visible: Some(false),
        minimized: Some(false),
        ..Self::READY
    };
    const MINIMIZED: Self = Self {
        visible: Some(true),
        minimized: Some(true),
        ..Self::READY
    };
}

struct FakeWindow {
    state: Mutex<WindowState>,
    log: Mutex<Vec<&'static str>>,
}

impl FakeWindow {
    fn new(state: WindowState) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(state),
            log: Mutex::new(Vec::new()),
        })
    }
    fn record(&self, op: &'static str) {
        self.log.lock().unwrap().push(op);
    }
    fn ops(&self) -> Vec<&'static str> {
        self.log.lock().unwrap().clone()
    }
    fn set(&self, update: impl FnOnce(&mut WindowState)) {
        update(&mut self.state.lock().unwrap());
    }
    fn displayable(&self) -> bool {
        let state = *self.state.lock().unwrap();
        state.visible.unwrap_or(false) && !state.minimized.unwrap_or(true)
    }
}

impl MainWindow for FakeWindow {
    fn is_visible(&self) -> Option<bool> {
        self.record("is_visible");
        self.state.lock().unwrap().visible
    }
    fn is_minimized(&self) -> Option<bool> {
        self.record("is_minimized");
        self.state.lock().unwrap().minimized
    }
    fn show(&self) -> bool {
        self.record("show");
        let mut state = self.state.lock().unwrap();
        if state.show_ok && state.effective {
            state.visible = Some(true);
        }
        state.show_ok
    }
    fn unminimize(&self) {
        self.record("unminimize");
        let mut state = self.state.lock().unwrap();
        if state.effective {
            state.minimized = Some(false);
        }
    }
    fn set_focus(&self) {
        self.record("set_focus");
    }
}

fn run(state: WindowState, emit_ok: bool) -> (bool, Vec<&'static str>) {
    let window = FakeWindow::new(state);
    let presented = present_in(&*window, || {
        window.record("emit");
        emit_ok
    });
    (presented, window.ops())
}

// ---------------------------------------------------------------------------
// Path selection and operation order
// ---------------------------------------------------------------------------

#[test]
fn handoff_presenter_only_known_visible_unminimized_window_is_warm() {
    assert_eq!(window_path(Some(true), Some(false)), WindowPath::Warm);
    for (visible, minimized) in [
        (Some(false), Some(false)),
        (Some(true), Some(true)),
        (Some(false), Some(true)),
        (None, Some(false)),
        (Some(true), None),
        (None, None),
    ] {
        assert_eq!(
            window_path(visible, minimized),
            WindowPath::Restore,
            "{visible:?}/{minimized:?}: unknown or undisplayable → full restore"
        );
    }
}

#[test]
fn handoff_presenter_ready_window_emits_before_one_deferred_focus() {
    let (presented, ops) = run(WindowState::READY, true);
    assert!(presented);
    assert_eq!(
        ops,
        ["is_visible", "is_minimized", "emit", "set_focus"],
        "no show/restore in front of the event; focus requested once, after it"
    );
}

#[test]
fn handoff_presenter_ready_window_failed_emit_does_not_focus() {
    let (presented, ops) = run(WindowState::READY, false);
    assert!(!presented, "no event → no main view → fail open");
    assert_eq!(ops, ["is_visible", "is_minimized", "emit"], "nothing to bring forward");
}

#[test]
fn handoff_presenter_hidden_window_restores_before_emitting() {
    let (presented, ops) = run(WindowState::HIDDEN, true);
    assert!(presented);
    assert_eq!(ops, ["is_visible", "show", "unminimize", "set_focus", "emit"]);
}

#[test]
fn handoff_presenter_minimized_window_restores_before_emitting() {
    let (presented, ops) = run(WindowState::MINIMIZED, true);
    assert!(presented);
    assert_eq!(
        ops,
        ["is_visible", "is_minimized", "show", "unminimize", "set_focus", "emit"]
    );
}

#[test]
fn handoff_presenter_unknown_state_restores_before_emitting() {
    for (state, case) in [
        (
            WindowState {
                visible: None,
                ..WindowState::READY
            },
            "visibility unreadable",
        ),
        (
            WindowState {
                minimized: None,
                ..WindowState::READY
            },
            "minimized state unreadable",
        ),
    ] {
        let (presented, ops) = run(state, true);
        assert!(presented, "{case}");
        let tail = &ops[ops.len() - 4..];
        assert_eq!(tail, ["show", "unminimize", "set_focus", "emit"], "{case}");
    }
}

#[test]
fn handoff_presenter_rejected_show_never_emits() {
    let (presented, ops) = run(
        WindowState {
            show_ok: false,
            ..WindowState::HIDDEN
        },
        true,
    );
    assert!(!presented);
    assert_eq!(ops, ["is_visible", "show"], "no restore, no focus, no event");
}

// ---------------------------------------------------------------------------
// Hub with a presenter on `present_in`: acceptance contract per path
// ---------------------------------------------------------------------------

struct WindowPresenter {
    window: Arc<FakeWindow>,
    events: Mutex<Sender<Value>>,
    emit_ok: Arc<AtomicBool>,
}

impl Presenter for WindowPresenter {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        present_in(&*self.window, || {
            self.window.record("emit");
            if !self.emit_ok.load(Ordering::SeqCst) {
                return false;
            }
            let value = serde_json::to_value(event).expect("event serializes");
            let _ = self.events.lock().unwrap().send(value);
            true
        })
    }

    fn can_display(&self) -> bool {
        self.window.displayable()
    }
}

struct Fixture {
    hub: Arc<HandoffHub>,
    window: Arc<FakeWindow>,
    events: Receiver<Value>,
    emit_ok: Arc<AtomicBool>,
}

fn fixture(state: WindowState) -> Fixture {
    let (tx, rx) = mpsc::channel();
    let window = FakeWindow::new(state);
    let emit_ok = Arc::new(AtomicBool::new(true));
    let hub = Arc::new(HandoffHub::new(HubConfig {
        handler_budget: Duration::from_millis(3_000),
        ..HubConfig::production()
    }));
    hub.attach(Box::new(WindowPresenter {
        window: Arc::clone(&window),
        events: Mutex::new(tx),
        emit_ok: Arc::clone(&emit_ok),
    }));
    hub.mark_ready("main").expect("main may register");
    Fixture {
        hub,
        window,
        events: rx,
        emit_ok,
    }
}

fn download(id: &str, payload: Value) -> BridgeRequest {
    let wire = json!({
        "protocolVersion": 1,
        "requestId": id,
        "type": "INTERCEPT_DOWNLOAD",
        "payload": payload,
    });
    parse_request(&serde_json::to_vec(&wire).unwrap()).expect("fixture must pass the crate parser")
}

fn with_session(url: &str) -> Value {
    json!({
        "url": url,
        "cookies": [{ "name": "session_id", "value": SECRET, "domain": "dl.example.test", "path": "/" }]
    })
}

fn spawn_handle(hub: &Arc<HandoffHub>, request: BridgeRequest) -> JoinHandle<bool> {
    let hub = Arc::clone(hub);
    thread::spawn(move || hub.handle(request))
}

fn next_event(f: &Fixture) -> Value {
    f.events
        .recv_timeout(WAIT)
        .expect("the main view must receive the hand-off event")
}

fn assert_waiting(worker: &JoinHandle<bool>, case: &str) {
    // Order, not timing: the worker can only finish through a settle, a
    // decline or the (3 s) budget, none of which has happened yet.
    thread::sleep(Duration::from_millis(50));
    assert!(!worker.is_finished(), "{case}: presenting is never acceptance");
}

#[test]
fn handoff_presenter_ready_window_accepts_only_after_matching_settle() {
    let f = fixture(WindowState::READY);
    let target = reqwest::Url::parse(URL_A).unwrap();
    let worker = spawn_handle(&f.hub, download(ID_A, with_session(URL_A)));
    let event = next_event(&f);
    assert_eq!(event["requestId"], ID_A);
    assert_eq!(event["probeRequest"]["url"], URL_A);
    assert_eq!(event["authorization"], "browser_session");
    assert!(!event.to_string().contains(SECRET), "event carries no cookie data");
    assert_waiting(&worker, "warm");
    assert_eq!(
        f.hub.session_for_probe("main", ID_A, &target).err(),
        Some("HandoffAuthorizationRequired"),
        "warm path: ticket unusable before acceptance"
    );
    assert_eq!(f.hub.settle("main", ID_B, true), Err("UnknownHandoff"));
    assert!(!worker.is_finished(), "another ID never accepts");

    f.hub.settle("main", ID_A, true).expect("matching settle");
    assert!(worker.join().unwrap(), "accepted after the exact ID settled");
    assert!(f.hub.session_for_probe("main", ID_A, &target).is_ok());
    let ops = f.window.ops();
    assert!(!ops.contains(&"show") && !ops.contains(&"unminimize"), "{ops:?}");
    assert_eq!(&ops[ops.len() - 2..], ["emit", "set_focus"]);
}

#[test]
fn handoff_presenter_ready_window_hidden_before_settle_fails_open() {
    for (hide, case) in [
        (
            (|s: &mut WindowState| s.visible = Some(false)) as fn(&mut WindowState),
            "hidden",
        ),
        (|s: &mut WindowState| s.minimized = Some(true), "minimized"),
    ] {
        let f = fixture(WindowState::READY);
        let worker = spawn_handle(&f.hub, download(ID_A, with_session(URL_A)));
        next_event(&f);
        f.window.set(hide);
        assert_eq!(f.hub.settle("main", ID_A, true), Err("ViewUnavailable"), "{case}");
        assert!(!worker.join().unwrap(), "{case}: browser keeps its download");
        assert_eq!(f.hub.ticket_count(), 0, "{case}: authorization dropped");
    }
}

#[test]
fn handoff_presenter_hidden_window_is_restored_then_accepts_after_settle() {
    for state in [WindowState::HIDDEN, WindowState::MINIMIZED] {
        let f = fixture(state);
        let worker = spawn_handle(&f.hub, download(ID_A, json!({ "url": URL_A })));
        next_event(&f);
        assert!(f.window.displayable(), "restored before the event");
        assert_waiting(&worker, "restore");
        f.hub.settle("main", ID_A, true).expect("matching settle");
        assert!(worker.join().unwrap());
        let ops = f.window.ops();
        let emit = ops.iter().position(|op| *op == "emit").unwrap();
        let show = ops.iter().position(|op| *op == "show").unwrap();
        assert!(show < emit, "show before the event: {ops:?}");
    }
}

#[test]
fn handoff_presenter_window_that_stays_hidden_is_never_accepted() {
    // The platform ignores show/restore: the event is delivered, but the
    // dialog can't be seen, so the view's acceptance is refused.
    let f = fixture(WindowState {
        effective: false,
        ..WindowState::HIDDEN
    });
    let worker = spawn_handle(&f.hub, download(ID_A, with_session(URL_A)));
    next_event(&f);
    assert_eq!(f.hub.settle("main", ID_A, true), Err("ViewUnavailable"));
    assert!(!worker.join().unwrap());
    assert_eq!(f.hub.ticket_count(), 0);
}

#[test]
fn handoff_presenter_rejected_presentation_fails_open_without_event() {
    // Show refused (hidden window) and emit refused (ready window).
    for (state, emit_ok, case) in [
        (
            WindowState {
                show_ok: false,
                ..WindowState::HIDDEN
            },
            true,
            "show refused",
        ),
        (WindowState::READY, false, "emit refused"),
    ] {
        let f = fixture(state);
        f.emit_ok.store(emit_ok, Ordering::SeqCst);
        let accepted = spawn_handle(&f.hub, download(ID_A, with_session(URL_A)))
            .join()
            .unwrap();
        assert!(!accepted, "{case}: fail open");
        assert!(f.events.try_recv().is_err(), "{case}: no event delivered");
        assert_eq!(f.hub.ticket_count(), 0, "{case}: no authorization kept");
        assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"), "{case}");
        let ops = f.window.ops();
        assert!(!ops.contains(&"set_focus"), "{case}: no focus without a dialog: {ops:?}");
    }
}

#[test]
fn handoff_presenter_ready_window_decline_fails_open() {
    let f = fixture(WindowState::READY);
    let worker = spawn_handle(&f.hub, download(ID_A, with_session(URL_A)));
    next_event(&f);
    f.hub.settle("main", ID_A, false).expect("decline recorded");
    assert!(!worker.join().unwrap());
    assert_eq!(f.hub.ticket_count(), 0);
    // A second hand-off on the same warm window still works normally.
    let worker = spawn_handle(&f.hub, download(ID_B, json!({ "url": URL_B })));
    next_event(&f);
    f.hub.settle("main", ID_B, true).unwrap();
    assert!(worker.join().unwrap());
}
