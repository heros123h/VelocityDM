//! CORE-07A — download admission budget.
//!
//! Accounting-only primitive that caps simultaneous download jobs and the
//! total bytes reserved by those jobs. It never touches the filesystem, never
//! blocks waiting for capacity, and exposes no counters: callers learn about
//! capacity only through `try_acquire` outcomes.
//!
//! **What this measures.** The budget counts *admitted jobs* and *logical
//! bytes the caller declared it expects to write* (e.g. a probed
//! `Content-Length`). It does **not** query, track, or guarantee actual free
//! disk space, and it does not observe bytes really written. A successful
//! `try_acquire` means "within the configured policy", not "the volume has
//! room". Real free-space checks, if wanted, belong in a separate layer.
//!
//! Contract (specified by `admission_tests.rs`):
//!
//! * `Admission::new(max_jobs, max_file_bytes, max_reserved_bytes)` requires
//!   every limit to be positive and `max_file_bytes <= max_reserved_bytes`,
//!   otherwise `InvalidLimits`.
//! * `try_acquire(expected)` makes one atomic decision under one short lock
//!   and either reserves one job slot plus `expected` bytes, or rejects
//!   without changing any counter. `expected == 0` is valid and still
//!   occupies a job. Rejection precedence: `FileTooLarge`
//!   (expected > max_file_bytes), then `TooManyJobs`, then
//!   `BytesUnavailable` (reserved + expected would exceed
//!   max_reserved_bytes or overflow `u64`).
//! * `Permit` is owned, `Send + 'static`, not `Clone`, may outlive the
//!   `Admission` handle it came from, and returns its job slot and bytes on
//!   `Drop`. Release never panics, even if the lock was poisoned.
//!
//! CORE-07B — two-stage admission (contract pinned by `admission_tests.rs`;
//! **currently a deliberately failing RED stub**):
//!
//! * A job may reserve its slot with `try_acquire(0)` before the network
//!   probe, then call `Permit::reserve_total(total)` once the real size is
//!   known, before creating any staging file.
//! * `total` *replaces* the permit's current weight (it is not added to it)
//!   and may be larger or smaller than the old weight, including `0`.
//! * Rejection precedence: `FileTooLarge` (total > max_file_bytes, checked
//!   without the lock), then `BytesUnavailable` when
//!   `reserved - permit.old + total` underflows, overflows `u64`, or exceeds
//!   `max_reserved_bytes`. It never returns `TooManyJobs` or `InvalidLimits`.
//! * The whole decision is one short critical section with checked
//!   arithmetic. On success the global reserved bytes and the permit's
//!   weight are committed together; on failure neither changes.
//! * It never touches the job count: success does not consume another slot,
//!   failure does not release the held one.
//! * `Drop` releases the latest *successfully* reserved weight.
//!
//! Locking discipline: the single `Mutex<Usage>` is held only for a handful
//! of integer comparisons and checked additions/subtractions. No I/O, no
//! allocation, no user callbacks, and no panicking operation run while it is
//! held, so contention stays minimal and the counters are never left
//! half-updated.

use std::error::Error;
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// Why an admission configuration or request was rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdmissionError {
    /// A limit is zero, or `max_file_bytes > max_reserved_bytes`.
    InvalidLimits,
    /// Every job slot is currently held.
    TooManyJobs,
    /// The request alone exceeds the per-file ceiling.
    FileTooLarge,
    /// The request does not fit in the remaining reserved-byte budget
    /// (logical reservation, not physical free disk space).
    BytesUnavailable,
}

impl fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let msg = match self {
            AdmissionError::InvalidLimits => "invalid admission limits",
            AdmissionError::TooManyJobs => "too many simultaneous jobs",
            AdmissionError::FileTooLarge => "file exceeds per-file byte limit",
            AdmissionError::BytesUnavailable => "not enough reservable bytes available",
        };
        f.write_str(msg)
    }
}

impl Error for AdmissionError {}

/// Immutable configuration; read without the lock.
#[derive(Debug)]
struct Limits {
    max_jobs: usize,
    max_file_bytes: u64,
    max_reserved_bytes: u64,
}

/// Mutable usage; only ever touched under `Shared::usage`.
#[derive(Debug, Default)]
struct Usage {
    jobs: usize,
    reserved_bytes: u64,
}

#[derive(Debug)]
struct Shared {
    limits: Limits,
    usage: Mutex<Usage>,
}

impl Shared {
    /// Locks usage, recovering from poisoning. The counters are only mutated
    /// after every check has passed and no code under the lock can panic, so
    /// a poisoned guard still holds consistent values.
    fn lock_usage(&self) -> MutexGuard<'_, Usage> {
        self.usage.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Shared job/byte budget. Wrap in `Arc` to share across threads.
#[derive(Debug)]
pub struct Admission {
    shared: Arc<Shared>,
}

/// One admitted job. Holds one job slot and its reserved bytes until dropped.
/// The reserved weight can be replaced in place with
/// [`Permit::reserve_total`].
///
/// Deliberately not `Clone`: each permit releases exactly once.
#[must_use = "dropping a Permit immediately releases its job slot and bytes"]
pub struct Permit {
    shared: Arc<Shared>,
    bytes: u64,
}

impl fmt::Debug for Permit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Permit").field("bytes", &self.bytes).finish()
    }
}

impl Admission {
    /// Creates a budget. See the module docs for the validation rules.
    pub fn new(
        max_jobs: usize,
        max_file_bytes: u64,
        max_reserved_bytes: u64,
    ) -> Result<Self, AdmissionError> {
        if max_jobs == 0
            || max_file_bytes == 0
            || max_reserved_bytes == 0
            || max_file_bytes > max_reserved_bytes
        {
            return Err(AdmissionError::InvalidLimits);
        }
        Ok(Self {
            shared: Arc::new(Shared {
                limits: Limits {
                    max_jobs,
                    max_file_bytes,
                    max_reserved_bytes,
                },
                usage: Mutex::new(Usage::default()),
            }),
        })
    }

    /// Attempts to reserve one job slot plus `expected` logical bytes without
    /// waiting. On rejection no counter is changed.
    pub fn try_acquire(&self, expected: u64) -> Result<Permit, AdmissionError> {
        let limits = &self.shared.limits;

        // Limits are immutable, so this check needs no lock and cannot race.
        if expected > limits.max_file_bytes {
            return Err(AdmissionError::FileTooLarge);
        }

        {
            let mut usage = self.shared.lock_usage();

            if usage.jobs >= limits.max_jobs {
                return Err(AdmissionError::TooManyJobs);
            }
            let new_jobs = usage
                .jobs
                .checked_add(1)
                .ok_or(AdmissionError::TooManyJobs)?;

            let new_reserved = usage
                .reserved_bytes
                .checked_add(expected)
                .filter(|&total| total <= limits.max_reserved_bytes)
                .ok_or(AdmissionError::BytesUnavailable)?;

            // Commit both counters together; nothing above mutated state.
            usage.jobs = new_jobs;
            usage.reserved_bytes = new_reserved;
        }

        Ok(Permit {
            shared: Arc::clone(&self.shared),
            bytes: expected,
        })
    }
}

impl Permit {
    /// Atomically replaces this permit's reserved weight with `total`
    /// logical bytes (stage two of admission, after the size probe).
    ///
    /// Validates `total` against the per-file limit (no lock needed: limits
    /// are immutable), then under one short lock computes
    /// `reserved - self.bytes + total` with checked arithmetic and commits
    /// it together with `self.bytes = total`, or rejects with no change.
    /// Never changes the job count. Logical accounting only; this does not
    /// check physical disk space.
    ///
    /// Errors: `FileTooLarge` if `total > max_file_bytes`; otherwise
    /// `BytesUnavailable` if the new global total underflows, overflows
    /// `u64`, or exceeds `max_reserved_bytes`.
    pub fn reserve_total(&mut self, total: u64) -> Result<(), AdmissionError> {
        let limits = &self.shared.limits;

        // Limits are immutable, so this check needs no lock and cannot race.
        if total > limits.max_file_bytes {
            return Err(AdmissionError::FileTooLarge);
        }

        {
            let mut usage = self.shared.lock_usage();

            // Pure checked arithmetic: nothing here mutates state or panics.
            let new_reserved = usage
                .reserved_bytes
                .checked_sub(self.bytes)
                .and_then(|base| base.checked_add(total))
                .filter(|&sum| sum <= limits.max_reserved_bytes)
                .ok_or(AdmissionError::BytesUnavailable)?;

            // Commit global usage and the permit's weight together, still
            // under the lock, so `Drop` always releases exactly what is held.
            usage.reserved_bytes = new_reserved;
            self.bytes = total;
        }

        Ok(())
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        // Never panics: poisoning is recovered and subtraction saturates.
        // Saturation is unreachable by construction (each permit releases
        // exactly what it reserved, once), but must not panic during unwind.
        let mut usage = self.shared.lock_usage();
        usage.jobs = usage.jobs.saturating_sub(1);
        usage.reserved_bytes = usage.reserved_bytes.saturating_sub(self.bytes);
    }
}
