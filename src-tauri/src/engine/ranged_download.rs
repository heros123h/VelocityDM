//! First end-to-end internal ranged download into staging (CORE-06A, Wave 1).
//!
//! Internal only: not wired to IPC/Tauri commands. Sequential ranges are the
//! safe baseline; no parallelism, resume, retry, progress DB or publishing.
//! Job admission and file-size limits are downstream policy and are not
//! decided here; this module only clamps connections via
//! [`plan_ranges`](super::ranges::plan_ranges).
//!
//! Contract, in order (enforced by `ranged_download_tests.rs`):
//! 1. **URL policy.** `url` is checked with
//!    [`validate_download_url`](super::http_client::validate_download_url)
//!    before any network or filesystem access ([`RangedDownloadError::Policy`]).
//! 2. **Client.** One client from
//!    [`build_download_client`](super::http_client::build_download_client)
//!    with the conservative bounded defaults [`CONNECT_TIMEOUT`],
//!    [`READ_TIMEOUT`] and [`TOTAL_TIMEOUT`] (per request). No cookies,
//!    credentials or headers beyond what the existing APIs send. The client
//!    never follows redirects.
//! 3. **Probe once** with
//!    [`probe_with_identity`](super::http_probe::probe_with_identity).
//!    Transport failure: [`RangedDownloadError::Probe`]. A final URL other
//!    than the requested one (impossible under the no-redirect client, checked
//!    anyway): [`RangedDownloadError::Redirected`]. A decision other than
//!    `Ranged`: [`RangedDownloadError::NotRanged`]. `Ranged` without a usable
//!    strong ETag: [`RangedDownloadError::NoStrongEtag`]. All of these happen
//!    **before** the stage exists; nothing is created under `root`.
//! 4. **Plan** with [`plan_ranges`](super::ranges::plan_ranges)`(total,
//!    requested_connections, true)`, recomputed from the probed total. The
//!    plan is pure and is checked to tile `0..total` exactly (non-empty,
//!    contiguous, in order) before the stage is created
//!    ([`RangedDownloadError::InvalidPlan`]).
//! 5. **Stage.** [`StagedPart::create`](super::staging::StagedPart::create)
//!    claims `root/.velocitydm-{id}/payload.vdmpart`, preallocated to the
//!    probed total. `root` is caller-owned and must already exist. Any
//!    pre-existing artifact (collision) is never reused, opened or
//!    overwritten: [`RangedDownloadError::Stage`] with the OS error
//!    (`AlreadyExists` for an existing directory or file), and no segment
//!    request is sent. An invalid `id` is reported the same way
//!    (`InvalidInput`), still before any filesystem access.
//! 6. **Transfer** each range in order, sequentially, with
//!    [`transfer_segment_verified`](super::segment_transfer::transfer_segment_verified)
//!    against the probe's `final_url` and the probed strong ETag. The first
//!    failure stops the download: [`RangedDownloadError::Segment`] carrying
//!    the failed range. No retry, no restart.
//! 7. **Sync** the writer once (`sync_data`) after all ranges succeeded
//!    ([`RangedDownloadError::Sync`]).
//! 8. **Outcome.** `Ok(path)` with the owned `.vdmpart` payload path only
//!    after every range and the sync succeeded. Nothing is ever renamed or
//!    deleted: after any error past step 5 the staging artifact stays in
//!    place, incomplete, for explicitly scoped lifecycle handling. `Ok` means
//!    "staged and synced", not "published" or "complete" in any user-facing
//!    sense.
//!
//! Execution model: the whole operation after URL validation runs as **one**
//! bounded blocking task via `tauri::async_runtime::spawn_blocking`; that
//! worker drives the network futures with `tauri::async_runtime::block_on` on
//! Tauri's global runtime. All file I/O (stage creation, positional writes
//! inside the transfer future, sync) therefore happens on the blocking worker
//! thread, never on an async executor thread. The worker creates and solely
//! owns the `StagedPart`. The returned future only awaits the join handle. No
//! cancellation is claimed: if the awaiting caller is dropped, the worker
//! still runs to completion (each request is bounded by the client timeouts)
//! and keeps unique ownership of the stage until it finishes. A worker panic
//! or join failure surfaces as [`RangedDownloadError::Worker`].
//!
//! ## Parallel variant (CORE-06B, Wave 1)
//!
//! [`download_ranged_parallel`] takes the same parameters and returns the same
//! result and errors as [`download_ranged`]. Intended contract (enforced by
//! the `ranged_parallel_*` tests in `ranged_download_tests.rs`):
//! - Steps 1–5, 7 and 8 are unchanged: the same URL policy, dedicated client,
//!   single probe with signed identity, pre-stage plan check, exclusive stage,
//!   single final sync and unpublished `.vdmpart` outcome.
//! - Step 6 transfers the planned ranges **concurrently** through the same
//!   client, each with
//!   [`transfer_segment_verified`](super::segment_transfer::transfer_segment_verified)
//!   (`If-Match` with the probed strong ETag, exact disjoint `Range`), into
//!   the stage's single bounded [`OffsetWriter`](super::offset_writer::OffsetWriter).
//! - A fixed cap of at most 4 transfers in flight at once.
//! - Every transfer that was started is drained (awaited to completion)
//!   before the call returns, including after a failure. No retry, no
//!   restart, no cancellation API, no durable progress publication.
//! - Any failed range yields [`RangedDownloadError::Segment`] for that range;
//!   success is never reported, and the staging artifact stays in place,
//!   unpublished.
//!
//! Parallel execution model: steps 2–5 and 7–8 share the sequential helpers
//! and run on the same single `spawn_blocking` orchestrator, which creates
//! and solely owns the `StagedPart` and the client. Step 6 walks the plan in
//! order in **batches** of at most four ranges (fewer
//! when the plan is shorter). Each batch runs inside `std::thread::scope`:
//! one short-lived, named OS thread per range borrows the client, URL, ETag
//! and the stage's writer, and drives its own
//! `transfer_segment_verified` future with `tauri::async_runtime::block_on`.
//! These are plain threads outside any runtime context, so there is no nested
//! `block_on` on a runtime worker, and the synchronous positional writes never
//! run on an async executor thread; [`OffsetWriter`](super::offset_writer::OffsetWriter)
//! serializes seek+write internally. Every thread spawned for a batch is
//! joined before the batch result is examined, so no transfer is ever left
//! running after the call returns. If any range of a batch fails, no further
//! batch is scheduled and the first failure in plan order is returned (a
//! panicking transfer thread, or a thread that could not be spawned, surfaces
//! as [`RangedDownloadError::Worker`]). `sync_data` runs only after every
//! range of every batch succeeded.
//!
//! ## Admitted variant (CORE-07C, Wave 1)
//!
//! [`download_ranged_admitted`] is the crate-local, admission-checked entry
//! point to [`download_ranged_parallel`]: the same arguments plus a borrowed
//! [`Admission`](super::admission::Admission), the same result, and the same
//! errors plus [`RangedDownloadError::Admission`]. Not wired to IPC. Intended
//! contract (enforced by the `ranged_admission_*` tests):
//! 1. **URL policy** exactly as step 1 (pure; nothing reserved yet).
//! 2. **Job slot.** `admission.try_acquire(0)` reserves one job slot with zero
//!    bytes **before** any network or filesystem access and before the worker
//!    is spawned. Refusal is `Admission(TooManyJobs)`: no HTTP request is
//!    sent, nothing is created under `root`, no worker runs.
//! 3. **Ownership.** The owned `Permit` moves into the single blocking
//!    orchestrator and is held there until that worker returns, whatever the
//!    outcome. Dropping the awaiting future does not release it: the worker
//!    keeps the slot and bytes until all of its work (including drained
//!    transfers and the sync) has finished. The permit is released on every
//!    error path and on success, before the join handle resolves.
//! 4. **Probe** once and verify the strong identity exactly as step 3.
//! 5. **Byte reservation.** `permit.reserve_total(total)` with the probed
//!    total, atomically, after the identity checks and **before** the stage
//!    is created. Refusal is `Admission(FileTooLarge)` or
//!    `Admission(BytesUnavailable)`: only the probe was sent and nothing is
//!    created under `root`.
//! 6. Plan, stage, parallel transfer, sync and outcome exactly as the
//!    parallel variant.
//!
//! Implementation: the admitted worker shares `prepare` (through a reservation
//! hook called once with the probed total after the identity checks), the
//! parallel batch/drain loop and `finish` with [`download_ranged_parallel`];
//! only the slot acquisition and the permit ownership are added.
//!
//! **What the budget does and does not track.** The permit tracks only
//! *in-flight logical bytes*: the probed `Content-Length` of a job while its
//! worker is running. It does **not** check or reserve free disk space, does
//! not observe bytes actually written, and does **not** account for retained
//! stages: once the worker returns (including after a failure that leaves an
//! incomplete `.vdmpart` on disk), its bytes are released even though the
//! staging artifact still occupies the preallocated space. Disk-space and
//! retained-stage policy belong to separate layers. No cancellation API, no
//! deletion, no rename.
//!
//! The unchecked entry points [`download_ranged`] and
//! [`download_ranged_parallel`] remain for their existing tests; like the
//! admitted variant, none of them is exposed through IPC.

use std::fmt;
use std::io;
use std::path::PathBuf;
use std::thread;
use std::time::Duration;

use tauri::async_runtime;

use super::admission::{Admission, AdmissionError, Permit};
use super::http_client::{build_download_client, validate_download_url, ClientPolicyError};
use super::http_probe::probe_with_identity;
use super::probe::ProbeDecision;
use super::ranges::{plan_ranges, ByteRange};
use super::segment_transfer::{transfer_segment_verified, SegmentError, StrongEtag};
use super::staging::StagedPart;

/// Upper bound on range transfers in flight at once in
/// [`download_ranged_parallel`] (the batch size).
const MAX_PARALLEL_TRANSFERS: usize = 4;

/// Connect (and TLS handshake) timeout of the internal download client.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Idle read timeout; resets after every successful read.
pub const READ_TIMEOUT: Duration = Duration::from_secs(30);
/// Per-request deadline from connect until the body is fully read.
pub const TOTAL_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// Why [`download_ranged`] failed. See the module docs for when each occurs.
#[derive(Debug)]
pub enum RangedDownloadError {
    /// URL rejected by the CORE-05B policy, or the client could not be built.
    Policy(ClientPolicyError),
    /// The probe request failed at the transport level.
    Probe(reqwest::Error),
    /// The probe response URL differs from the requested URL. The client
    /// never follows redirects, so this is a defensive invariant check.
    Redirected,
    /// The probe did not classify the resource as `Ranged`.
    NotRanged(ProbeDecision),
    /// `Ranged`, but without exactly one usable strong `ETag`.
    NoStrongEtag,
    /// The recomputed range plan does not tile `0..total` exactly.
    InvalidPlan { total: u64 },
    /// Claiming the staging directory / payload failed (unmodified OS error).
    Stage(io::Error),
    /// Transferring `range` failed. Sequentially, later ranges were not
    /// attempted; in parallel, only ranges of the same batch may have run.
    Segment { range: ByteRange, source: SegmentError },
    /// The final `sync_data` of the payload failed.
    Sync(io::Error),
    /// The blocking worker panicked or could not be joined.
    Worker,
    /// Admission refused the job ([`download_ranged_admitted`] only):
    /// `TooManyJobs` before any I/O, or `FileTooLarge` / `BytesUnavailable`
    /// when the probed total could not be reserved (after the probe, before
    /// the stage exists).
    Admission(AdmissionError),
}

impl fmt::Display for RangedDownloadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Policy(err) => write!(f, "download policy: {err}"),
            Self::Probe(_) => f.write_str("probe request failed"),
            Self::Redirected => f.write_str("probe response came from a different URL"),
            Self::NotRanged(decision) => {
                write!(f, "resource is not range-capable ({decision:?})")
            }
            Self::NoStrongEtag => f.write_str("resource has no usable strong ETag"),
            Self::InvalidPlan { total } => {
                write!(f, "range plan does not cover exactly {total} bytes")
            }
            Self::Stage(_) => f.write_str("could not create the staging payload"),
            Self::Segment { range, .. } => {
                write!(f, "segment bytes {}-{} failed", range.start, range.end)
            }
            Self::Sync(_) => f.write_str("could not sync the staging payload"),
            Self::Worker => f.write_str("download worker failed"),
            Self::Admission(err) => write!(f, "download admission: {err}"),
        }
    }
}

impl std::error::Error for RangedDownloadError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Policy(err) => Some(err),
            Self::Probe(err) => Some(err),
            Self::Stage(err) | Self::Sync(err) => Some(err),
            Self::Admission(err) => Some(err),
            _ => None,
        }
    }
}

/// Download `url` into `root/.velocitydm-{id}/payload.vdmpart` using
/// sequential, ETag-verified ranges. See the module docs for the contract.
pub async fn download_ranged(
    url: reqwest::Url,
    root: PathBuf,
    id: String,
    requested_connections: usize,
) -> Result<PathBuf, RangedDownloadError> {
    // 1. Pure URL check: no network, no filesystem, no worker spawned.
    validate_download_url(&url).map_err(RangedDownloadError::Policy)?;

    // 2..8. One bounded blocking worker owns the client and the stage.
    async_runtime::spawn_blocking(move || run_worker(url, root, id, requested_connections))
        .await
        .unwrap_or_else(|_join_error| Err(RangedDownloadError::Worker))
}

/// Download `url` into `root/.velocitydm-{id}/payload.vdmpart` with the
/// planned ETag-verified ranges in flight concurrently. Same parameters,
/// result and errors as [`download_ranged`]; see the module docs (CORE-06B).
pub async fn download_ranged_parallel(
    url: reqwest::Url,
    root: PathBuf,
    id: String,
    requested_connections: usize,
) -> Result<PathBuf, RangedDownloadError> {
    // 1. Pure URL check: no network, no filesystem, no worker spawned.
    validate_download_url(&url).map_err(RangedDownloadError::Policy)?;

    // 2..8. One bounded blocking orchestrator owns the client and the stage;
    // step 6 fans out to scoped, always-joined transfer threads.
    async_runtime::spawn_blocking(move || {
        run_parallel_worker(url, root, id, requested_connections)
    })
    .await
    .unwrap_or_else(|_join_error| Err(RangedDownloadError::Worker))
}

/// Admission-checked [`download_ranged_parallel`] (CORE-07C): one job slot
/// before any I/O, the probed total reserved before the stage exists, and the
/// permit held by the blocking worker until it finishes. See the module docs.
///
/// The borrow of `admission` ends once the slot is acquired; the returned
/// future then only awaits the join handle, so dropping it never releases the
/// slot or bytes early (the worker owns the permit).
pub(crate) async fn download_ranged_admitted(
    admission: &Admission,
    url: reqwest::Url,
    root: PathBuf,
    id: String,
    requested_connections: usize,
) -> Result<PathBuf, RangedDownloadError> {
    // 1. Pure URL check: nothing reserved, no network, no filesystem.
    validate_download_url(&url).map_err(RangedDownloadError::Policy)?;

    // 2. One job slot with zero bytes, before any I/O and before the spawn.
    let permit = admission
        .try_acquire(0)
        .map_err(RangedDownloadError::Admission)?;

    // 3. The owned permit moves into the single blocking orchestrator and is
    // dropped there when it returns, on every path. If the closure never runs,
    // dropping it releases the permit as well.
    async_runtime::spawn_blocking(move || {
        run_admitted_worker(permit, url, root, id, requested_connections)
    })
    .await
    .unwrap_or_else(|_join_error| Err(RangedDownloadError::Worker))
}

/// Everything decided and claimed in steps 2–5, shared by both variants.
/// Owned exclusively by the blocking orchestrator thread.
struct Prepared {
    client: reqwest::Client,
    final_url: reqwest::Url,
    total: u64,
    etag: StrongEtag,
    ranges: Vec<ByteRange>,
    staged: StagedPart,
}

/// Sequential blocking worker body. Runs on a blocking-pool thread; network
/// futures are driven with `block_on`, file I/O happens directly on this
/// thread.
fn run_worker(
    url: reqwest::Url,
    root: PathBuf,
    id: String,
    requested_connections: usize,
) -> Result<PathBuf, RangedDownloadError> {
    let prepared = prepare(url, root, id, requested_connections)?;

    // 6. Sequential, ETag-verified transfer; first failure stops everything.
    for &range in &prepared.ranges {
        transfer_one(&prepared, range)?;
    }

    finish(prepared)
}

/// Parallel blocking orchestrator body (CORE-06B). Steps 2–5 and 7–8 are the
/// sequential ones; step 6 runs bounded batches of scoped transfer threads.
fn run_parallel_worker(
    url: reqwest::Url,
    root: PathBuf,
    id: String,
    requested_connections: usize,
) -> Result<PathBuf, RangedDownloadError> {
    let prepared = prepare(url, root, id, requested_connections)?;
    transfer_parallel_and_finish(prepared)
}

/// Admission-checked parallel orchestrator body (CORE-07C). Owns `permit`
/// for its whole run: the probed total is reserved after the identity checks
/// and before the stage exists, then steps 6–8 are exactly the parallel ones.
/// `permit` is dropped when this function returns, after every started
/// transfer has been joined and after the sync, on success and on every error.
fn run_admitted_worker(
    mut permit: Permit,
    url: reqwest::Url,
    root: PathBuf,
    id: String,
    requested_connections: usize,
) -> Result<PathBuf, RangedDownloadError> {
    let prepared = prepare_with(url, root, id, requested_connections, |total| {
        // 5. Replace the zero-byte reservation with the probed total.
        permit
            .reserve_total(total)
            .map_err(RangedDownloadError::Admission)
    })?;
    let outcome = transfer_parallel_and_finish(prepared);
    // Explicit: the slot and bytes are held until all work above is done.
    drop(permit);
    outcome
}

/// Steps 6–8 of the parallel variant, shared with the admitted variant.
fn transfer_parallel_and_finish(prepared: Prepared) -> Result<PathBuf, RangedDownloadError> {
    // 6. Batches of at most MAX_PARALLEL_TRANSFERS ranges, in plan order. A
    // failed batch stops scheduling; every started transfer is already joined.
    for batch in prepared.ranges.chunks(MAX_PARALLEL_TRANSFERS) {
        run_batch(&prepared, batch)?;
    }

    finish(prepared)
}

/// Run every range of `batch` concurrently, one scoped OS thread each, and
/// join all of them before returning. Returns the first failure in plan
/// order, if any.
fn run_batch(prepared: &Prepared, batch: &[ByteRange]) -> Result<(), RangedDownloadError> {
    thread::scope(|scope| {
        // Spawn phase. On a spawn failure, stop spawning; the threads already
        // started are still joined below.
        let mut handles = Vec::with_capacity(batch.len());
        let mut spawn_failed = false;
        for &range in batch {
            let spawned = thread::Builder::new()
                .name("velocitydm-range".to_owned())
                .spawn_scoped(scope, move || transfer_one(prepared, range));
            match spawned {
                Ok(handle) => handles.push(handle),
                Err(_) => {
                    spawn_failed = true;
                    break;
                }
            }
        }

        // Drain phase: join every started transfer before deciding anything.
        // Joining explicitly also keeps a thread panic from re-panicking the
        // scope; it is reported as a worker failure instead.
        let results: Vec<Result<(), RangedDownloadError>> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap_or(Err(RangedDownloadError::Worker)))
            .collect();

        for result in results {
            result?;
        }
        if spawn_failed {
            return Err(RangedDownloadError::Worker);
        }
        Ok(())
    })
}

/// Transfer one planned range into the stage, driving the network future on
/// Tauri's global runtime from the current (non-runtime) thread.
fn transfer_one(prepared: &Prepared, range: ByteRange) -> Result<(), RangedDownloadError> {
    async_runtime::block_on(transfer_segment_verified(
        &prepared.client,
        prepared.final_url.clone(),
        range,
        prepared.total,
        prepared.staged.writer(),
        &prepared.etag,
    ))
    .map_err(|source| RangedDownloadError::Segment { range, source })
}

/// Steps 7–8: sync once after every range succeeded, then hand back the
/// staged payload path. Nothing renamed, published or deleted.
fn finish(prepared: Prepared) -> Result<PathBuf, RangedDownloadError> {
    // 7. Durability before claiming the staged payload.
    prepared
        .staged
        .writer()
        .sync_data()
        .map_err(RangedDownloadError::Sync)?;

    // 8. The staged payload path.
    Ok(prepared.staged.path().to_path_buf())
}

/// Steps 2–5, shared by both variants: client, single probe, exact plan and
/// exclusive stage. Everything before the stage is decided without touching
/// the filesystem.
fn prepare(
    url: reqwest::Url,
    root: PathBuf,
    id: String,
    requested_connections: usize,
) -> Result<Prepared, RangedDownloadError> {
    prepare_with(url, root, id, requested_connections, |_total| Ok(()))
}

/// [`prepare`] with a `reserve` hook invoked exactly once with the probed
/// total, after the redirect, `Ranged` and strong-ETag checks and before the
/// plan and the stage. If it fails, nothing is created under `root`.
fn prepare_with(
    url: reqwest::Url,
    root: PathBuf,
    id: String,
    requested_connections: usize,
    reserve: impl FnOnce(u64) -> Result<(), RangedDownloadError>,
) -> Result<Prepared, RangedDownloadError> {
    // 2. Dedicated client: bounded timeouts, no redirects, proxy or cookies.
    let client = build_download_client(CONNECT_TIMEOUT, READ_TIMEOUT, TOTAL_TIMEOUT)
        .map_err(RangedDownloadError::Policy)?;

    // 3. Single probe; everything below is decided before the stage exists.
    let identity = async_runtime::block_on(probe_with_identity(&client, url.clone()))
        .map_err(RangedDownloadError::Probe)?;
    if identity.final_url != url {
        return Err(RangedDownloadError::Redirected);
    }
    let total = match identity.decision {
        ProbeDecision::Ranged { total } => total,
        other => return Err(RangedDownloadError::NotRanged(other)),
    };
    let etag = identity
        .strong_etag
        .ok_or(RangedDownloadError::NoStrongEtag)?;

    // Admitted variant only: reserve the strongly verified probed total
    // before anything is created (a no-op for the unchecked variants).
    reserve(total)?;

    // 4. Recompute the exact plan from the probed total (pure, pre-stage).
    let ranges = plan_ranges(total, requested_connections, true);
    if !tiles_exactly(&ranges, total) {
        return Err(RangedDownloadError::InvalidPlan { total });
    }

    // 5. Exclusive stage; a collision is refused, never reused.
    let staged = StagedPart::create(&root, &id, total).map_err(RangedDownloadError::Stage)?;

    Ok(Prepared {
        client,
        final_url: identity.final_url,
        total,
        etag,
        ranges,
        staged,
    })
}

/// `true` iff `ranges` is non-empty and covers `0..total` contiguously, in
/// order, with every range satisfying `start <= end < total`.
fn tiles_exactly(ranges: &[ByteRange], total: u64) -> bool {
    let mut next: u64 = 0;
    for range in ranges {
        if range.start != next || range.start > range.end || range.end >= total {
            return false;
        }
        // `range.end < total <= u64::MAX`, so this cannot overflow.
        next = range.end + 1;
    }
    !ranges.is_empty() && next == total
}
