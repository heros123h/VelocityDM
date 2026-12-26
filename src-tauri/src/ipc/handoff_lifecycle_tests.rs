//! Native Messaging hand-off: the browser answer follows the hub lifecycle
//! up to the moment it is returned.
//!
//! Gate: `cargo test -p velocitydm handoff`.
//!
//! A view's settle is only its answer; the pipe worker commits
//! `accepted: true` after a final check (hub open, same view registration,
//! ticket not revoked, budget left, window visible and not minimized).
//! These tests park the worker at exact points with an in-memory presenter
//! gate (no sleeps to order events): inside `present` (after the event was
//! delivered, before the worker waits for the settle), and inside the final
//! window query. Synthetic local fixtures only; nothing touches a pipe,
//! window, network or disk.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use velocity_nmh::protocol::{parse_request, BridgeRequest};

use super::handoff::{HandoffHub, HubConfig, OpenAddDialogEvent, Presenter};

const ID_A: &str = "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b";
const ID_B: &str = "8d1c3e2a-5b6f-4a7e-8c9d-0e1f2a3b4c5d";
const URL_A: &str = "https://dl.example.test/files/archive.zip";
const URL_B: &str = "https://dl.example.test/files/other.zip";
const FIXTURE_COOKIE: &str = "fixture-session";
const WAIT: Duration = Duration::from_secs(5);
const REQUIRED: Option<&str> = Some("HandoffAuthorizationRequired");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/// Parks the calling thread until the test releases it.
struct Gate {
    entered: Mutex<Sender<()>>,
    release: Mutex<Receiver<()>>,
}

impl Gate {
    fn hold(&self) {
        let _ = self.entered.lock().unwrap().send(());
        // Bounded so a failing test can never hang the suite.
        let _ = self.release.lock().unwrap().recv_timeout(WAIT);
    }
}

struct GatedPresenter {
    events: Mutex<Sender<Value>>,
    displayable: AtomicBool,
    /// Park the worker inside `present`, after the event was delivered.
    hold_present: AtomicBool,
    /// 1-based `can_display` call to park in (0 = none). Call 1 is the
    /// settle's early sample, call 2 the worker's final check.
    hold_display_call: AtomicUsize,
    display_calls: AtomicUsize,
    gate: Gate,
}

impl Presenter for GatedPresenter {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        let value = serde_json::to_value(event).expect("event serializes");
        let _ = self.events.lock().unwrap().send(value);
        if self.hold_present.swap(false, Ordering::SeqCst) {
            self.gate.hold();
        }
        true
    }

    fn can_display(&self) -> bool {
        let call = self.display_calls.fetch_add(1, Ordering::SeqCst) + 1;
        if call == self.hold_display_call.load(Ordering::SeqCst) {
            self.gate.hold();
        }
        // Read after the gate: the window state at the moment of the query.
        self.displayable.load(Ordering::SeqCst)
    }
}

struct Shared(Arc<GatedPresenter>);

impl Presenter for Shared {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        self.0.present(event)
    }
    fn can_display(&self) -> bool {
        self.0.can_display()
    }
}

struct Fixture {
    hub: Arc<HandoffHub>,
    presenter: Arc<GatedPresenter>,
    events: Receiver<Value>,
    entered: Receiver<()>,
    release: Sender<()>,
}

impl Fixture {
    fn new(config: HubConfig) -> Self {
        let (event_tx, event_rx) = mpsc::channel();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let presenter = Arc::new(GatedPresenter {
            events: Mutex::new(event_tx),
            displayable: AtomicBool::new(true),
            hold_present: AtomicBool::new(false),
            hold_display_call: AtomicUsize::new(0),
            display_calls: AtomicUsize::new(0),
            gate: Gate {
                entered: Mutex::new(entered_tx),
                release: Mutex::new(release_rx),
            },
        });
        let hub = Arc::new(HandoffHub::new(config));
        hub.attach(Box::new(Shared(Arc::clone(&presenter))));
        hub.mark_ready("main").expect("main may register");
        Self {
            hub,
            presenter,
            events: event_rx,
            entered: entered_rx,
            release: release_tx,
        }
    }

    fn standard() -> Self {
        Self::new(HubConfig {
            handler_budget: Duration::from_millis(5_000),
            ..HubConfig::production()
        })
    }

    fn send(&self, id: &str, url: &str) -> JoinHandle<bool> {
        let wire = json!({
            "protocolVersion": 1,
            "requestId": id,
            "type": "INTERCEPT_DOWNLOAD",
            "payload": {
                "url": url,
                "cookies": [{
                    "name": "session_id",
                    "value": FIXTURE_COOKIE,
                    "domain": "dl.example.test",
                    "path": "/"
                }]
            },
        });
        let request: BridgeRequest =
            parse_request(&serde_json::to_vec(&wire).unwrap()).expect("crate parser accepts");
        let hub = Arc::clone(&self.hub);
        let worker = thread::spawn(move || hub.handle(request));
        let event = self.events.recv_timeout(WAIT).expect("the main view receives the hand-off");
        assert_eq!(event["requestId"], id);
        assert_eq!(event["authorization"], "browser_session");
        worker
    }

    fn wait_parked(&self, case: &str) {
        self.entered
            .recv_timeout(WAIT)
            .unwrap_or_else(|_| panic!("{case}: worker must reach the gate"));
    }

    fn unpark(&self) {
        self.release.send(()).expect("gate is waiting");
    }

    fn probe(&self, id: &str, url: &str) -> Result<(), &'static str> {
        let target = reqwest::Url::parse(url).unwrap();
        self.hub.session_for_probe("main", id, &target).map(|_| ())
    }

    fn display_calls(&self) -> usize {
        self.presenter.display_calls.load(Ordering::SeqCst)
    }
}

#[derive(Clone, Copy, Debug)]
enum Loss {
    Shutdown,
    ViewDestroyed,
    ViewReplaced,
}

const LOSSES: [Loss; 3] = [Loss::Shutdown, Loss::ViewDestroyed, Loss::ViewReplaced];

impl Loss {
    fn apply(self, hub: &HandoffHub) {
        match self {
            Loss::Shutdown => hub.close(),
            Loss::ViewDestroyed => hub.mark_unready(),
            Loss::ViewReplaced => hub.mark_ready("main").expect("reload registers"),
        }
    }

    /// What a repeated settle of the lost hand-off reports.
    fn resettle(self) -> Result<(), &'static str> {
        match self {
            Loss::Shutdown => Err("BridgeUnavailable"),
            Loss::ViewDestroyed | Loss::ViewReplaced => Err("HandoffSettled"),
        }
    }
}

// ---------------------------------------------------------------------------
// Settle, then lifecycle loss before the worker resumes
// ---------------------------------------------------------------------------

#[test]
fn handoff_settle_then_lifecycle_loss_before_worker_resumes_fails_open() {
    for loss in LOSSES {
        let case = format!("{loss:?}");
        let f = Fixture::standard();
        f.presenter.hold_present.store(true, Ordering::SeqCst);
        let worker = f.send(ID_A, URL_A);
        // The event is delivered; the worker has not started waiting yet.
        f.wait_parked(&case);

        assert_eq!(f.hub.settle("main", ID_A, true), Ok(()), "{case}: view accepted");
        loss.apply(&f.hub);
        f.unpark();

        assert!(!worker.join().unwrap(), "{case}: browser keeps its download");
        assert_eq!(f.hub.ticket_count(), 0, "{case}: authorization dropped");
        assert_eq!(f.probe(ID_A, URL_A).err(), if matches!(loss, Loss::Shutdown) { Some("BridgeUnavailable") } else { REQUIRED }, "{case}");
        assert_eq!(f.display_calls(), 1, "{case}: only the settle's early sample");
        assert_eq!(f.hub.settle("main", ID_A, true), loss.resettle(), "{case}");
    }
}

// ---------------------------------------------------------------------------
// Accepted (ticket usable) but not yet returned to the browser
// ---------------------------------------------------------------------------

#[test]
fn handoff_accepted_unreturned_ticket_is_revoked_by_lifecycle_loss_during_final_check() {
    for loss in LOSSES {
        let case = format!("{loss:?}");
        let f = Fixture::standard();
        f.presenter.hold_display_call.store(2, Ordering::SeqCst);
        let worker = f.send(ID_A, URL_A);

        assert_eq!(f.hub.settle("main", ID_A, true), Ok(()), "{case}");
        // Parked in the worker's final window query: accepted, not returned.
        f.wait_parked(&case);
        assert!(!worker.is_finished(), "{case}: no answer before the final check");
        assert_eq!(f.probe(ID_A, URL_A), Ok(()), "{case}: accepted ticket in flight");

        // The lifecycle change completes while the worker is inside the
        // UI-thread query: the hub lock is not held across it.
        let hub = Arc::clone(&f.hub);
        let (done_tx, done_rx) = mpsc::channel();
        thread::spawn(move || {
            loss.apply(&hub);
            let _ = done_tx.send(());
        });
        done_rx
            .recv_timeout(WAIT)
            .unwrap_or_else(|_| panic!("{case}: lifecycle must not wait for the window query"));
        f.unpark();

        assert!(!worker.join().unwrap(), "{case}: accepted must not survive the loss");
        assert_eq!(f.hub.ticket_count(), 0, "{case}: ticket revoked");
        assert_eq!(f.probe(ID_A, URL_A).err(), if matches!(loss, Loss::Shutdown) { Some("BridgeUnavailable") } else { REQUIRED }, "{case}");
        assert_eq!(f.hub.settle("main", ID_A, true), loss.resettle(), "{case}");
    }
}

#[test]
fn handoff_window_hidden_after_settle_sample_fails_open_and_revokes_ticket() {
    // The settle's early sample saw a visible window; it was hidden or
    // minimized before the worker answered.
    let f = Fixture::standard();
    f.presenter.hold_display_call.store(2, Ordering::SeqCst);
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    f.wait_parked("hidden");
    f.presenter.displayable.store(false, Ordering::SeqCst);
    f.unpark();

    assert!(!worker.join().unwrap(), "a dialog that can't be seen is not acceptance");
    assert_eq!(f.hub.ticket_count(), 0);
    assert_eq!(f.probe(ID_A, URL_A).err(), REQUIRED);
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"));

    // Same registration, window back: the next hand-off is unaffected.
    f.presenter.displayable.store(true, Ordering::SeqCst);
    let worker = f.send(ID_B, URL_B);
    assert_eq!(f.hub.settle("main", ID_B, true), Ok(()));
    assert!(worker.join().unwrap());
    assert_eq!(f.probe(ID_B, URL_B), Ok(()));
}

#[test]
fn handoff_ticket_consumed_before_final_answer_is_not_a_revocation() {
    let f = Fixture::standard();
    f.presenter.hold_display_call.store(2, Ordering::SeqCst);
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    f.wait_parked("consumed");
    let target = reqwest::Url::parse(URL_A).unwrap();
    f.hub
        .claim_session("main", ID_A, &target)
        .expect("accepted ticket can be claimed")
        .commit();
    f.unpark();

    assert!(worker.join().unwrap(), "the dialog's create used it: still accepted");
    assert_eq!(f.hub.ticket_count(), 0, "consumed once");
    assert_eq!(f.probe(ID_A, URL_A).err(), REQUIRED);
}

#[test]
fn handoff_budget_exhausted_during_final_check_fails_open() {
    let budget = Duration::from_millis(800);
    let f = Fixture::new(HubConfig {
        handler_budget: budget,
        ..HubConfig::production()
    });
    f.presenter.hold_display_call.store(2, Ordering::SeqCst);
    let started = Instant::now();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    f.wait_parked("budget");
    // Release only once the budget is certainly spent.
    thread::sleep((started + budget + Duration::from_millis(100)).saturating_duration_since(Instant::now()));
    f.unpark();

    assert!(!worker.join().unwrap(), "no acceptance after the handler budget");
    assert_eq!(f.hub.ticket_count(), 0);
}
