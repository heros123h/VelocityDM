//! Native Messaging hand-off: the view withdraws its acceptance when the
//! user closes the dialog before the browser was answered (candidate-06
//! review P1, "pre-commit withdrawal").
//!
//! Gate: `cargo test -p velocitydm handoff`.
//!
//! Same deterministic technique as `handoff_linearize_tests`: the presenter
//! double queues each UI-thread commit operation and the test thread plays
//! the UI thread, so "acceptance -> commit queued -> close -> commit runs"
//! is ordered without sleeps deciding anything. Synthetic local fixtures
//! only; nothing touches a pipe, window, network or disk.
//!
//! Rules checked here:
//! * a matching decline from the current view after its acceptance but
//!   before the commit withdraws: the queued commit commits nothing, the
//!   ticket is gone and the worker answers `false` without waiting for the
//!   UI thread or the budget;
//! * after the commit a decline changes nothing (the browser reply stands,
//!   the ticket / an already started authorized download is untouched) and
//!   is positively confirmed (candidate-08), also when retried, and after
//!   the settled entry was purged, for the same registration only;
//! * a decline for another `requestId`, from another webview, or a late one
//!   for an earlier dialog never withdraws the current hand-off.

use std::sync::atomic::{AtomicBool, Ordering};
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
/// Generous budget: every "woken promptly" assertion stays far below it.
const BUDGET: Duration = Duration::from_millis(5_000);
const PROMPT: Duration = Duration::from_millis(4_000);
const WAIT: Duration = Duration::from_secs(5);
const REQUIRED: Option<&str> = Some("HandoffAuthorizationRequired");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

struct QueuedUi {
    events: Mutex<Sender<Value>>,
    displayable: AtomicBool,
    queue: Mutex<Sender<UiCommit>>,
}

impl Presenter for QueuedUi {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        let value = serde_json::to_value(event).expect("event serializes");
        let _ = self.events.lock().unwrap().send(value);
        true
    }

    fn can_display(&self) -> bool {
        self.displayable.load(Ordering::SeqCst)
    }

    fn linearize(&self, commit: UiCommit) -> bool {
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
    fn new() -> Self {
        let (event_tx, event_rx) = mpsc::channel();
        let (queue_tx, queue_rx) = mpsc::channel();
        let ui = Arc::new(QueuedUi {
            events: Mutex::new(event_tx),
            displayable: AtomicBool::new(true),
            queue: Mutex::new(queue_tx),
        });
        let hub = Arc::new(HandoffHub::new(HubConfig {
            handler_budget: BUDGET,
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

    fn send_payload(&self, id: &str, payload: Value) -> JoinHandle<bool> {
        let wire = json!({
            "protocolVersion": 1,
            "requestId": id,
            "type": "INTERCEPT_DOWNLOAD",
            "payload": payload,
        });
        let request: BridgeRequest =
            parse_request(&serde_json::to_vec(&wire).unwrap()).expect("crate parser accepts");
        let hub = Arc::clone(&self.hub);
        let worker = thread::spawn(move || hub.handle(request));
        let event = self.events.recv_timeout(WAIT).expect("the main view receives the hand-off");
        assert_eq!(event["requestId"], id);
        worker
    }

    /// A cookie-bearing (browser-authorized) hand-off.
    fn send(&self, id: &str, url: &str) -> JoinHandle<bool> {
        self.send_payload(
            id,
            json!({
                "url": url,
                "cookies": [{
                    "name": "session_id",
                    "value": "fixture-session",
                    "domain": "dl.example.test",
                    "path": "/"
                }]
            }),
        )
    }

    /// A hand-off without browser authorization.
    fn send_plain(&self, id: &str, url: &str) -> JoinHandle<bool> {
        self.send_payload(id, json!({ "url": url }))
    }

    fn next_commit(&self, case: &str) -> UiCommit {
        self.queue
            .recv_timeout(WAIT)
            .unwrap_or_else(|_| panic!("{case}: worker must dispatch its commit operation"))
    }

    /// Runs the next queued operation as the UI thread would.
    fn pump(&self, case: &str) -> bool {
        let commit = self.next_commit(case);
        commit(self.ui.displayable.load(Ordering::SeqCst))
    }

    /// Runs every operation still queued; none may commit.
    fn drain_uncommitted(&self, case: &str) {
        while let Ok(commit) = self.queue.try_recv() {
            assert!(!commit(true), "{case}: a stale queued operation never commits");
        }
    }

    fn probe(&self, id: &str, url: &str) -> Result<(), &'static str> {
        let target = reqwest::Url::parse(url).unwrap();
        self.hub.session_for_probe("main", id, &target).map(|_| ())
    }
}

/// Joins `worker`, asserting it finished well within the budget (it was
/// woken, it did not time out).
fn join_prompt(worker: JoinHandle<bool>, started: Instant, case: &str) -> bool {
    let answer = worker.join().unwrap();
    assert!(
        started.elapsed() < PROMPT,
        "{case}: the worker must be woken, not wait for the budget"
    );
    answer
}

// ---------------------------------------------------------------------------
// Withdrawal before the commit
// ---------------------------------------------------------------------------

#[test]
fn handoff_withdrawal_before_queued_commit_fails_open() {
    let f = Fixture::new();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()), "view accepted");
    // The worker armed its attempt and queued the UI-thread commit; the UI
    // thread has not run it yet (the user is faster: Escape/Cancel).
    let queued = f.next_commit("queued");
    assert_eq!(f.probe(ID_A, URL_A), Ok(()), "precondition: accepted ticket in flight");
    assert!(!worker.is_finished(), "precondition: no browser answer yet");

    let started = Instant::now();
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()), "matching withdrawal recorded");

    // Woken through the armed attempt's channel: the queued operation is
    // still unrun, and the worker does not wait for it or for the budget.
    assert!(!join_prompt(worker, started, "withdrawn"), "browser keeps its download");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false));
    assert_eq!(f.hub.ticket_count(), 0, "ticket revoked under the lock");
    assert_eq!(f.probe(ID_A, URL_A).err(), REQUIRED, "no use of the authorization afterwards");

    // The UI thread finally runs the queued commit with a displayable
    // window: its token was cancelled, so it commits nothing.
    assert!(!queued(true), "a withdrawn hand-off is never committed");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false));
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"), "no re-acceptance");
    // A retried decline (e.g. the first answer was lost in transport) is
    // confirmed again without changing anything.
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()), "idempotent confirmation");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false));
    assert_eq!(f.hub.ticket_count(), 0);

    // Same registration: the next hand-off is unaffected.
    let worker = f.send(ID_B, URL_B);
    assert_eq!(f.hub.settle("main", ID_B, true), Ok(()));
    assert!(f.pump("next"));
    assert!(worker.join().unwrap());
    assert_eq!(f.probe(ID_B, URL_B), Ok(()));
}

#[test]
fn handoff_withdrawal_without_browser_authorization_fails_open() {
    let f = Fixture::new();
    let worker = f.send_plain(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    let queued = f.next_commit("plain");
    let started = Instant::now();
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()));
    assert!(!join_prompt(worker, started, "plain"));
    assert!(!queued(true));
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false));
}

#[test]
fn handoff_close_while_ack_in_flight_declines_in_either_order() {
    // Decline overtakes the acceptance (both are async commands): the
    // pending entry is declined and the late acceptance is refused, so the
    // frontend's "not recorded" path finds its dialog already gone.
    let f = Fixture::new();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()));
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"));
    assert!(!worker.join().unwrap(), "decline first: fail open");
    assert_eq!(f.hub.ticket_count(), 0);
    f.drain_uncommitted("decline first");

    // Acceptance first, decline right behind it, wherever the worker is
    // (acceptance wait, arming, or waiting for its queued operation).
    let f = Fixture::new();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()), "not committed yet: withdrawn");
    assert!(!worker.join().unwrap(), "accept first: fail open");
    f.drain_uncommitted("accept first");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false));
    assert_eq!(f.hub.ticket_count(), 0);
    assert_eq!(f.probe(ID_A, URL_A).err(), REQUIRED);
}

#[test]
fn handoff_withdrawal_racing_a_contended_commit_fails_open() {
    let f = Fixture::new();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    let first = f.next_commit("contended");
    {
        // The UI-thread operation finds the hub busy and commits nothing.
        let _guard = f.hub.hold_lock_for_test();
        let (done_tx, done_rx) = mpsc::channel();
        thread::spawn(move || {
            let _ = done_tx.send(first(true));
        });
        assert!(!done_rx.recv_timeout(WAIT).expect("never blocks"), "contended: nothing committed");
    }
    // Withdrawn before or after the worker re-armed: either way the retry
    // can't commit and the worker answers `false`.
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()));
    assert!(!worker.join().unwrap());
    f.drain_uncommitted("retry");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false));
    assert_eq!(f.hub.ticket_count(), 0);
}

// ---------------------------------------------------------------------------
// After the commit: nothing to withdraw
// ---------------------------------------------------------------------------

#[test]
fn handoff_decline_after_commit_changes_nothing() {
    let f = Fixture::new();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    assert!(f.pump("committed"), "displayable at the linearization point");
    assert!(worker.join().unwrap(), "the browser was told accepted: true");

    // The dialog closes afterwards: the delivered reply can't be revoked,
    // but the decline is positively confirmed (the disposition is final),
    // so the view may close its dialog. Nothing is mutated.
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()), "confirmed, no mutation");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(true));
    assert_eq!(f.hub.ticket_count(), 1, "authorization untouched");
    assert_eq!(f.probe(ID_A, URL_A), Ok(()));
    // Retried (first confirmation lost in transport): same answer, same state.
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()), "retry confirmed");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(true));
    assert_eq!(f.hub.ticket_count(), 1);
    assert_eq!(f.hub.settle("main", ID_A, true), Err("HandoffSettled"), "no re-acceptance");
}

#[test]
fn handoff_recorded_acceptance_then_decline_before_commit_is_confirmed_withdrawal() {
    // Candidate-08: `settle(true) == Ok` only records the view's answer. A
    // decline sent while the commit is still queued is the authoritative
    // answer the view waits for; its `Ok` means the browser keeps the file.
    let f = Fixture::new();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()), "recorded, not committed");
    let queued = f.next_commit("recorded");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false), "recorded is not committed");
    let started = Instant::now();
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()), "decline confirmed");
    assert!(!join_prompt(worker, started, "recorded"), "browser keeps its download");
    assert!(!queued(true), "the queued commit commits nothing");
    assert_eq!(f.hub.answered_for_test(ID_A), Some(false));
    assert_eq!(f.hub.ticket_count(), 0);
}

#[test]
fn handoff_decline_of_committed_entry_is_confirmed_after_purge_for_same_view_only() {
    // The dialog may stay open far longer than the settled-entry TTL. Its
    // late dismissal is still confirmed for the same registration (no
    // mutation), refused for a reloaded one, and unknown IDs stay refused.
    let (event_tx, event_rx) = mpsc::channel();
    let (queue_tx, queue_rx) = mpsc::channel();
    let ui = Arc::new(QueuedUi {
        events: Mutex::new(event_tx),
        displayable: AtomicBool::new(true),
        queue: Mutex::new(queue_tx),
    });
    let hub = Arc::new(HandoffHub::new(HubConfig {
        handler_budget: BUDGET,
        settled_ttl: Duration::from_millis(50),
        ..HubConfig::production()
    }));
    hub.attach(Box::new(Shared(Arc::clone(&ui))));
    hub.mark_ready("main").expect("main may register");
    let f = Fixture {
        hub,
        ui,
        events: event_rx,
        queue: queue_rx,
    };

    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    assert!(f.pump("committed"));
    assert!(worker.join().unwrap());
    thread::sleep(Duration::from_millis(150));
    assert_eq!(f.hub.entry_count(), 0, "precondition: settled entry purged");
    assert_eq!(f.probe(ID_A, URL_A), Ok(()), "accepted ticket outlives its entry");

    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()), "retired: confirmed");
    assert_eq!(f.probe(ID_A, URL_A), Ok(()), "no ticket revocation");
    assert_eq!(f.hub.settle("main", ID_B, false), Err("UnknownHandoff"), "never delivered");
    assert_eq!(f.hub.settle("secondary", ID_A, false), Err("Forbidden"));

    f.hub.mark_ready("main").expect("reload registers");
    assert_eq!(f.hub.settle("main", ID_A, false), Err("UnknownHandoff"), "stale: not confirmed");
}

#[test]
fn handoff_decline_after_commit_keeps_a_started_authorized_download() {
    let f = Fixture::new();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    assert!(f.pump("committed"));
    assert!(worker.join().unwrap());

    // A create already claimed the authorization when the dialog closes.
    let target = reqwest::Url::parse(URL_A).unwrap();
    let claim = f.hub.claim_session("main", ID_A, &target).expect("create claims the ticket");
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()), "confirmed, no mutation");
    assert!(
        claim.cookies().header_for(&target).is_some(),
        "the started download keeps its in-memory authorization"
    );
    claim.commit();
    assert_eq!(f.hub.ticket_count(), 0, "consumed by the create, not by the decline");
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()));
    assert_eq!(f.hub.answered_for_test(ID_A), Some(true));
}

// ---------------------------------------------------------------------------
// Unrelated, foreign and late declines never withdraw the current hand-off
// ---------------------------------------------------------------------------

#[test]
fn handoff_unrelated_or_foreign_decline_does_not_withdraw() {
    let f = Fixture::new();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    let queued = f.next_commit("unrelated");

    assert_eq!(f.hub.settle("main", ID_B, false), Err("UnknownHandoff"), "other requestId");
    assert_eq!(f.hub.settle("secondary", ID_A, false), Err("Forbidden"), "other webview");
    assert_eq!(f.hub.settle("main", "not-a-request-id", false), Err("InvalidRequestId"));
    assert!(!worker.is_finished(), "none of them woke the worker with a decline");
    assert_eq!(f.probe(ID_A, URL_A), Ok(()), "ticket kept");

    assert!(queued(true), "the current hand-off still commits");
    assert!(worker.join().unwrap());
    assert_eq!(f.hub.answered_for_test(ID_A), Some(true));
}

#[test]
fn handoff_late_close_of_previous_dialog_does_not_withdraw_the_next() {
    let f = Fixture::new();
    // Dialog A was closed and declined earlier.
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()));
    assert!(!worker.join().unwrap());

    // Dialog B is accepted and its commit is queued.
    let worker = f.send(ID_B, URL_B);
    assert_eq!(f.hub.settle("main", ID_B, true), Ok(()));
    let queued = f.next_commit("next");

    // A late, duplicated close for A arrives now: A's own (already final)
    // decline is confirmed again, and nothing about B changes.
    assert_eq!(f.hub.settle("main", ID_A, false), Ok(()));
    assert!(!worker.is_finished(), "B is not woken by A's decline");
    assert_eq!(f.probe(ID_B, URL_B), Ok(()));

    assert!(queued(true), "B still commits");
    assert!(worker.join().unwrap());
    assert_eq!(f.hub.answered_for_test(ID_B), Some(true));
}

#[test]
fn handoff_decline_after_view_reload_is_stale_and_changes_nothing_new() {
    let f = Fixture::new();
    let worker = f.send(ID_A, URL_A);
    assert_eq!(f.hub.settle("main", ID_A, true), Ok(()));
    let queued = f.next_commit("reload");
    // The page reloads (new registration): the reload itself revokes A.
    f.hub.mark_ready("main").expect("reload registers");
    // The old page's close arrives late: refused as stale, nothing changes.
    assert_eq!(f.hub.settle("main", ID_A, false), Err("StaleView"));
    assert!(!queued(true));
    assert!(!worker.join().unwrap());

    // The new registration's own hand-off is unaffected.
    let worker = f.send(ID_B, URL_B);
    assert_eq!(f.hub.settle("main", ID_B, true), Ok(()));
    assert!(f.pump("after reload"));
    assert!(worker.join().unwrap());
}
