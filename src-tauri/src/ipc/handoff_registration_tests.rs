//! Registration binding (candidate-10) through the production command path.
//!
//! Gate: `cargo test -p velocitydm handoff_registration`.
//!
//! What runs for real: the production command registration
//! (`with_commands`) on a mock Tauri runtime, `bridge_handoff_ready` /
//! `bridge_settle_handoff` invoked from the local `main` webview (and a
//! `secondary` one), and the production [`HandoffHub`] answering browser
//! requests parsed by the production `velocity_nmh::protocol::parse_request`.
//! The emitted event is the hub's real serialized payload.
//!
//! What is simulated: the page (direct command calls; a "reload" is a second
//! `bridge_handoff_ready` from `main`, which is what the reloaded page's
//! client sends), the window (an in-memory presenter, always displayable,
//! optionally gated to hold a presentation between admission and the emit)
//! and the browser (the hub's return value is its `accepted`). Nothing
//! touches a pipe, a window, the network or the disk. This is NOT runtime
//! proof of the shipped app or of the webview's event delivery order.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    App, WebviewWindow, WebviewWindowBuilder,
};
use velocity_nmh::protocol::parse_request;

use super::handoff::{HandoffHub, HubConfig, OpenAddDialogEvent, Presenter};

const ID_A: &str = "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b";
const ID_B: &str = "8d1c3e2a-5b6f-4a7e-8c9d-0e1f2a3b4c5d";
const ID_C: &str = "c0ffee00-1234-4abc-9def-0123456789ab";
const URL_A: &str = "https://dl.example.test/files/a.zip";
const URL_B: &str = "https://dl.example.test/files/b.zip";
const URL_C: &str = "https://dl.example.test/files/c.zip";
const WAIT: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/// Records every emitted event. While `gated`, a presentation first reports
/// that it started and then waits for the test's release, so the test can
/// act between the hub's admission and the emit.
struct GatedPresenter {
    events: Mutex<Sender<Value>>,
    gated: AtomicBool,
    entered: Mutex<Sender<()>>,
    release: Mutex<Receiver<()>>,
}

impl Presenter for GatedPresenter {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        if self.gated.load(Ordering::SeqCst) {
            let _ = self.entered.lock().unwrap().send(());
            let _ = self.release.lock().unwrap().recv_timeout(WAIT);
        }
        let value = serde_json::to_value(event).expect("event serializes");
        assert_eq!(value["registration"], event.registration());
        let _ = self.events.lock().unwrap().send(value);
        true
    }

    fn can_display(&self) -> bool {
        true
    }
}

struct SharedPresenter(Arc<GatedPresenter>);

impl Presenter for SharedPresenter {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        self.0.present(event)
    }
    fn can_display(&self) -> bool {
        self.0.can_display()
    }
}

struct Harness {
    _app: App<MockRuntime>,
    main: WebviewWindow<MockRuntime>,
    secondary: WebviewWindow<MockRuntime>,
    hub: Arc<HandoffHub>,
    presenter: Arc<GatedPresenter>,
    events: Receiver<Value>,
    entered: Receiver<()>,
    release: Sender<()>,
}

impl Harness {
    /// A hub with no registered view yet (the page has not loaded).
    fn open() -> Self {
        let hub = Arc::new(HandoffHub::new(HubConfig {
            handler_budget: Duration::from_millis(5_000),
            ..HubConfig::production()
        }));
        let (events_tx, events) = mpsc::channel();
        let (entered_tx, entered) = mpsc::channel();
        let (release, release_rx) = mpsc::channel();
        let presenter = Arc::new(GatedPresenter {
            events: Mutex::new(events_tx),
            gated: AtomicBool::new(false),
            entered: Mutex::new(entered_tx),
            release: Mutex::new(release_rx),
        });
        hub.attach(Box::new(SharedPresenter(Arc::clone(&presenter))));
        let app = super::with_commands(mock_builder())
            .manage(Arc::clone(&hub))
            .build(mock_context(noop_assets()))
            .expect("mock app builds");
        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("main webview");
        let secondary = WebviewWindowBuilder::new(&app, "secondary", Default::default())
            .build()
            .expect("secondary webview");
        Self {
            _app: app,
            main,
            secondary,
            hub,
            presenter,
            events,
            entered,
            release,
        }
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

    /// `bridge_handoff_ready` from `main` (page load or reload).
    fn ready(&self) -> Result<Value, Value> {
        self.invoke(&self.main, "bridge_handoff_ready", json!({}))
    }

    /// `bridge_settle_handoff` from `main` with an explicit registration.
    fn settle(&self, id: &str, accepted: bool, registration: Value) -> Result<Value, Value> {
        self.invoke(
            &self.main,
            "bridge_settle_handoff",
            json!({ "requestId": id, "accepted": accepted, "registration": registration }),
        )
    }

    /// Browser side: one hand-off on a worker thread (the browser's answer).
    fn send(&self, id: &str, url: &str) -> JoinHandle<bool> {
        let wire = json!({
            "protocolVersion": 1,
            "requestId": id,
            "type": "INTERCEPT_DOWNLOAD",
            "payload": { "url": url },
        });
        let request = parse_request(&serde_json::to_vec(&wire).unwrap()).expect("crate parser accepts");
        let hub = Arc::clone(&self.hub);
        thread::spawn(move || hub.handle(request))
    }

    fn next_event(&self) -> Value {
        self.events
            .recv_timeout(WAIT)
            .expect("the main view receives the hand-off event")
    }
}

fn registration(value: u64) -> Result<Value, Value> {
    Ok(json!({ "registration": value }))
}

fn receipt(id: &str, registration: u64, disposition: &str) -> Result<Value, Value> {
    Ok(json!({ "requestId": id, "registration": registration, "disposition": disposition }))
}

fn code(code: &str) -> Result<Value, Value> {
    Err(Value::String(code.into()))
}

// ---------------------------------------------------------------------------
// Ready reply
// ---------------------------------------------------------------------------

#[test]
fn handoff_registration_ready_names_a_fresh_registration_for_main_only() {
    let h = Harness::open();
    assert_eq!(
        h.invoke(&h.secondary, "bridge_handoff_ready", json!({})),
        code("Forbidden")
    );
    assert!(!h.hub.is_ready(), "a refused caller registers nothing");

    let first = h.ready();
    assert_eq!(first, registration(1));
    assert!(first.unwrap()["registration"].is_u64(), "an exact JSON integer");
    assert_eq!(h.ready(), registration(2), "a reload gets a new registration");
    assert_eq!(h.ready(), registration(3));
    assert_eq!(
        h.invoke(&h.secondary, "bridge_handoff_ready", json!({})),
        code("Forbidden")
    );
    assert_eq!(h.ready(), registration(4), "refusals never consume a registration");
}

// ---------------------------------------------------------------------------
// Reload with a delayed event
// ---------------------------------------------------------------------------

#[test]
fn handoff_registration_reload_after_emit_refuses_the_delayed_event_everywhere() {
    let h = Harness::open();
    assert_eq!(h.ready(), registration(1));

    // Admitted and emitted under 1; the page reloads before acting on it.
    let worker_a = h.send(ID_A, URL_A);
    let event_a = h.next_event();
    assert_eq!(event_a["requestId"], ID_A);
    assert_eq!(event_a["registration"], 1);
    assert_eq!(h.ready(), registration(2), "reload");
    assert!(!worker_a.join().unwrap(), "the reload revoked A: the browser keeps its download");

    // Whatever registration the delayed event is answered with, nothing is
    // accepted, declined or confirmed across registrations.
    assert_eq!(h.settle(ID_A, true, json!(1)), code("StaleView"), "old page's registration");
    assert_eq!(h.settle(ID_A, true, json!(2)), code("StaleView"), "not A's own registration");
    assert_eq!(h.settle(ID_A, false, json!(1)), code("StaleView"));
    assert_eq!(h.settle(ID_A, false, json!(2)), code("StaleView"));

    // The reloaded page works normally under its own registration.
    let worker_b = h.send(ID_B, URL_B);
    let event_b = h.next_event();
    assert_eq!(event_b["registration"], 2);
    assert_eq!(h.settle(ID_B, true, json!(1)), code("StaleView"), "never under the old one");
    assert_eq!(h.settle(ID_B, true, json!(2)), receipt(ID_B, 2, "recorded"));
    assert!(worker_b.join().unwrap(), "the browser is told accepted");
}

#[test]
fn handoff_registration_reload_between_admission_and_emit_binds_the_event_to_the_old_registration() {
    let h = Harness::open();
    assert_eq!(h.ready(), registration(1));
    h.presenter.gated.store(true, Ordering::SeqCst);

    // Admitted under 1; held between admission and the emit.
    let worker = h.send(ID_A, URL_A);
    h.entered.recv_timeout(WAIT).expect("presentation started");
    assert_eq!(h.ready(), registration(2), "reload while the event is not emitted yet");
    h.presenter.gated.store(false, Ordering::SeqCst);
    h.release.send(()).unwrap();

    let event = h.next_event();
    assert_eq!(
        event["registration"], 1,
        "the event names the registration it was admitted under, not the page now behind main"
    );
    assert!(!worker.join().unwrap(), "fail open");
    assert_eq!(h.settle(ID_A, true, json!(2)), code("StaleView"));
    assert_eq!(h.settle(ID_A, true, json!(1)), code("StaleView"));
}

#[test]
fn handoff_registration_pre_ready_handoff_binds_to_the_registration_that_arrives() {
    let h = Harness::open();
    // The page has not registered yet: the worker waits within its budget.
    let worker = h.send(ID_A, URL_A);
    assert!(
        h.events.recv_timeout(Duration::from_millis(100)).is_err(),
        "nothing is emitted before a view registered"
    );
    assert_eq!(h.ready(), registration(1));
    let event = h.next_event();
    assert_eq!(event["registration"], 1);
    assert_eq!(h.settle(ID_A, true, json!(1)), receipt(ID_A, 1, "recorded"));
    assert!(worker.join().unwrap());

    // The view goes away and comes back (destroyed + new page): a hand-off
    // waiting meanwhile is bound to the new registration only.
    h.hub.mark_unready();
    let worker = h.send(ID_B, URL_B);
    assert_eq!(h.ready(), registration(2));
    let event = h.next_event();
    assert_eq!(event["registration"], 2);
    assert_eq!(h.settle(ID_B, true, json!(1)), code("StaleView"));
    assert_eq!(h.settle(ID_B, true, json!(2)), receipt(ID_B, 2, "recorded"));
    assert!(worker.join().unwrap());
}

// ---------------------------------------------------------------------------
// Settle contract
// ---------------------------------------------------------------------------

#[test]
fn handoff_registration_settle_requires_the_exact_current_registration() {
    let h = Harness::open();
    assert_eq!(h.ready(), registration(1));
    assert_eq!(h.ready(), registration(2));
    let worker = h.send(ID_A, URL_A);
    assert_eq!(h.next_event()["registration"], 2);

    let unbound = h.invoke(
        &h.main,
        "bridge_settle_handoff",
        json!({ "requestId": ID_A, "accepted": true }),
    );
    assert_eq!(unbound, code("RegistrationRequired"));
    assert_eq!(h.settle(ID_A, true, Value::Null), code("RegistrationRequired"));
    assert_eq!(h.settle(ID_A, true, json!(0)), code("StaleView"), "0 is never issued");
    assert_eq!(h.settle(ID_A, true, json!(1)), code("StaleView"), "superseded");
    assert_eq!(h.settle(ID_A, true, json!(3)), code("StaleView"), "not issued yet");
    for malformed in [json!("2"), json!(2.5), json!(-2)] {
        assert!(h.settle(ID_A, true, malformed.clone()).is_err(), "{malformed}");
    }
    assert!(!worker.is_finished(), "refused settles changed nothing: A still pending");

    assert_eq!(
        h.invoke(
            &h.secondary,
            "bridge_settle_handoff",
            json!({ "requestId": ID_A, "accepted": true, "registration": 2 }),
        ),
        code("Forbidden")
    );
    assert_eq!(h.settle(ID_A, true, json!(2)), receipt(ID_A, 2, "recorded"));
    assert!(worker.join().unwrap());
}

#[test]
fn handoff_registration_decline_receipts_are_final_only_in_the_current_registration() {
    let h = Harness::open();
    assert_eq!(h.ready(), registration(1));

    // A declined while pending: final.
    let worker = h.send(ID_A, URL_A);
    h.next_event();
    assert_eq!(h.settle(ID_A, false, json!(1)), receipt(ID_A, 1, "final"));
    assert!(!worker.join().unwrap());
    assert_eq!(h.settle(ID_A, false, json!(1)), receipt(ID_A, 1, "final"), "repeat confirmed");

    // B accepted and committed, then the dialog is closed: final, no change.
    let worker = h.send(ID_B, URL_B);
    h.next_event();
    assert_eq!(h.settle(ID_B, true, json!(1)), receipt(ID_B, 1, "recorded"));
    assert!(worker.join().unwrap());
    assert_eq!(h.settle(ID_B, false, json!(1)), receipt(ID_B, 1, "final"));

    // Never delivered in this registration: no live acceptance exists.
    assert_eq!(h.settle(ID_C, false, json!(1)), receipt(ID_C, 1, "final"));
    assert_eq!(h.settle(ID_C, true, json!(1)), code("UnknownHandoff"));

    // After a reload, B (an entry of 1) is neither declined nor confirmed by 2.
    assert_eq!(h.ready(), registration(2));
    assert_eq!(h.settle(ID_B, false, json!(2)), code("StaleView"));
    assert_eq!(h.settle(ID_B, false, json!(1)), code("StaleView"));
}

#[test]
fn handoff_registration_stale_settle_never_mutates_the_current_entry() {
    let h = Harness::open();
    assert_eq!(h.ready(), registration(1));
    assert_eq!(h.ready(), registration(2));
    let worker = h.send(ID_C, URL_C);
    assert_eq!(h.next_event()["registration"], 2);

    // An old page's decline for the same requestId must not withdraw it.
    assert_eq!(h.settle(ID_C, false, json!(1)), code("StaleView"));
    assert!(!worker.is_finished(), "still pending");
    assert_eq!(h.settle(ID_C, true, json!(2)), receipt(ID_C, 2, "recorded"));
    assert!(worker.join().unwrap());
}
