//! Native Messaging hand-off: the positive browser answer is linearized by
//! one serialized UI-thread commit operation (candidate-05 follow-up P1).
//!
//! Gate: `cargo test -p velocitydm handoff`.
//!
//! The presenter double queues each commit operation instead of running it,
//! and the test thread plays the UI thread: it changes the window state and
//! then "pumps" the queued operation, which takes its single window sample at
//! that moment. This orders "prior sample -> window change -> linearization"
//! deterministically (no sleeps decide the order). Synthetic local fixtures
//! only; nothing touches a pipe, window, network or disk.
//!
//! Terms used below:
//! * prior sample: any window read before the commit operation runs (the
//!   settle's early refusal, or a stale read like the one the worker used
//!   to take without the lock). A change after it must still fail open.
//! * linearization: the commit operation's own sample + checks + commit,
//!   one uninterrupted step on the UI thread under the hub lock.
//! * post-linearization loss: a change after that step. The browser answer
//!   stays `accepted: true`; the reply leaving the process afterwards is
//!   not (and cannot be) atomic with the commit.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use velocity_nmh::protocol::{parse_request, BridgeRequest};

use super::handoff::{HandoffHub, HubConfig, OpenAddDialogEvent, Presenter, UiCommit};

const ID_A: &str = "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b";
const ID_B: &str = "8d1c3e2a-5b6f-4a7e-8c9d-0e1f2a3b4c5d";
const URL_A: &str = "https://dl.example.test/files/archive.zip";
const URL_B: &str = "https://dl.example.test/files/other.zip";
const WAIT: Duration = Duration::from_secs(5);
const REQUIRED: Option<&str> = Some("HandoffAuthorizationRequired");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

struct QueuedUi {
    events: Mutex<Sender<Value>>,
    /// The window state right now (visible and not minimized).
    displayable: AtomicBool,
    /// `false`: the UI queue refuses the task (event loop gone).
    dispatch_ok: AtomicBool,
    /// Calls of `can_display` (prior samples, never the definitive one).
    prior_samples: AtomicUsize,
    queue: Mutex<Sender<UiCommit>>,
}

impl Presenter for QueuedUi {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        let value = serde_json::to_value(event).expect("event serializes");
        let _ = self.events.lock().unwrap().send(value);
        true
    }

    fn can_display(&self) -> bool {
        self.prior_samples.fetch_add(1, Ordering::SeqCst);
        self.displayable.load(Ordering::SeqCst)
    }

    fn linearize(&self, commit: UiCommit) -> bool {
        if !self.dispatch_ok.load(Ordering::SeqCst) {
            return false;
        }
        self.queue.lock().unwrap().send(commit).is_ok()
    }
}

struct Shared(Arc<QueuedUi>);

impl Presenter for Shared {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        self.0.present(event)
    }
    fn can_display(&self) -> bool {
        self.0.can_display()
    }
    fn linearize(&self, commit: UiCommit) -> bool {
        self.0.linearize(commit)
    }
}

struct Fixture {
    hub: Arc<HandoffHub>,
    ui: Arc<QueuedUi>,
    events: Receiver<Value>,
    queue: Receiver<UiCommit>,
}

impl Fixture {
    fn new(budget: Duration) -> Self {
        let (event_tx, event_rx) = mpsc::channel();
        let (queue_tx, queue_rx) = mpsc::channel();
        let ui = Arc::new(QueuedUi {
            events: Mutex::new(event_tx),
            displayable: AtomicBool::new(true),
            dispatch_ok: AtomicBool::new(true),
            prior_samples: AtomicUsize::new(0),
            queue: Mutex::new(queue_tx),
        });
        let hub = Arc::new(HandoffHub::new(HubConfig {
            handler_budget: budget,
            ..HubConfig::production()
        }));
        hub.attach(Box::new(Shared(Arc::clone(&ui))));
        hub.mark_ready("main").expect("main may register");
        Self {
            hub,
            ui,
            events: event_rx,
            queue: queue_rx,
        }
    }

    fn standard() -> Self {
        Self::new(Duration::from_millis(5_000))
    }

    /// Sends a cookie-bearing hand-off and waits for its event.
    fn send(&self, id: &str, url: &str) -> JoinHandle<bool> {
        let wire = json!({
            "protocolVersion": 1,
            "requestId": id,
            "type": "INTERCEPT_DOWNLOAD",
            "payload": {
                "url": url,
                "cookies": [{
                    "name": "session_id",
                    "value": "fixture-session",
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

    /// The commit operation the worker dispatched to the "UI thread".
    fn next_commit(&self, case: &str) -> UiCommit {
        self.queue
            .recv_timeout(WAIT)
            .unwrap_or_else(|_| panic!("{case}: worker must dispatch its commit operation"))
    }

    /// Runs the next queued operation as the UI thread would: one window
    /// sample taken now, then the commit, in one step.
    fn pump(&self, case: &str) -> bool {
        let commit = self.next_commit(case);
        commit(self.ui.displayable.load(Ordering::SeqCst))
    }

    fn set_displayable(&self, displayable: bool) {
        self.ui.displayable.store(displayable, Ordering::SeqCst);
    }

    fn probe(&self, id: &str, url: &str) -> Result<(), &'static str> {
        let target = reqwest::Url::parse(url).unwrap();
        self.hub.session_for_probe("main", id, &target).map(|_| ())
    }
}

// ---------------------------------------------------------------------------
// Pre-linearization loss: after a prior sample, before the commit operation
// ---------------------------------------------------------------------------

#[test]
fn handoff_window_lost_between_prior_sample_and_linearization_fails_open() {
    let f = Fixture::standard();
    let worker = f.send(ID_A, URL_A);
    // Prior sample #1: the settle's early refusal sees a visible window.
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    let commit = f.next_commit("pre");
    // The worker waits for the UI thread without holding the hub lock.
    assert_eq!(f.probe(ID_A, URL_A), Ok(()), "accepted ticket in flight");
    assert!(!worker.is_finished(), "no browser answer before linearization");

    // Prior sample #2: exactly the stale read the old worker committed on.
    assert!(f.ui.can_display(), "a sample before linearization saw a visible window");
    // The window is hidden/minimized after that sample...
    f.set_displayable(false);
    // ...and before the commit operation runs and takes its own sample.
    assert!(!commit(f.ui.displayable.load(Ordering::SeqCst)), "no commit on a stale sample");

    assert!(!worker.join().unwrap(), "browser keeps its download");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false));
    assert_eq!(f.hub.ticket_count(), 0, "ticket revoked");
    assert_eq!(f.probe(ID_A, URL_A).err(), REQUIRED);
    assert_eq!(
        f.ui.prior_samples.load(Ordering::SeqCst),
        2,
        "the worker never decides on a sample of its own"
    );
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"));

    // Same registration, window back: the next hand-off is unaffected.
    f.set_displayable(true);
    let worker = f.send(ID_B, URL_B);
    assert_eq!(f.hub.settle("main", ID_B, true), Ok(()));
    assert!(f.pump("next"));
    assert!(worker.join().unwrap());
    assert_eq!(f.probe(ID_B, URL_B), Ok(()));
}

#[test]
fn handoff_lifecycle_loss_while_commit_is_queued_fails_open() {
    for (case, loss) in [
        ("Shutdown", (|hub: &HandoffHub| hub.close()) as fn(&HandoffHub)),
        ("ViewDestroyed", |hub: &HandoffHub| hub.mark_unready()),
        ("ViewReplaced", |hub: &HandoffHub| {
            hub.mark_ready("main").expect("reload registers")
        }),
    ] {
        let f = Fixture::standard();
        let worker = f.send(ID_A, URL_A);
        assert_eq!(f.hub.settle("main", ID_A, true), Ok(()), "{case}");
        let commit = f.next_commit(case);
        // Completes while the operation is queued: no lock held across it.
        loss(&f.hub);
        assert!(!commit(true), "{case}: generation/lifecycle checked in the commit step");
        assert!(!worker.join().unwrap(), "{case}");
        assert_eq!(f.hub.ticket_count(), 0, "{case}");
        assert_ne!(f.hub.answered_for_test(ID_A), Some(true), "{case}: never committed");
    }
}

// ---------------------------------------------------------------------------
// Post-linearization loss: after the commit operation
// ---------------------------------------------------------------------------

#[test]
fn handoff_window_lost_after_linearization_keeps_the_commit() {
    let f = Fixture::standard();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    assert!(f.pump("post"), "displayable at the linearization point: committed");
    // Instantaneous loss after the commit: the decision was already made
    // while the dialog could be seen. This is not a precommit loss; the
    // cross-process reply that follows is not atomic with the commit.
    f.set_displayable(false);
    assert!(worker.join().unwrap(), "the committed answer is not retracted");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(true));
    assert_eq!(f.probe(ID_A, URL_A), Ok(()), "ticket stays usable for the dialog");
}

// ---------------------------------------------------------------------------
// Bounded completion: late, dropped, undispatched and contended operations
// ---------------------------------------------------------------------------

#[test]
fn handoff_expired_dispatched_commit_cannot_accept_late() {
    let budget = Duration::from_millis(400);
    let f = Fixture::new(budget);
    let started = Instant::now();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    // Dispatched, but the UI thread does not get to it within the budget.
    let late = f.next_commit("late");

    assert!(!worker.join().unwrap(), "no answer from the UI thread: fail open");
    assert!(started.elapsed() >= budget, "the worker waited for the bounded completion");
    assert_eq!(f.hub.ticket_count(), 0, "uncertainty revokes the ticket");

    // The UI thread finally runs it, with a perfectly displayable window.
    assert!(!late(true), "a cancelled operation never commits");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false));
    assert_eq!(f.probe(ID_A, URL_A).err(), REQUIRED);
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"));
}

#[test]
fn handoff_commit_dropped_unrun_or_not_dispatched_fails_open() {
    // Dropped: the event loop discarded the task.
    let f = Fixture::standard();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    let started = Instant::now();
    drop(f.next_commit("dropped"));
    assert!(!worker.join().unwrap(), "dropped: fail open");
    assert!(started.elapsed() < Duration::from_millis(4_000), "dropped: no wait for the budget");
    assert_eq!(f.hub.ticket_count(), 0, "dropped: ticket revoked");

    // Not dispatched: the UI queue refused the task.
    let f = Fixture::standard();
    f.ui.dispatch_ok.store(false, Ordering::SeqCst);
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    assert!(!worker.join().unwrap(), "not dispatched: fail open");
    assert_eq!(f.hub.ticket_count(), 0, "not dispatched: ticket revoked");
    assert_eq!(f.probe(ID_A, URL_A).err(), REQUIRED);
}

#[test]
fn handoff_ui_commit_never_blocks_on_a_held_hub_lock() {
    let f = Fixture::standard();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    let first = f.next_commit("contended");

    // Another thread holds the hub lock while the UI thread runs the
    // operation: it must return at once without committing.
    let guard = f.hub.hold_lock_for_test();
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = done_tx.send(first(true));
    });
    let committed = done_rx
        .recv_timeout(WAIT)
        .expect("the UI-thread commit must not wait for the hub lock");
    assert!(!committed, "contended: nothing committed");
    drop(guard);

    // The worker re-dispatches within its budget; this one commits.
    assert!(f.pump("retry"), "uncontended retry commits");
    assert!(worker.join().unwrap());
    assert_eq!(f.hub.answered_for_test(ID_A), Some(true));
    assert_eq!(f.probe(ID_A, URL_A), Ok(()));
}
