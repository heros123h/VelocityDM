//! CORE-07A Wave 1 — admission budget tests.
//! CORE-07B Wave 1 — two-stage admission (`Permit::reserve_total`) tests
//! (TDD RED).
//!
//! CORE-07B RED expectation: everything compiles; every CORE-07A test still
//! passes (its implementation is in place); every `reserve_total_*` /
//! two-stage behaviour test fails because the stub rejects every request
//! with `InvalidLimits`, which the final contract never returns from
//! `reserve_total`. No CORE-07B test can hang in RED: barrier workers record
//! the outcome without panicking between barriers, and churn workers panic
//! outside any barrier.
//!
//! Standalone harness, std only, no Cargo wiring:
//!
//! ```text
//! rustc --edition 2021 --test src-tauri/src/engine/admission_tests.rs -o <out>/admission_tests
//! <out>/admission_tests
//! ```
//!
//! Historical CORE-07A RED expectation: everything compiles; the structural
//! (compile-time) checks pass; every behaviour test fails because `new` and
//! `try_acquire` return `NotImplemented`. No test can hang in RED: every
//! `unwrap`/`expect` that fails does so before any worker thread is spawned.
//!
//! Scope is accounting only: no filesystem, no real disk-space checks, no
//! public counters. Capacity is observed purely through `try_acquire`
//! outcomes, so "rejection leaves counters unaffected" is proven by showing
//! the exact remaining capacity is still admissible afterwards.
//!
//! Contract pinned here (see `admission.rs` module docs):
//! * limits must be positive and `max_file_bytes <= max_reserved_bytes`;
//! * `expected == 0` is allowed and occupies a job slot;
//! * rejection precedence: `FileTooLarge`, then `TooManyJobs`, then
//!   `BytesUnavailable` (including `u64` overflow of the reserved sum);
//! * `Permit` is owned, `Send + 'static`, not `Clone`, may outlive its
//!   `Admission`, and releases its slot and bytes on `Drop`.
//! * CORE-07B: `reserve_total(total)` replaces (never adds to) the permit's
//!   weight, may increase or decrease it, rejects with `FileTooLarge` then
//!   `BytesUnavailable` (`reserved - old + total` overflow or over budget),
//!   leaves weight and counts untouched on failure, never consumes or frees
//!   a job slot, and `Drop` releases the latest successful weight.

#[path = "admission.rs"]
mod admission;

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Duration;

use admission::AdmissionError::{BytesUnavailable, FileTooLarge, InvalidLimits, TooManyJobs};
use admission::{Admission, AdmissionError, Permit};

/// Bounded wait for cross-thread handshakes so a broken GREEN cannot hang CI.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn admission(max_jobs: usize, max_file: u64, max_reserved: u64) -> Admission {
    Admission::new(max_jobs, max_file, max_reserved).unwrap_or_else(|e| {
        panic!("Admission::new({max_jobs}, {max_file}, {max_reserved}) should succeed, got {e:?}")
    })
}

fn admitted(adm: &Admission, expected: u64) -> Permit {
    adm.try_acquire(expected)
        .unwrap_or_else(|e| panic!("try_acquire({expected}) should be admitted, got {e:?}"))
}

fn rejected(adm: &Admission, expected: u64) -> AdmissionError {
    match adm.try_acquire(expected) {
        Ok(p) => panic!("try_acquire({expected}) should be rejected, got {p:?}"),
        Err(e) => e,
    }
}

// ---------------------------------------------------------------------------
// Structural (compile-time) guarantees — these pass in RED by design.
// ---------------------------------------------------------------------------

fn assert_send_sync<T: Send + Sync>() {}
fn assert_send_static<T: Send + 'static>() {}
fn assert_error<T: std::error::Error + Send + Sync + 'static>() {}

// Fails to compile if `Permit: Clone` (ambiguous impl selection), so a
// permit can never be duplicated into a double release.
trait AmbiguousIfClone<A> {
    fn check() {}
}
impl<T: ?Sized> AmbiguousIfClone<()> for T {}
#[allow(dead_code)]
struct IsClone;
impl<T: ?Sized + Clone> AmbiguousIfClone<IsClone> for T {}
const _: fn() = || {
    let _ = <Permit as AmbiguousIfClone<_>>::check;
};

#[test]
fn structural_types_are_thread_safe_and_permit_is_owned() {
    assert_send_sync::<Admission>();
    assert_send_sync::<Arc<Admission>>();
    assert_send_static::<Permit>();
    assert_error::<AdmissionError>();
}

// ---------------------------------------------------------------------------
// Configuration validation
// ---------------------------------------------------------------------------

#[test]
fn new_rejects_zero_max_jobs() {
    assert_eq!(Admission::new(0, 10, 10).err(), Some(InvalidLimits));
}

#[test]
fn new_rejects_zero_max_file_bytes() {
    assert_eq!(Admission::new(1, 0, 10).err(), Some(InvalidLimits));
}

#[test]
fn new_rejects_zero_max_reserved_bytes() {
    assert_eq!(Admission::new(1, 0, 0).err(), Some(InvalidLimits));
    assert_eq!(Admission::new(1, 1, 0).err(), Some(InvalidLimits));
}

#[test]
fn new_rejects_all_zero_limits() {
    assert_eq!(Admission::new(0, 0, 0).err(), Some(InvalidLimits));
}

#[test]
fn new_rejects_file_limit_above_reserved_limit() {
    assert_eq!(Admission::new(1, 11, 10).err(), Some(InvalidLimits));
    assert_eq!(
        Admission::new(4, u64::MAX, u64::MAX - 1).err(),
        Some(InvalidLimits)
    );
}

#[test]
fn new_accepts_minimal_equal_and_maximal_limits() {
    for &(jobs, file, reserved) in &[
        (1usize, 1u64, 1u64),
        (1, 10, 10),
        (3, 5, 100),
        (usize::MAX, u64::MAX, u64::MAX),
    ] {
        let adm = admission(jobs, file, reserved);
        let p = admitted(&adm, file);
        drop(p);
    }
}

// ---------------------------------------------------------------------------
// Separate ceilings
// ---------------------------------------------------------------------------

#[test]
fn job_ceiling_binds_independently_of_bytes() {
    let adm = admission(2, 1_000, 1_000_000);
    let a = admitted(&adm, 1);
    let b = admitted(&adm, 1);
    assert_eq!(rejected(&adm, 1), TooManyJobs);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(a);
    let c = admitted(&adm, 1);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop((b, c));
}

#[test]
fn byte_ceiling_binds_independently_of_jobs() {
    let adm = admission(10, 60, 100);
    let a = admitted(&adm, 60);
    assert_eq!(rejected(&adm, 41), BytesUnavailable);
    let b = admitted(&adm, 40);
    // Only 2 of 10 job slots are in use; bytes are the binding limit.
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop((a, b));
}

#[test]
fn file_ceiling_binds_with_empty_budget() {
    let adm = admission(10, 50, 1_000);
    assert_eq!(rejected(&adm, 51), FileTooLarge);
    assert_eq!(rejected(&adm, u64::MAX), FileTooLarge);
    let p = admitted(&adm, 50);
    drop(p);
}

#[test]
fn file_too_large_takes_precedence_over_exhausted_jobs_and_bytes() {
    let adm = admission(1, 50, 50);
    let held = admitted(&adm, 50);
    assert_eq!(rejected(&adm, 51), FileTooLarge);
    drop(held);
}

#[test]
fn too_many_jobs_takes_precedence_over_bytes_unavailable() {
    let adm = admission(1, 50, 50);
    let held = admitted(&adm, 50);
    assert_eq!(rejected(&adm, 1), TooManyJobs);
    drop(held);
}

// ---------------------------------------------------------------------------
// Exact limits and zero-byte jobs
// ---------------------------------------------------------------------------

#[test]
fn exact_file_limit_is_admitted() {
    let adm = admission(1, 100, 100);
    let p = admitted(&adm, 100);
    drop(p);
}

#[test]
fn exact_job_limit_is_admitted() {
    let adm = admission(3, 1, 3);
    let held: Vec<Permit> = (0..3).map(|_| admitted(&adm, 1)).collect();
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(held);
}

#[test]
fn exact_reserved_total_is_admitted_and_zero_still_fits() {
    let adm = admission(3, 60, 100);
    let a = admitted(&adm, 60);
    let b = admitted(&adm, 40);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    // Budget is exactly full; a zero-byte job still fits in the last slot.
    let c = admitted(&adm, 0);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop((a, b, c));
}

#[test]
fn zero_expected_occupies_a_job_slot() {
    let adm = admission(1, 10, 10);
    let zero = admitted(&adm, 0);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    assert_eq!(rejected(&adm, 10), TooManyJobs);
    drop(zero);
    let full = admitted(&adm, 10);
    drop(full);
}

// ---------------------------------------------------------------------------
// Overflow
// ---------------------------------------------------------------------------

#[test]
fn reserved_sum_never_overflows() {
    let adm = admission(3, u64::MAX, u64::MAX);
    let a = admitted(&adm, u64::MAX - 1);
    // reserved + 2 overflows u64: must be a clean rejection, not a wrap.
    assert_eq!(rejected(&adm, 2), BytesUnavailable);
    assert_eq!(rejected(&adm, u64::MAX), BytesUnavailable);
    // The rejected overflowing requests reserved nothing.
    let b = admitted(&adm, 1);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    let c = admitted(&adm, 0);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop((a, b, c));
    let whole = admitted(&adm, u64::MAX);
    drop(whole);
}

// ---------------------------------------------------------------------------
// Rejection is side-effect free; Drop releases exactly what was reserved
// ---------------------------------------------------------------------------

#[test]
fn rejections_leave_counters_unaffected() {
    let adm = admission(2, 100, 100);
    let held = admitted(&adm, 70);
    for _ in 0..1_000 {
        assert_eq!(rejected(&adm, 31), BytesUnavailable);
        assert_eq!(rejected(&adm, 101), FileTooLarge);
        assert_eq!(rejected(&adm, u64::MAX), FileTooLarge);
    }
    // Byte rejections reserved nothing: exactly the remaining 30 fits.
    let second = admitted(&adm, 30);
    for _ in 0..1_000 {
        assert_eq!(rejected(&adm, 0), TooManyJobs);
    }
    drop((held, second));
    // Job rejections neither took nor freed slots: exactly 2 jobs, 100 bytes.
    let a = admitted(&adm, 100);
    let b = admitted(&adm, 0);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop((a, b));
}

#[test]
fn drop_releases_only_its_own_reservation() {
    let adm = admission(3, 100, 100);
    let a = admitted(&adm, 30);
    let b = admitted(&adm, 70);
    drop(a);
    assert_eq!(rejected(&adm, 31), BytesUnavailable);
    let c = admitted(&adm, 30);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop(b);
    let d = admitted(&adm, 70);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop((c, d));
}

#[test]
fn repeated_acquire_and_drop_does_not_leak() {
    let adm = admission(1, 10, 10);
    for _ in 0..10_000 {
        let p = admitted(&adm, 10);
        drop(p);
    }
    let p = admitted(&adm, 10);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(p);
}

#[test]
fn permit_may_outlive_its_admission_handle() {
    let adm = admission(1, 10, 10);
    let p = admitted(&adm, 10);
    drop(adm);
    drop(p); // must neither panic nor touch freed state
}

// ---------------------------------------------------------------------------
// Concurrency on a shared Arc<Admission>
// ---------------------------------------------------------------------------

/// Every thread attempts once, then all threads hold their outcome until
/// every attempt is made, so the number of successes is deterministic.
/// Called only after `admission(...)` succeeded and nothing between the two
/// barriers can panic, so a failure cannot strand threads on the barrier.
fn contend(adm: &Arc<Admission>, threads: usize, expected: u64) -> Vec<Result<(), AdmissionError>> {
    let barrier = Arc::new(Barrier::new(threads));
    let handles: Vec<_> = (0..threads)
        .map(|_| {
            let adm = Arc::clone(adm);
            let barrier = Arc::clone(&barrier);
            thread::spawn(move || {
                barrier.wait();
                let outcome = adm.try_acquire(expected);
                barrier.wait();
                outcome.map(drop) // permit released only after every attempt
            })
        })
        .collect();
    handles
        .into_iter()
        .map(|h| h.join().expect("contending worker panicked"))
        .collect()
}

#[test]
fn concurrent_job_ceiling_admits_exactly_max_jobs() {
    let adm = Arc::new(admission(4, 10, 1_000));
    let results = contend(&adm, 16, 1);
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 4);
    assert!(results.iter().all(|r| matches!(r, Ok(()) | Err(TooManyJobs))));
    // Every permit was released after join: full capacity is back.
    let held: Vec<Permit> = (0..4).map(|_| admitted(&adm, 1)).collect();
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(held);
}

#[test]
fn concurrent_byte_ceiling_admits_exactly_what_fits() {
    let adm = Arc::new(admission(16, 25, 100));
    let results = contend(&adm, 16, 25);
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 4);
    assert!(results.iter().all(|r| matches!(r, Ok(()) | Err(BytesUnavailable))));
    let held: Vec<Permit> = (0..4).map(|_| admitted(&adm, 25)).collect();
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop(held);
}

#[test]
fn concurrent_churn_never_exceeds_either_ceiling() {
    const MAX_JOBS: usize = 3;
    const MAX_FILE: u64 = 10;
    const MAX_RESERVED: u64 = 25;
    const THREADS: usize = 8;
    const ITERS: usize = 2_000;

    let adm = Arc::new(admission(MAX_JOBS, MAX_FILE, MAX_RESERVED));
    // Test-side shadow counters: incremented after admission and decremented
    // before release, so they never exceed the true held totals.
    let live_jobs = Arc::new(AtomicUsize::new(0));
    let live_bytes = Arc::new(AtomicU64::new(0));
    let successes = Arc::new(AtomicUsize::new(0));

    let handles: Vec<_> = (0..THREADS)
        .map(|t| {
            let adm = Arc::clone(&adm);
            let live_jobs = Arc::clone(&live_jobs);
            let live_bytes = Arc::clone(&live_bytes);
            let successes = Arc::clone(&successes);
            thread::spawn(move || {
                for i in 0..ITERS {
                    let expected = ((t + i) % (MAX_FILE as usize + 1)) as u64;
                    match adm.try_acquire(expected) {
                        Ok(permit) => {
                            let jobs = live_jobs.fetch_add(1, Ordering::SeqCst) + 1;
                            let bytes = live_bytes.fetch_add(expected, Ordering::SeqCst) + expected;
                            assert!(jobs <= MAX_JOBS, "{jobs} live jobs > {MAX_JOBS}");
                            assert!(bytes <= MAX_RESERVED, "{bytes} live bytes > {MAX_RESERVED}");
                            successes.fetch_add(1, Ordering::SeqCst);
                            thread::yield_now();
                            live_bytes.fetch_sub(expected, Ordering::SeqCst);
                            live_jobs.fetch_sub(1, Ordering::SeqCst);
                            drop(permit);
                        }
                        Err(TooManyJobs) | Err(BytesUnavailable) => thread::yield_now(),
                        Err(other) => panic!("unexpected rejection {other:?} for {expected} bytes"),
                    }
                }
            })
        })
        .collect();
    for h in handles {
        h.join().expect("churn worker panicked");
    }

    assert!(successes.load(Ordering::SeqCst) > 0, "churn admitted nothing");
    // No leak in either direction after heavy contention.
    let a = admitted(&adm, 10);
    let b = admitted(&adm, 10);
    let c = admitted(&adm, 5);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop((a, b, c));
}

#[test]
fn permit_moved_into_worker_outlives_caller_scope_and_releases_on_join() {
    let adm = Arc::new(admission(1, 64, 64));
    let (held_tx, held_rx) = mpsc::channel::<()>();
    let (go_tx, go_rx) = mpsc::channel::<()>();

    let worker = {
        // Permit acquired in an inner scope and moved to the worker; this
        // scope ends before the worker finishes.
        let permit = admitted(&adm, 64);
        thread::spawn(move || {
            let permit = permit;
            let _ = held_tx.send(());
            let _ = go_rx.recv_timeout(HANDSHAKE_TIMEOUT);
            drop(permit);
        })
    };

    held_rx
        .recv_timeout(HANDSHAKE_TIMEOUT)
        .expect("worker did not report holding the permit");
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    assert_eq!(rejected(&adm, 64), TooManyJobs);

    go_tx.send(()).expect("worker exited early");
    worker.join().expect("permit-holding worker panicked");

    let again = admitted(&adm, 64);
    drop(again);
}

// ===========================================================================
// CORE-07B — two-stage admission: Permit::reserve_total
// ===========================================================================

fn retotal(permit: &mut Permit, total: u64) {
    permit
        .reserve_total(total)
        .unwrap_or_else(|e| panic!("reserve_total({total}) on {permit:?} should succeed, got {e:?}"))
}

fn retotal_rejected(permit: &mut Permit, total: u64) -> AdmissionError {
    match permit.reserve_total(total) {
        Ok(()) => panic!("reserve_total({total}) should be rejected, permit now {permit:?}"),
        Err(e) => e,
    }
}

// ---------------------------------------------------------------------------
// Basic two-stage flow, replacement semantics, increase and reduction
// ---------------------------------------------------------------------------

#[test]
fn reserve_total_sets_weight_after_zero_byte_slot() {
    let adm = admission(3, 100, 100);
    let mut p = admitted(&adm, 0);
    retotal(&mut p, 60);
    // The 60 now counts against the global budget: exactly 40 remains.
    assert_eq!(rejected(&adm, 41), BytesUnavailable);
    let q = admitted(&adm, 40);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop((p, q));
}

#[test]
fn reserve_total_is_replacement_not_incremental() {
    let adm = admission(3, 100, 100);
    let mut p = admitted(&adm, 0);
    for _ in 0..1_000 {
        retotal(&mut p, 30);
    }
    // Still exactly 30 reserved, not 30_000 (or a rejection after 3 calls).
    assert_eq!(rejected(&adm, 71), BytesUnavailable);
    let q = admitted(&adm, 70);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop((p, q));
}

#[test]
fn reserve_total_can_increase_from_nonzero_weight() {
    let adm = admission(3, 100, 100);
    let mut p = admitted(&adm, 20);
    retotal(&mut p, 80);
    assert_eq!(rejected(&adm, 21), BytesUnavailable);
    let q = admitted(&adm, 20);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop((p, q));
}

#[test]
fn reserve_total_reduction_returns_room_to_the_budget() {
    let adm = admission(4, 100, 100);
    let mut p = admitted(&adm, 90);
    assert_eq!(rejected(&adm, 11), BytesUnavailable);
    retotal(&mut p, 10);
    let q = admitted(&adm, 90);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    // Reducing all the way to zero is valid and frees the rest.
    retotal(&mut p, 0);
    let r = admitted(&adm, 10);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop((p, q, r));
}

// ---------------------------------------------------------------------------
// Exact limits and precedence
// ---------------------------------------------------------------------------

#[test]
fn reserve_total_exact_file_limit_is_accepted() {
    let adm = admission(1, 50, 50);
    let mut p = admitted(&adm, 0);
    retotal(&mut p, 50);
    assert_eq!(retotal_rejected(&mut p, 51), FileTooLarge);
    assert_eq!(retotal_rejected(&mut p, u64::MAX), FileTooLarge);
    drop(p);
    let whole = admitted(&adm, 50);
    drop(whole);
}

#[test]
fn reserve_total_file_too_large_takes_precedence_over_bytes_unavailable() {
    let adm = admission(2, 50, 60);
    let held = admitted(&adm, 50);
    let mut p = admitted(&adm, 0);
    // 51 breaks both the per-file limit and the remaining 10 bytes.
    assert_eq!(retotal_rejected(&mut p, 51), FileTooLarge);
    assert_eq!(retotal_rejected(&mut p, 11), BytesUnavailable);
    retotal(&mut p, 10);
    drop((held, p));
}

#[test]
fn reserve_total_exact_global_limit_is_accepted() {
    let adm = admission(3, 60, 100);
    let a = admitted(&adm, 60);
    let mut p = admitted(&adm, 0);
    retotal(&mut p, 40);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    assert_eq!(retotal_rejected(&mut p, 41), BytesUnavailable);
    // Budget exactly full; a zero-byte job still fits in the last slot.
    let c = admitted(&adm, 0);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop((a, p, c));
}

#[test]
fn reserve_total_counts_its_own_old_weight_once_at_full_budget() {
    // Global is exactly full. Re-reserving the same weight, or growing into
    // freed room, must check `global - old + total`, not `global + total`.
    let adm = admission(2, 100, 100);
    let a = admitted(&adm, 50);
    let mut p = admitted(&adm, 50);
    retotal(&mut p, 50);
    retotal(&mut p, 50);
    assert_eq!(retotal_rejected(&mut p, 51), BytesUnavailable);
    drop(a);
    retotal(&mut p, 100);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop(p);
}

// ---------------------------------------------------------------------------
// Overflow
// ---------------------------------------------------------------------------

#[test]
fn reserve_total_never_overflows() {
    let adm = admission(3, u64::MAX, u64::MAX);
    let a = admitted(&adm, u64::MAX - 1);
    let mut p = admitted(&adm, 0);
    // (MAX - 1) - 0 + 2 overflows u64: clean rejection, not a wrap.
    assert_eq!(retotal_rejected(&mut p, 2), BytesUnavailable);
    assert_eq!(retotal_rejected(&mut p, u64::MAX), BytesUnavailable);
    // The overflowing attempts changed nothing: exactly 1 byte remains.
    retotal(&mut p, 1);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    // (MAX) - 1 + 2 overflows again from a nonzero old weight.
    assert_eq!(retotal_rejected(&mut p, 2), BytesUnavailable);
    drop(a);
    // With `a` gone the whole u64 range belongs to `p`.
    retotal(&mut p, u64::MAX);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop(p);
    let whole = admitted(&adm, u64::MAX);
    drop(whole);
}

// ---------------------------------------------------------------------------
// Failure is side-effect free; job slots are never consumed or freed
// ---------------------------------------------------------------------------

#[test]
fn failed_reserve_total_preserves_old_reservation_and_counts() {
    let adm = admission(3, 50, 100);
    let a = admitted(&adm, 40);
    let mut p = admitted(&adm, 30);
    for _ in 0..1_000 {
        assert_eq!(retotal_rejected(&mut p, 51), FileTooLarge);
        assert_eq!(retotal_rejected(&mut p, u64::MAX), FileTooLarge);
    }
    // Room for p is 100 - 40 = 60 > max_file, so tighten via a third holder.
    let b = admitted(&adm, 20);
    for _ in 0..1_000 {
        // Room for p is now 100 - 40 - 20 = 40.
        assert_eq!(retotal_rejected(&mut p, 41), BytesUnavailable);
    }
    // p still holds exactly 30 and its single slot: all 3 slots are taken
    // and 10 bytes remain.
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(b);
    assert_eq!(rejected(&adm, 31), BytesUnavailable);
    let c = admitted(&adm, 30);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(c);
    // The permit remains usable after failures.
    retotal(&mut p, 50);
    assert_eq!(rejected(&adm, 11), BytesUnavailable);
    drop(p);
    // Only `a` remains: 60 bytes and 2 slots free.
    let d = admitted(&adm, 50);
    let e = admitted(&adm, 10);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop((a, d, e));
}

#[test]
fn reserve_total_never_consumes_another_job_slot() {
    // Every slot is held, yet reserve_total on an existing permit succeeds.
    let adm = admission(1, 10, 10);
    let mut p = admitted(&adm, 0);
    retotal(&mut p, 10);
    for i in 0..1_000u64 {
        retotal(&mut p, i % 11);
    }
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(p);
    // Exactly one slot and all 10 bytes come back.
    let q = admitted(&adm, 10);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(q);

    let adm = admission(2, 10, 100);
    let mut p = admitted(&adm, 0);
    for i in 0..1_000u64 {
        retotal(&mut p, i % 11);
    }
    let q = admitted(&adm, 0);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop((p, q));
}

#[test]
fn failed_reserve_total_does_not_release_the_job_slot() {
    let adm = admission(1, 10, 10);
    let mut p = admitted(&adm, 5);
    for _ in 0..1_000 {
        assert_eq!(retotal_rejected(&mut p, 11), FileTooLarge);
    }
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    retotal(&mut p, 10);
    drop(p);
}

// ---------------------------------------------------------------------------
// Drop releases the latest successful weight
// ---------------------------------------------------------------------------

#[test]
fn dropping_increased_permit_restores_full_room() {
    let adm = admission(2, 100, 100);
    let mut p = admitted(&adm, 10);
    retotal(&mut p, 80);
    assert_eq!(retotal_rejected(&mut p, 101), FileTooLarge);
    drop(p);
    // Drop released 80 (latest success), not 10 (original) nor 101 (failed).
    let whole = admitted(&adm, 100);
    let zero = admitted(&adm, 0);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop((whole, zero));
}

#[test]
fn dropping_reduced_permit_releases_only_its_latest_weight() {
    let adm = admission(3, 100, 100);
    let a = admitted(&adm, 50);
    let mut p = admitted(&adm, 50);
    retotal(&mut p, 10);
    drop(p);
    // Releasing the stale 50 instead of 10 would erase part of `a`.
    assert_eq!(rejected(&adm, 51), BytesUnavailable);
    let b = admitted(&adm, 50);
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop((a, b));
    let whole = admitted(&adm, 100);
    drop(whole);
}

#[test]
fn repeated_two_stage_cycles_do_not_leak() {
    let adm = admission(1, 10, 10);
    for i in 0..10_000u64 {
        let mut p = admitted(&adm, 0);
        retotal(&mut p, 10);
        retotal(&mut p, i % 11);
        drop(p);
    }
    let p = admitted(&adm, 10);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(p);
}

#[test]
fn reserve_total_works_after_admission_handle_is_dropped() {
    let adm = admission(1, 10, 10);
    let mut p = admitted(&adm, 0);
    drop(adm);
    retotal(&mut p, 10);
    assert_eq!(retotal_rejected(&mut p, 11), FileTooLarge);
    retotal(&mut p, 0);
    drop(p); // must neither panic nor touch freed state
}

// ---------------------------------------------------------------------------
// Concurrency: the global cap binds dynamically as totals change
// ---------------------------------------------------------------------------

#[test]
fn concurrent_reserve_total_admits_exactly_what_fits() {
    const THREADS: usize = 16;
    let adm = Arc::new(admission(THREADS, 25, 100));
    // Stage one for every job happens up front, so nothing below can panic
    // between the barriers and strand a worker.
    let staged: Vec<Permit> = (0..THREADS).map(|_| admitted(&adm, 0)).collect();
    assert_eq!(rejected(&adm, 0), TooManyJobs);

    let barrier = Arc::new(Barrier::new(THREADS));
    let handles: Vec<_> = staged
        .into_iter()
        .map(|mut permit| {
            let barrier = Arc::clone(&barrier);
            thread::spawn(move || {
                barrier.wait();
                let outcome = permit.reserve_total(25);
                barrier.wait();
                drop(permit); // released only after every attempt
                outcome
            })
        })
        .collect();
    let results: Vec<_> = handles
        .into_iter()
        .map(|h| h.join().expect("reserve_total worker panicked"))
        .collect();

    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 4);
    assert!(results.iter().all(|r| matches!(r, Ok(()) | Err(BytesUnavailable))));
    // Every permit (winners at 25, losers still at 0) was released.
    let mut held: Vec<Permit> = (0..4).map(|_| admitted(&adm, 25)).collect();
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    held.extend((4..THREADS).map(|_| admitted(&adm, 0)));
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    drop(held);
}

#[test]
fn concurrent_reserve_total_and_try_acquire_share_one_byte_cap() {
    const THREADS: usize = 16;
    let adm = Arc::new(admission(THREADS, 25, 100));
    // Half the workers already hold a zero-byte slot; the other half
    // compete for fresh slots. Job slots are ample, so only bytes bind.
    let staged: Vec<Option<Permit>> = (0..THREADS)
        .map(|i| if i % 2 == 0 { Some(admitted(&adm, 0)) } else { None })
        .collect();

    let barrier = Arc::new(Barrier::new(THREADS));
    let handles: Vec<_> = staged
        .into_iter()
        .map(|mut staged| {
            let adm = Arc::clone(&adm);
            let barrier = Arc::clone(&barrier);
            thread::spawn(move || {
                barrier.wait();
                let (outcome, fresh) = match staged.as_mut() {
                    Some(permit) => (permit.reserve_total(25), None),
                    None => match adm.try_acquire(25) {
                        Ok(permit) => (Ok(()), Some(permit)),
                        Err(e) => (Err(e), None),
                    },
                };
                barrier.wait();
                drop((staged, fresh));
                outcome
            })
        })
        .collect();
    let results: Vec<_> = handles
        .into_iter()
        .map(|h| h.join().expect("mixed worker panicked"))
        .collect();

    assert!(results.iter().all(|r| matches!(r, Ok(()) | Err(BytesUnavailable))));
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 4);
    let held: Vec<Permit> = (0..4).map(|_| admitted(&adm, 25)).collect();
    assert_eq!(rejected(&adm, 1), BytesUnavailable);
    drop(held);
}

#[test]
fn concurrent_two_stage_churn_never_exceeds_either_ceiling() {
    const MAX_JOBS: usize = 3;
    const MAX_FILE: u64 = 10;
    const MAX_RESERVED: u64 = 25;
    const THREADS: usize = 8;
    const ITERS: usize = 2_000;

    let adm = Arc::new(admission(MAX_JOBS, MAX_FILE, MAX_RESERVED));
    // Shadow counters never exceed the true held totals: they grow only
    // after a reservation succeeds and shrink before the real one does.
    let live_jobs = Arc::new(AtomicUsize::new(0));
    let live_bytes = Arc::new(AtomicU64::new(0));
    let staged_ok = Arc::new(AtomicUsize::new(0));

    let handles: Vec<_> = (0..THREADS)
        .map(|t| {
            let adm = Arc::clone(&adm);
            let live_jobs = Arc::clone(&live_jobs);
            let live_bytes = Arc::clone(&live_bytes);
            let staged_ok = Arc::clone(&staged_ok);
            thread::spawn(move || {
                for i in 0..ITERS {
                    let total = ((t * 7 + i) % (MAX_FILE as usize + 1)) as u64;
                    // Stage one: slot only, before the "probe".
                    let mut permit = match adm.try_acquire(0) {
                        Ok(p) => p,
                        Err(TooManyJobs) => {
                            thread::yield_now();
                            continue;
                        }
                        Err(other) => panic!("unexpected try_acquire(0) rejection {other:?}"),
                    };
                    let jobs = live_jobs.fetch_add(1, Ordering::SeqCst) + 1;
                    assert!(jobs <= MAX_JOBS, "{jobs} live jobs > {MAX_JOBS}");

                    // Stage two: set the discovered weight.
                    match permit.reserve_total(total) {
                        Ok(()) => {
                            let bytes = live_bytes.fetch_add(total, Ordering::SeqCst) + total;
                            assert!(bytes <= MAX_RESERVED, "{bytes} live bytes > {MAX_RESERVED}");
                            staged_ok.fetch_add(1, Ordering::SeqCst);
                            thread::yield_now();
                            // Shrinking always fits; shadow first, then real.
                            let shrunk = total / 2;
                            live_bytes.fetch_sub(total - shrunk, Ordering::SeqCst);
                            if let Err(e) = permit.reserve_total(shrunk) {
                                panic!("shrinking {total} -> {shrunk} must succeed, got {e:?}");
                            }
                            thread::yield_now();
                            live_bytes.fetch_sub(shrunk, Ordering::SeqCst);
                        }
                        Err(BytesUnavailable) => thread::yield_now(),
                        Err(other) => panic!("unexpected reserve_total({total}) rejection {other:?}"),
                    }
                    live_jobs.fetch_sub(1, Ordering::SeqCst);
                    drop(permit); // releases the shrunk weight, not the probed total
                }
            })
        })
        .collect();
    for h in handles {
        h.join().expect("two-stage churn worker panicked");
    }

    assert!(staged_ok.load(Ordering::SeqCst) > 0, "churn staged nothing");
    // No leak in either direction after heavy contention.
    let a = admitted(&adm, 10);
    let b = admitted(&adm, 10);
    let mut c = admitted(&adm, 0);
    assert_eq!(rejected(&adm, 0), TooManyJobs);
    retotal(&mut c, 5);
    assert_eq!(retotal_rejected(&mut c, 6), BytesUnavailable);
    drop((a, b, c));
}
