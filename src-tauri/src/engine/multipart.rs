//! Multipart HTTP engine with dynamic work stealing (DL-01/02/04/05, SPEC §3.2).
//!
//! A [`Job`] is one download run over an already claimed, preallocated stage
//! ([`StagedPart`]). It owns the live segment table and drives up to
//! `connections` worker tasks over one shared `reqwest::Client` (the CORE-05B
//! policy client: no redirects, no proxy, no cookie store, no default
//! headers). An explicitly authorized browser hand-off (QA-02) adds its
//! pre-bound `Cookie` per request via [`JobParams::cookie`].
//!
//! Segments: `start`, `current` (next byte to fetch) and `end` (inclusive)
//! with `current`/`end` atomics; complete once `current > end`.
//!
//! Workers (see [`Job::spawn_workers`]):
//! 1. claim an idle, incomplete segment; otherwise **steal**: pick the active
//!    segment with the largest `rem = end - current`; if `rem >= 2 *
//!    MIN_SPLIT_SIZE` store `end = current + rem / 2` into it and start a new
//!    segment `[mid + 1, old_end]` on a fresh connection. Stealing only
//!    happens in [`TransferMode::Validated`] (strong ETag + `If-Match`), so
//!    ranges from different connections always come from the same entity.
//! 2. stream the range: every response head is validated by
//!    [`validate_partial_response`] (exact `Content-Range`, length, identity
//!    encoding, framing, `ETag` octet-equal to the probed strong tag) before
//!    any byte is written. Each chunk passes the per-task and global
//!    [`RateLimiter`]s, is cut at the segment's *current* `end` (which a steal
//!    may have lowered) and written with the bounded [`OffsetWriter`]; then
//!    `current` advances. A shrunk segment stops reading and drops its
//!    connection once it reaches its new end.
//! 3. failures: `429`/`503` halve the job's connection cap
//!    (`max(1, cap / 2)`) and back off; transport errors, truncated bodies and
//!    `5xx` retry with exponential backoff (1 s, 2 s, 4 s … max 30 s, plus
//!    jitter) from the segment's current offset, at most [`MAX_ATTEMPTS`]
//!    times without progress; `412`/ETag/`Content-Range` mismatches and `416`
//!    are `SourceChanged`, `403`/`410` `Expired`, write errors `Disk`. A fatal
//!    failure is recorded once and cancels every other worker.
//!
//! Benign overlap: a steal and the victim's in-flight chunk can race so that
//! the victim writes a few bytes past the new split point before it observes
//! the lowered `end`. Both connections are pinned to the same strong ETag and
//! write identical bytes at identical offsets, so the file content is
//! unaffected; coverage is preserved because the victim never stops before
//! its new end.
//!
//! Persistence is not done here: the owner periodically takes a
//! [`Job::snapshot`], calls [`Job::sync`] *after* the snapshot (so the stored
//! offsets never run ahead of durable data) and writes it to SQLite.

use std::sync::atomic::{AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use reqwest::header::{HeaderValue, ACCEPT_ENCODING, COOKIE, IF_MATCH, RANGE};
use reqwest::{StatusCode, Url};
use tauri::async_runtime::{self, JoinHandle};

use super::cancel::{CancelReason, CancelToken};
use super::rate_limit::RateLimiter;
use super::ranges::ByteRange;
use super::segment_transfer::{
    validate_full_response, validate_partial_response, ProtocolError, StrongEtag,
};
use super::staging::StagedPart;
use crate::db::{SegmentRow, SegmentState};

/// SPEC §3.2 constants.
pub const MIN_SPLIT_SIZE: u64 = 1_048_576;
pub const DEFAULT_CONNECTIONS: u32 = 8;
pub const MAX_CONNECTIONS: u32 = 32;

/// Consecutive failed attempts (without any byte written) a worker tolerates.
pub const MAX_ATTEMPTS: u32 = 6;
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// How the ranges of one job are fetched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferMode {
    /// `206` with a strong ETag: many segments, `If-Match`, resumable,
    /// work stealing.
    Validated(StrongEtag),
    /// `206` without a usable validator: one connection, one range, not
    /// resumable; a retry restarts from byte 0.
    SingleRange,
    /// Server ignored `Range` (`200` with a known length): one plain `GET`,
    /// not resumable; a retry restarts from byte 0.
    Full,
}

impl TransferMode {
    pub fn is_resumable(&self) -> bool {
        matches!(self, Self::Validated(_))
    }
}

/// Why a job failed. `code()` is the stable, non-echoing wire string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobFailure {
    /// The remote entity changed (412, ETag or Content-Range mismatch, 416).
    SourceChanged,
    /// 403 / 410 while downloading: the link expired.
    Expired,
    /// Network errors persisted past the retry budget.
    Network,
    /// The server violated the protocol in a way a retry cannot fix.
    Protocol,
    /// Writing the staged payload failed.
    Disk,
}

impl JobFailure {
    pub fn code(self) -> &'static str {
        match self {
            Self::SourceChanged => "SourceChanged",
            Self::Expired => "LinkExpired",
            Self::Network => "NetworkError",
            Self::Protocol => "ProtocolError",
            Self::Disk => "DiskError",
        }
    }

    /// The `downloads.status` this failure ends in.
    pub fn status(self) -> &'static str {
        match self {
            Self::Expired => "expired_link",
            _ => "failed",
        }
    }
}

fn state_code(state: SegmentState) -> u8 {
    match state {
        SegmentState::Idle => 0,
        SegmentState::Active => 1,
        SegmentState::Completed => 2,
        SegmentState::Error => 3,
    }
}

fn state_from(code: u8) -> SegmentState {
    match code {
        1 => SegmentState::Active,
        2 => SegmentState::Completed,
        3 => SegmentState::Error,
        _ => SegmentState::Idle,
    }
}

/// One live segment (see module docs).
#[derive(Debug)]
pub struct LiveSegment {
    pub index: u32,
    pub start: u64,
    current: AtomicU64,
    end: AtomicU64,
    state: AtomicU8,
}

impl LiveSegment {
    fn new(row: SegmentRow) -> Self {
        let state = if row.is_complete() {
            SegmentState::Completed
        } else {
            SegmentState::Idle
        };
        Self {
            index: row.index,
            start: row.start,
            current: AtomicU64::new(row.current),
            end: AtomicU64::new(row.end),
            state: AtomicU8::new(state_code(state)),
        }
    }

    pub fn current(&self) -> u64 {
        self.current.load(Ordering::SeqCst)
    }

    pub fn end(&self) -> u64 {
        self.end.load(Ordering::SeqCst)
    }

    pub fn state(&self) -> SegmentState {
        state_from(self.state.load(Ordering::SeqCst))
    }

    fn set_state(&self, state: SegmentState) {
        self.state.store(state_code(state), Ordering::SeqCst);
    }

    pub fn is_complete(&self) -> bool {
        self.current() > self.end()
    }

    /// `end - current`, or `None` once complete.
    fn remaining_span(&self) -> Option<u64> {
        self.end().checked_sub(self.current())
    }

    fn row(&self, final_snapshot: bool) -> SegmentRow {
        let current = self.current();
        let end = self.end();
        let mut state = self.state();
        if current > end {
            state = SegmentState::Completed;
        } else if final_snapshot && state == SegmentState::Active {
            state = SegmentState::Idle;
        }
        SegmentRow {
            index: self.index,
            start: self.start,
            current,
            end,
            state,
        }
    }
}

/// Everything a job run needs, prepared by its owner.
pub struct JobParams {
    pub url: Url,
    pub total: u64,
    pub mode: TransferMode,
    pub client: reqwest::Client,
    pub stage: StagedPart,
    pub segments: Vec<SegmentRow>,
    pub connections: u32,
    pub cancel: Arc<CancelToken>,
    pub task_limit: Arc<RateLimiter>,
    pub global_limit: Arc<RateLimiter>,
    /// QA-02 browser hand-off only: the sensitive `Cookie` value the owner
    /// obtained from `SessionCookies::header_for(&url)`. Sent on every
    /// request of this job (and only to `url`, which never changes);
    /// `None` keeps the cookie-free policy.
    pub cookie: Option<HeaderValue>,
}

pub struct Job {
    url: Url,
    total: u64,
    mode: TransferMode,
    client: reqwest::Client,
    cookie: Option<HeaderValue>,
    stage: StagedPart,
    segments: Mutex<Vec<Arc<LiveSegment>>>,
    connections: u32,
    max_workers: AtomicU32,
    running: AtomicU32,
    steals: AtomicU32,
    fatal: Mutex<Option<JobFailure>>,
    cancel: Arc<CancelToken>,
    task_limit: Arc<RateLimiter>,
    global_limit: Arc<RateLimiter>,
}

enum SegmentFailure {
    Cancelled,
    Throttled,
    Retry { progressed: bool },
    Fatal(JobFailure),
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Job {
    pub fn new(params: JobParams) -> Self {
        let connections = match params.mode {
            TransferMode::Validated(_) => params.connections.clamp(1, MAX_CONNECTIONS),
            _ => 1,
        };
        let segments = params
            .segments
            .into_iter()
            .map(|row| Arc::new(LiveSegment::new(row)))
            .collect();
        Self {
            url: params.url,
            total: params.total,
            mode: params.mode,
            client: params.client,
            cookie: params.cookie,
            stage: params.stage,
            segments: Mutex::new(segments),
            connections,
            max_workers: AtomicU32::new(connections),
            running: AtomicU32::new(0),
            steals: AtomicU32::new(0),
            fatal: Mutex::new(None),
            cancel: params.cancel,
            task_limit: params.task_limit,
            global_limit: params.global_limit,
        }
    }

    pub fn total(&self) -> u64 {
        self.total
    }

    pub fn stage(&self) -> &StagedPart {
        &self.stage
    }

    /// Number of successful work-stealing splits in this run.
    pub fn steals(&self) -> u32 {
        self.steals.load(Ordering::SeqCst)
    }

    /// Current connection cap (halved on 429/503).
    pub fn max_workers(&self) -> u32 {
        self.max_workers.load(Ordering::SeqCst)
    }

    pub fn take_fatal(&self) -> Option<JobFailure> {
        *lock(&self.fatal)
    }

    pub fn all_complete(&self) -> bool {
        lock(&self.segments).iter().all(|seg| seg.is_complete())
    }

    /// Bytes on disk across all segments (segments tile the file).
    pub fn downloaded(&self) -> u64 {
        lock(&self.segments)
            .iter()
            .map(|seg| seg.row(false).done_bytes())
            .sum()
    }

    /// Offsets of every segment. With `final_snapshot`, `active` is reported
    /// as `idle` (no worker is running any more).
    pub fn snapshot(&self, final_snapshot: bool) -> Vec<SegmentRow> {
        let mut rows: Vec<SegmentRow> = lock(&self.segments)
            .iter()
            .map(|seg| seg.row(final_snapshot))
            .collect();
        rows.sort_by_key(|row| row.index);
        rows
    }

    /// Flushes written payload data to storage. Blocking.
    pub fn sync(&self) -> std::io::Result<()> {
        self.stage.writer().sync_data()
    }

    /// Starts the workers. Every handle must be awaited by the owner.
    pub fn spawn_workers(self: &Arc<Self>) -> Vec<JoinHandle<()>> {
        let count = self.connections.max(1);
        (0..count)
            .map(|_| {
                self.running.fetch_add(1, Ordering::SeqCst);
                let job = Arc::clone(self);
                async_runtime::spawn(async move { job.worker().await })
            })
            .collect()
    }

    fn fail(&self, failure: JobFailure) {
        {
            let mut fatal = lock(&self.fatal);
            if fatal.is_none() {
                *fatal = Some(failure);
            }
        }
        self.cancel.cancel(CancelReason::Fault);
    }

    /// Idle incomplete segment first, otherwise a work-stealing split.
    fn claim(&self) -> Option<Arc<LiveSegment>> {
        let mut segments = lock(&self.segments);
        if let Some(seg) = segments
            .iter()
            .find(|seg| seg.state() == SegmentState::Idle && !seg.is_complete())
        {
            seg.set_state(SegmentState::Active);
            return Some(Arc::clone(seg));
        }
        if !matches!(self.mode, TransferMode::Validated(_)) {
            return None;
        }
        let victim = segments
            .iter()
            .filter(|seg| seg.state() == SegmentState::Active)
            .filter_map(|seg| seg.remaining_span().map(|rem| (rem, seg)))
            .max_by_key(|(rem, _)| *rem)
            .map(|(_, seg)| Arc::clone(seg))?;
        let current = victim.current();
        let old_end = victim.end();
        let rem = old_end.checked_sub(current)?;
        if rem < 2 * MIN_SPLIT_SIZE {
            return None;
        }
        let mid = current + rem / 2;
        victim.end.store(mid, Ordering::SeqCst);
        let index = segments.iter().map(|seg| seg.index).max().unwrap_or(0) + 1;
        let stolen = Arc::new(LiveSegment::new(SegmentRow {
            index,
            start: mid + 1,
            current: mid + 1,
            end: old_end,
            state: SegmentState::Active,
        }));
        stolen.set_state(SegmentState::Active);
        segments.push(Arc::clone(&stolen));
        self.steals.fetch_add(1, Ordering::SeqCst);
        Some(stolen)
    }

    /// Hands a segment back after its worker stopped working on it.
    fn release(&self, seg: &LiveSegment) {
        if !seg.is_complete() && !self.mode.is_resumable() {
            // Without a validator a partial range cannot be continued.
            seg.current.store(seg.start, Ordering::SeqCst);
        }
        seg.set_state(if seg.is_complete() {
            SegmentState::Completed
        } else {
            SegmentState::Idle
        });
    }

    async fn worker(self: Arc<Self>) {
        let mut attempts: u32 = 0;
        let mut counted = true;
        loop {
            if self.cancel.is_cancelled() {
                break;
            }
            let Some(seg) = self.claim() else {
                break;
            };
            match self.transfer(&seg).await {
                Ok(()) => {
                    attempts = 0;
                    self.release(&seg);
                }
                Err(SegmentFailure::Cancelled) => {
                    self.release(&seg);
                    break;
                }
                Err(SegmentFailure::Fatal(failure)) => {
                    self.release(&seg);
                    self.fail(failure);
                    break;
                }
                Err(SegmentFailure::Throttled) => {
                    self.release(&seg);
                    let cap = self
                        .max_workers
                        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |cap| {
                            Some((cap / 2).max(1))
                        })
                        .map(|old| (old / 2).max(1))
                        .unwrap_or(1);
                    attempts += 1;
                    if attempts > MAX_ATTEMPTS {
                        self.fail(JobFailure::Network);
                        break;
                    }
                    if !self.cancel.sleep(backoff(attempts)).await {
                        break;
                    }
                    // Leave if more workers run than the halved cap allows.
                    let left = self
                        .running
                        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |running| {
                            (running > cap).then(|| running - 1)
                        })
                        .is_ok();
                    if left {
                        counted = false;
                        break;
                    }
                }
                Err(SegmentFailure::Retry { progressed }) => {
                    self.release(&seg);
                    if progressed {
                        attempts = 0;
                    }
                    attempts += 1;
                    if attempts > MAX_ATTEMPTS {
                        self.fail(JobFailure::Network);
                        break;
                    }
                    if !self.cancel.sleep(backoff(attempts)).await {
                        break;
                    }
                }
            }
        }
        if counted {
            self.running.fetch_sub(1, Ordering::SeqCst);
        }
    }

    /// Streams one segment from its current offset to its (live) end.
    async fn transfer(&self, seg: &LiveSegment) -> Result<(), SegmentFailure> {
        let start = seg.current();
        let requested_end = seg.end();
        if start > requested_end {
            return Ok(());
        }
        let full = self.mode == TransferMode::Full;
        let validator = match &self.mode {
            TransferMode::Validated(etag) => Some(etag),
            _ => None,
        };

        let mut request = self
            .client
            .get(self.url.clone())
            .header(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
        if !full {
            let range = HeaderValue::try_from(format!("bytes={start}-{requested_end}"))
                .map_err(|_| SegmentFailure::Fatal(JobFailure::Protocol))?;
            request = request.header(RANGE, range);
        }
        if let Some(etag) = validator {
            let value = HeaderValue::from_str(etag.as_str())
                .map_err(|_| SegmentFailure::Fatal(JobFailure::Protocol))?;
            request = request.header(IF_MATCH, value);
        }
        // Authorized hand-off: the same cookies on every attempt (a retry is
        // never unauthenticated), always to the job's own fixed URL.
        if let Some(cookie) = &self.cookie {
            request = request.header(COOKIE, cookie.clone());
        }

        let mut response = match self.cancel.run(request.send()).await {
            None => return Err(SegmentFailure::Cancelled),
            // Error values can carry the URL: dropped, never logged.
            Some(Err(_)) => return Err(SegmentFailure::Retry { progressed: false }),
            Some(Ok(response)) => response,
        };

        let status = response.status();
        if status == StatusCode::TOO_MANY_REQUESTS || status == StatusCode::SERVICE_UNAVAILABLE {
            return Err(SegmentFailure::Throttled);
        }
        if status == StatusCode::FORBIDDEN || status == StatusCode::GONE {
            return Err(SegmentFailure::Fatal(JobFailure::Expired));
        }
        let head = if full {
            validate_full_response(status, response.headers(), self.total)
        } else {
            validate_partial_response(
                status,
                response.headers(),
                ByteRange {
                    start,
                    end: requested_end,
                },
                self.total,
                validator,
            )
        };
        head.map_err(classify)?;

        let writer = self.stage.writer();
        let mut received: u64 = 0;
        let mut progressed = false;
        loop {
            let chunk = match self.cancel.run(response.chunk()).await {
                None => return Err(SegmentFailure::Cancelled),
                Some(Err(_)) => return Err(SegmentFailure::Retry { progressed }),
                Some(Ok(None)) => break,
                Some(Ok(Some(chunk))) => chunk,
            };
            if chunk.is_empty() {
                continue;
            }
            let len = chunk.len() as u64;
            if !self.task_limit.acquire(len, &self.cancel).await
                || !self.global_limit.acquire(len, &self.cancel).await
            {
                return Err(SegmentFailure::Cancelled);
            }

            let current = seg.current();
            // Only this worker advances `current`, so it must sit exactly at
            // the stream position of this chunk.
            if current != start + received {
                return Err(SegmentFailure::Retry { progressed });
            }
            let end_now = seg.end();
            if current > end_now {
                // A steal moved our end below this point: done.
                return Ok(());
            }
            let allowed = end_now - current + 1;
            let take = len.min(allowed);
            let take_usize = usize::try_from(take).unwrap_or(chunk.len());
            writer
                .write_at(current, &chunk[..take_usize])
                .map_err(|_| SegmentFailure::Fatal(JobFailure::Disk))?;
            seg.current.store(current + take, Ordering::SeqCst);
            progressed = true;
            received += len;

            if take < len {
                return if end_now < requested_end {
                    // Stolen tail: stop and drop the connection.
                    Ok(())
                } else {
                    Err(SegmentFailure::Fatal(JobFailure::Protocol))
                };
            }
            if seg.is_complete() && end_now < requested_end {
                return Ok(());
            }
        }

        if seg.is_complete() {
            Ok(())
        } else {
            // Clean end of body before the range was complete: truncated.
            Err(SegmentFailure::Retry { progressed })
        }
    }
}

fn classify(err: ProtocolError) -> SegmentFailure {
    match err {
        ProtocolError::UnexpectedStatus(code) if code >= 500 => {
            SegmentFailure::Retry { progressed: false }
        }
        ProtocolError::UnexpectedStatus(416)
        | ProtocolError::PreconditionFailed
        | ProtocolError::MissingEtag
        | ProtocolError::EtagMismatch
        | ProtocolError::ContentRangeMismatch
        | ProtocolError::ContentLengthMismatch { .. } => {
            SegmentFailure::Fatal(JobFailure::SourceChanged)
        }
        ProtocolError::Truncated { .. } => SegmentFailure::Retry { progressed: false },
        _ => SegmentFailure::Fatal(JobFailure::Protocol),
    }
}

/// 1 s, 2 s, 4 s, 8 s … capped at 30 s, plus up to 250 ms of jitter.
fn backoff(attempt: u32) -> Duration {
    let exp = attempt.saturating_sub(1).min(5);
    let base = Duration::from_secs(1u64 << exp).min(MAX_BACKOFF);
    let jitter = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::from(d.subsec_nanos()) % 250)
        .unwrap_or(0);
    base + Duration::from_millis(jitter)
}

/// Initial segment plan for `total` bytes (`plan_ranges`, SPEC §3.2).
pub fn plan_segments(total: u64, connections: u32, split: bool) -> Vec<SegmentRow> {
    super::ranges::plan_ranges(total, connections as usize, split)
        .into_iter()
        .enumerate()
        .map(|(index, range)| {
            SegmentRow::fresh(u32::try_from(index).unwrap_or(u32::MAX), range.start, range.end)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_and_caps() {
        assert!(backoff(1) >= Duration::from_secs(1) && backoff(1) < Duration::from_millis(1250));
        assert!(backoff(2) >= Duration::from_secs(2));
        assert!(backoff(4) >= Duration::from_secs(8));
        assert!(backoff(20) <= Duration::from_millis(30_250));
    }

    #[test]
    fn plan_tiles_and_clamps() {
        let plan = plan_segments(512 << 20, 8, true);
        assert_eq!(plan.len(), 8);
        assert_eq!(plan[0].start, 0);
        assert_eq!(plan[7].end, (512 << 20) - 1);
        for pair in plan.windows(2) {
            assert_eq!(pair[0].end + 1, pair[1].start);
        }
        assert_eq!(plan_segments(512 << 20, 8, false).len(), 1);
        assert_eq!(plan_segments(0, 8, true).len(), 0);
    }
}
