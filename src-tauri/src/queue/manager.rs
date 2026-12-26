//! Download manager: queue slots, job lifecycle, durable progress and events
//! (Milestone A: DL-01/02/04/05/06, UI-05 slots, SPEC §3.1 state machine).
//!
//! One [`DownloadManager`] is managed by Tauri and shared by every command.
//! Nothing here blocks the caller for transfer work: `create` performs one
//! bounded probe, inserts the row and returns; transfers run on Tauri's async
//! runtime; file syncs, hashing and publication run on blocking threads.
//!
//! Lifecycle of one run (`drive`):
//! 1. The scheduler promotes `queued -> downloading` (compare-and-set) only
//!    while the queue has a free slot (`remaining_start_slots(max_concurrent,
//!    running, 0)`; the decision and the promotion happen under one lock).
//! 2. Identity check: one fresh `GET Range: bytes=0-0` probe. A run that
//!    continues existing progress requires `Ranged`, the stored total and the
//!    octet-identical stored strong ETag, a segment table that tiles the file,
//!    and the existing stage payload with exactly that length. Any mismatch
//!    fails the run (`SourceChanged` / `StageMissing` / `StateCorrupt`) instead
//!    of silently restarting or stitching two versions together. A run without
//!    progress re-plans from the fresh probe.
//! 3. Transfer via [`Job`] (work stealing, limits, retries). Every
//!    `flush_interval` the segment offsets are snapshotted, the payload is
//!    `sync_data`-ed, then the snapshot is written to SQLite.
//! 4. Pause / shutdown: workers stop at their next await, a final flush runs,
//!    then `pause_download.sql` (`downloading -> paused`). Delete stops without
//!    further writes. A killed process keeps the last periodic flush; startup
//!    recovery turns `downloading` into `paused` (resumable) or `failed`.
//! 5. Completion: sync, optional checksum (`verifying`), no-overwrite
//!    publication with numbered names (`file (1).zip`), staging removal,
//!    `completed`.
//!
//! Events: `state_changed` after every persisted transition and a `tick`
//! every `tick_interval` with all running downloads (none when idle).
//!
//! Milestone B media rows (`engine_kind` `hls_dash` / `ytdlp`, see
//! `drive_media`) share the queue, slots, events and the no-overwrite
//! publication, but run through [`MediaService`]:
//! `queued -> downloading` (stage 1 into a private stage next to the
//! destination) `-> merging` (remux / MP3 / post-processing, then an FFmpeg
//! playability check of the produced file) `-> completed` (numbered
//! hard-link publication, stage removed). Any failure or cancel removes the
//! stage, so a partial or unverified file is never visible under a real
//! name. Media runs are not resumable: pause/shutdown stop the sidecars
//! (whole process tree), discard the stage and persist `paused` with zero
//! progress; resume restarts from the beginning.
//!
//! QA-02 authorized browser hand-off ([`DownloadManager::create_authorized`]):
//! a multipart row whose browser cookies are held in memory only, keyed by
//! download id, bound to the row's exact URL, bounded
//! ([`MAX_SESSION_GRANTS`]) and expiring ([`ManagerConfig::session_ttl`]).
//! The probe, the identity check and every segment request (including
//! retries) carry them; nothing else ever does. The row only stores a
//! constant marker, so a run that would start without the grant (restart,
//! expiry, after a failure) fails with `HandoffAuthorizationRequired` before
//! any request instead of fetching unauthenticated.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::Url;
use tauri::async_runtime;

use super::admission_policy::remaining_start_slots;
use crate::db::{DownloadRow, SegmentRow, Store};
use crate::engine::cancel::{CancelReason, CancelToken, DoneSignal};
use crate::engine::checksum::{hash_file, ExpectedChecksum};
use crate::engine::finalize::{publish_numbered_synced_artifact, validate_filename};
use crate::engine::http_client::{build_download_client, validate_download_url};
use crate::engine::http_probe::probe_with_identity_authorized;
use crate::engine::multipart::{
    plan_segments, Job, JobParams, TransferMode, DEFAULT_CONNECTIONS, MAX_CONNECTIONS,
};
use crate::engine::probe::ProbeDecision;
use crate::engine::rate_limit::RateLimiter;
use crate::engine::segment_transfer::StrongEtag;
use crate::engine::session_cookies::SessionCookies;
use crate::engine::staging::StagedPart;
use crate::media::formats::is_safe_format_id;
use crate::media::router::Engine;
use crate::media::service::{MediaJob, MediaOutput, MediaPhase, MediaProgress, MediaService, PhaseFn};
use crate::media::{stage as media_stage, MediaError};

/// `settings` key holding the global limit in bytes per second.
const GLOBAL_LIMIT_KEY: &str = "globalSpeedLimitBps";
/// QA-02 default for [`ManagerConfig::session_ttl`].
const SESSION_TTL: Duration = Duration::from_secs(30 * 60);
/// QA-02: authorized hand-off downloads holding browser cookies at once.
pub const MAX_SESSION_GRANTS: usize = 16;
/// Default queue (seeded by the frozen migration).
pub const MAIN_QUEUE: &str = "main";

/// Stable, non-echoing error codes. None of them carries request data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagerError {
    InvalidUrl,
    InvalidFileName,
    InvalidSaveDir,
    InvalidConnections,
    InvalidQueue,
    InvalidChecksum,
    InvalidSpeedLimit,
    ProbeFailed,
    ProbeRejected,
    UnknownSizeNotSupported,
    NotFound,
    NotResumable,
    InvalidState,
    Storage,
    /// QA-02: the browser authorization of a hand-off is missing, expired,
    /// for another URL, or was lost (restart). A fresh hand-off is needed.
    AuthorizationRequired,
    /// QA-02: too many authorized hand-off downloads held in memory.
    AuthorizationBusy,
}

impl ManagerError {
    pub fn code(self) -> &'static str {
        match self {
            Self::AuthorizationRequired => "HandoffAuthorizationRequired",
            Self::AuthorizationBusy => "HandoffBusy",
            Self::InvalidUrl => "InvalidUrl",
            Self::InvalidFileName => "InvalidFileName",
            Self::InvalidSaveDir => "InvalidSaveDir",
            Self::InvalidConnections => "InvalidConnections",
            Self::InvalidQueue => "InvalidQueue",
            Self::InvalidChecksum => "InvalidChecksum",
            Self::InvalidSpeedLimit => "InvalidSpeedLimit",
            Self::ProbeFailed => "ProbeFailed",
            Self::ProbeRejected => "ProbeRejected",
            Self::UnknownSizeNotSupported => "UnknownSizeNotSupported",
            Self::NotFound => "NotFound",
            Self::NotResumable => "NotResumable",
            Self::InvalidState => "InvalidState",
            Self::Storage => "StorageError",
        }
    }
}

impl From<rusqlite::Error> for ManagerError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}

/// A validated create request (the IPC layer maps the frozen DTO onto this).
#[derive(Debug, Clone)]
pub struct NewDownload {
    pub url: Url,
    pub page_url: Option<String>,
    pub file_name: String,
    pub save_dir: PathBuf,
    /// Frozen `DownloadCategory` wire value.
    pub category: String,
    pub max_connections: Option<u32>,
    pub queue_id: Option<String>,
    pub expected_checksum: Option<ExpectedChecksum>,
    pub start_immediately: bool,
}

/// A validated media create request (Milestone B). The IPC layer already
/// checked that `format_id` was offered by a probe of exactly `url`.
#[derive(Debug, Clone)]
pub struct NewMediaDownload {
    pub url: Url,
    pub page_url: Option<String>,
    /// Final published name (`<stem>.<mp4|mp3>`).
    pub file_name: String,
    pub save_dir: PathBuf,
    pub category: String,
    pub engine: Engine,
    pub format_id: String,
    pub queue_id: Option<String>,
    pub start_immediately: bool,
}

/// Row plus live progress, the source of every `DownloadItemDto`.
#[derive(Debug, Clone)]
pub struct DownloadSnapshot {
    pub row: DownloadRow,
    pub segments: Vec<SegmentRow>,
    pub speed_bps: f64,
    pub eta_seconds: Option<f64>,
}

/// Where lifecycle and progress events go (Tauri in the app, a recorder in
/// tests).
pub trait EventSink: Send + Sync + 'static {
    fn state_changed(&self, snapshot: DownloadSnapshot);
    fn tick(&self, snapshots: Vec<DownloadSnapshot>);
}

#[derive(Debug, Clone)]
pub struct ManagerConfig {
    pub connect_timeout: Duration,
    pub read_timeout: Duration,
    pub total_timeout: Duration,
    pub flush_interval: Duration,
    pub tick_interval: Duration,
    /// Milestone B media engines; `None` makes media rows fail with
    /// `MediaToolsUnavailable`.
    pub media: Option<MediaService>,
    /// QA-02: how long after an authorized create a run may still start
    /// with the hand-off's in-memory browser cookies. A run already started
    /// keeps them until it ends; a later start needs a fresh hand-off.
    pub session_ttl: Duration,
}

impl Default for ManagerConfig {
    fn default() -> Self {
        Self {
            session_ttl: SESSION_TTL,
            // SPEC §5.1: connect 15 s, read stall 30 s.
            connect_timeout: Duration::from_secs(15),
            read_timeout: Duration::from_secs(30),
            // Per request; a stalled body is caught by the read timeout.
            total_timeout: Duration::from_secs(24 * 60 * 60),
            // SPEC §3.2 item 4 / §4.2 events.
            flush_interval: Duration::from_millis(500),
            tick_interval: Duration::from_millis(200),
            media: None,
        }
    }
}

#[derive(Debug, Default)]
struct SpeedMeter {
    last_bytes: u64,
    last_at: Option<Instant>,
    ema: f64,
    primed: bool,
}

impl SpeedMeter {
    fn sample(&mut self, bytes: u64, total: u64) -> (f64, Option<f64>) {
        let now = Instant::now();
        match self.last_at {
            Some(at) => {
                let dt = now.duration_since(at).as_secs_f64();
                if dt >= 0.05 {
                    let delta = bytes.saturating_sub(self.last_bytes) as f64;
                    let instant = delta / dt;
                    self.ema = if self.primed {
                        0.3 * instant + 0.7 * self.ema
                    } else {
                        instant
                    };
                    self.primed = true;
                    self.last_at = Some(now);
                    self.last_bytes = bytes;
                }
            }
            None => {
                self.last_at = Some(now);
                self.last_bytes = bytes;
            }
        }
        let eta = (self.ema >= 1.0).then(|| total.saturating_sub(bytes) as f64 / self.ema);
        (self.ema, eta)
    }
}

struct ActiveJob {
    id: String,
    queue_id: String,
    token: Arc<CancelToken>,
    limiter: Arc<RateLimiter>,
    live: Mutex<Option<Arc<Job>>>,
    meta: Mutex<DownloadRow>,
    speed: Mutex<SpeedMeter>,
    /// Live progress of a running media job (Milestone B).
    media: Mutex<Option<Arc<MediaProgress>>>,
    done: DoneSignal,
}

impl ActiveJob {
    fn live_snapshot(&self) -> Option<DownloadSnapshot> {
        if let Some(media) = lock(&self.media).clone() {
            let downloaded = media.downloaded();
            let total = media.total();
            let (speed_bps, meter_eta) = lock(&self.speed).sample(downloaded, total.unwrap_or(downloaded));
            let eta_seconds = media
                .eta_seconds()
                .or(if total.is_some() { meter_eta } else { None });
            let mut row = lock(&self.meta).clone();
            row.downloaded_bytes = downloaded;
            row.total_bytes = total;
            return Some(DownloadSnapshot {
                row,
                segments: Vec::new(),
                speed_bps,
                eta_seconds,
            });
        }
        let live = lock(&self.live).clone()?;
        let segments = live.snapshot(false);
        let downloaded: u64 = segments.iter().map(SegmentRow::done_bytes).sum();
        let (speed_bps, eta_seconds) = lock(&self.speed).sample(downloaded, live.total());
        let mut row = lock(&self.meta).clone();
        row.downloaded_bytes = downloaded;
        row.total_bytes = Some(live.total());
        Some(DownloadSnapshot {
            row,
            segments,
            speed_bps,
            eta_seconds,
        })
    }
}

enum Outcome {
    Completed,
    /// `started` = the transfer phase began (workers ran).
    Cancelled(CancelReason, bool),
    Failed {
        code: &'static str,
        status: &'static str,
    },
}

fn failed(code: &'static str) -> Outcome {
    Outcome::Failed {
        code,
        status: "failed",
    }
}

/// QA-02: the browser cookies of one authorized hand-off download, memory
/// only (never persisted, never in a snapshot, event or error).
struct SessionGrant {
    cookies: SessionCookies,
    /// Runs may start until then.
    expires: Instant,
}

struct Inner {
    store: Store,
    config: ManagerConfig,
    global_limit: Arc<RateLimiter>,
    sink: Arc<dyn EventSink>,
    active: Mutex<HashMap<String, Arc<ActiveJob>>>,
    /// Download id -> browser authorization (see [`SessionGrant`]).
    sessions: Mutex<HashMap<String, SessionGrant>>,
    closing: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// Random RFC 4122 v4-shaped id (`[0-9a-f-]`, valid as a staging id).
fn new_download_id() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut words = [0u64; 2];
    for (i, word) in words.iter_mut().enumerate() {
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_u64(n);
        hasher.write_u64(nanos);
        hasher.write_u32(std::process::id());
        hasher.write_usize(i);
        *word = hasher.finish();
    }
    let hi = (words[0] & 0xffff_ffff_ffff_0fff) | 0x0000_0000_0000_4000;
    let lo = (words[1] & 0x3fff_ffff_ffff_ffff) | 0x8000_0000_0000_0000;
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        hi >> 32,
        (hi >> 16) & 0xffff,
        hi & 0xffff,
        lo >> 48,
        lo & 0xffff_ffff_ffff
    )
}

/// `true` iff `segments` (any order) tile `0..total` exactly.
fn tiles(segments: &[SegmentRow], total: u64) -> bool {
    let mut sorted: Vec<&SegmentRow> = segments.iter().collect();
    sorted.sort_by_key(|seg| seg.start);
    let mut next = 0u64;
    for seg in sorted {
        if seg.start != next || seg.end < seg.start || seg.end >= total {
            return false;
        }
        next = seg.end + 1;
    }
    next == total
}

/// Reopens the stage for continued progress, or (re)creates it for a fresh
/// run. Only this download's own `.velocitydm-{id}` artifact is touched.
fn open_stage(root: &Path, id: &str, total: u64, progress: bool) -> Result<StagedPart, &'static str> {
    let dir = StagedPart::directory(root, id).map_err(|_| "StageInvalid")?;
    match fs::symlink_metadata(&dir) {
        Ok(_) => match StagedPart::reopen(root, id, total) {
            Ok(stage) => Ok(stage),
            Err(_) if !progress => {
                StagedPart::remove(root, id).map_err(|_| "StageInvalid")?;
                StagedPart::create(root, id, total).map_err(|_| "StageCreateFailed")
            }
            Err(_) => Err("StageMissing"),
        },
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if progress {
                Err("StageMissing")
            } else {
                StagedPart::create(root, id, total).map_err(|_| "StageCreateFailed")
            }
        }
        Err(_) => Err("StageInvalid"),
    }
}

/// A published name is removable only as a plain single path component.
fn is_single_component(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', ':'])
}

#[derive(Clone)]
pub struct DownloadManager {
    inner: Arc<Inner>,
}

impl DownloadManager {
    /// Opens the database at `db_path` (parent must exist), recovers runs that
    /// a previous process left behind, starts the tick loop and the queue.
    pub fn open(
        db_path: &Path,
        sink: Arc<dyn EventSink>,
        config: ManagerConfig,
    ) -> Result<Self, ManagerError> {
        let store = Store::open(db_path)?;
        store.recover_interrupted()?;
        let global = store
            .setting(GLOBAL_LIMIT_KEY)?
            .and_then(|value| value.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let tick_interval = config.tick_interval;
        let inner = Arc::new(Inner {
            store,
            config,
            global_limit: Arc::new(RateLimiter::new(global)),
            sink,
            active: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            closing: AtomicBool::new(false),
        });
        async_runtime::spawn(tick_loop(Arc::downgrade(&inner), tick_interval));
        inner.schedule();
        Ok(Self { inner })
    }

    /// Validates, probes once, persists the new row and hands it to the
    /// queue. Returns the persisted record (`queued`, or `downloading` when a
    /// slot was free).
    pub async fn create(&self, new: NewDownload) -> Result<DownloadSnapshot, ManagerError> {
        self.create_inner(new, None).await
    }

    /// QA-02: [`create`](Self::create) for an explicitly authorized browser
    /// hand-off. `session` must be bound to exactly `new.url`
    /// (`AuthorizationRequired` otherwise, before any network activity).
    /// The probe and every request of every run send its cookies, and only
    /// to that URL (no redirects are followed). The row is persisted with
    /// the non-secret browser-session marker and the cookies stay in memory
    /// for at most [`ManagerConfig::session_ttl`]; a run that would start
    /// without them (expired, restart, failed earlier) fails with
    /// `HandoffAuthorizationRequired` instead of fetching unauthenticated.
    pub async fn create_authorized(
        &self,
        new: NewDownload,
        session: SessionCookies,
    ) -> Result<DownloadSnapshot, ManagerError> {
        self.create_inner(new, Some(session)).await
    }

    async fn create_inner(
        &self,
        new: NewDownload,
        session: Option<SessionCookies>,
    ) -> Result<DownloadSnapshot, ManagerError> {
        let inner = &self.inner;
        validate_download_url(&new.url).map_err(|_| ManagerError::InvalidUrl)?;
        let cookie = match &session {
            Some(session) => Some(
                session
                    .header_for(&new.url)
                    .ok_or(ManagerError::AuthorizationRequired)?,
            ),
            None => None,
        };
        validate_filename(&new.file_name).map_err(|_| ManagerError::InvalidFileName)?;
        if !new.save_dir.is_absolute() {
            return Err(ManagerError::InvalidSaveDir);
        }
        let save_dir_str = new
            .save_dir
            .to_str()
            .ok_or(ManagerError::InvalidSaveDir)?
            .to_owned();
        match fs::metadata(&new.save_dir) {
            Ok(meta) if meta.is_dir() => {}
            _ => return Err(ManagerError::InvalidSaveDir),
        }
        let connections = new.max_connections.unwrap_or(DEFAULT_CONNECTIONS);
        if !(1..=MAX_CONNECTIONS).contains(&connections) {
            return Err(ManagerError::InvalidConnections);
        }
        let queue_id = new.queue_id.clone().unwrap_or_else(|| MAIN_QUEUE.to_owned());
        if inner.store.queue_max_concurrent(&queue_id)?.is_none() {
            return Err(ManagerError::InvalidQueue);
        }

        // One bounded probe on the policy client (no redirects/cookie
        // store/proxy); an authorized hand-off adds its bound cookies.
        let client = build_download_client(
            inner.config.connect_timeout,
            inner.config.read_timeout,
            inner.config.total_timeout,
        )
        .map_err(|_| ManagerError::ProbeFailed)?;
        let identity = probe_with_identity_authorized(&client, new.url.clone(), cookie)
            .await
            .map_err(|_| ManagerError::ProbeFailed)?;
        drop(client);
        if identity.final_url != new.url {
            return Err(ManagerError::ProbeRejected);
        }
        let (total, etag) = match identity.decision {
            ProbeDecision::Ranged { total } => (total, identity.strong_etag),
            ProbeDecision::Single { total: Some(total) } => (total, None),
            ProbeDecision::Empty => (0, None),
            ProbeDecision::Single { total: None } => {
                return Err(ManagerError::UnknownSizeNotSupported)
            }
            ProbeDecision::Reject => return Err(ManagerError::ProbeRejected),
        };
        let resumable = etag.is_some();
        let segments = plan_segments(total, connections, resumable);

        let row = DownloadRow {
            id: new_download_id(),
            url: new.url.as_str().to_owned(),
            page_url: new.page_url,
            file_name: new.file_name,
            save_dir: save_dir_str,
            category: new.category,
            engine_kind: "multipart".to_owned(),
            status: "queued".to_owned(),
            total_bytes: Some(total),
            downloaded_bytes: 0,
            resumable,
            max_connections: connections,
            speed_limit_bps: 0,
            queue_id,
            expected_checksum: new.expected_checksum.as_ref().map(ExpectedChecksum::to_wire),
            computed_checksum: None,
            etag: etag.as_ref().map(|tag| tag.as_str().to_owned()),
            error_message: None,
            created_at: now_ms(),
            completed_at: None,
        };
        let id = row.id.clone();
        match session {
            None => inner.store.insert_download(&row, &segments)?,
            Some(cookies) => {
                // Granted before the row exists, so a concurrent scheduler
                // pass can never start it without its authorization.
                inner.grant_session(&id, cookies)?;
                if let Err(err) = inner
                    .store
                    .insert_download_requiring_browser_session(&row, &segments)
                {
                    lock(&inner.sessions).remove(&id);
                    return Err(err.into());
                }
            }
        }
        inner.emit_state(&id);
        // "Start now" and "add to queue" both enter the queue; it starts the
        // job as soon as a slot is free (queue start/stop is not part of A).
        let _ = new.start_immediately;
        inner.schedule();
        inner.snapshot_of(&id).ok_or(ManagerError::Storage)
    }

    /// Persists a media download (Milestone B) and hands it to the queue.
    /// No network access here: the format was validated against the probe
    /// by the caller and the run itself re-reads the manifest.
    pub fn create_media(&self, new: NewMediaDownload) -> Result<DownloadSnapshot, ManagerError> {
        let inner = &self.inner;
        validate_download_url(&new.url).map_err(|_| ManagerError::InvalidUrl)?;
        validate_filename(&new.file_name).map_err(|_| ManagerError::InvalidFileName)?;
        if new.engine == Engine::Multipart || !is_safe_format_id(&new.format_id) {
            return Err(ManagerError::InvalidState);
        }
        if !new.save_dir.is_absolute() {
            return Err(ManagerError::InvalidSaveDir);
        }
        let save_dir_str = new
            .save_dir
            .to_str()
            .ok_or(ManagerError::InvalidSaveDir)?
            .to_owned();
        match fs::metadata(&new.save_dir) {
            Ok(meta) if meta.is_dir() => {}
            _ => return Err(ManagerError::InvalidSaveDir),
        }
        let queue_id = new.queue_id.clone().unwrap_or_else(|| MAIN_QUEUE.to_owned());
        if inner.store.queue_max_concurrent(&queue_id)?.is_none() {
            return Err(ManagerError::InvalidQueue);
        }
        let row = DownloadRow {
            id: new_download_id(),
            url: new.url.as_str().to_owned(),
            page_url: new.page_url,
            file_name: new.file_name,
            save_dir: save_dir_str,
            category: new.category,
            engine_kind: new.engine.as_str().to_owned(),
            status: "queued".to_owned(),
            total_bytes: None,
            downloaded_bytes: 0,
            resumable: false,
            max_connections: DEFAULT_CONNECTIONS,
            speed_limit_bps: 0,
            queue_id,
            expected_checksum: None,
            computed_checksum: None,
            etag: None,
            error_message: None,
            created_at: now_ms(),
            completed_at: None,
        };
        inner.store.insert_media_download(&row, &new.format_id)?;
        let id = row.id.clone();
        inner.emit_state(&id);
        let _ = new.start_immediately;
        inner.schedule();
        inner.snapshot_of(&id).ok_or(ManagerError::Storage)
    }

    /// Every persisted download, oldest first, with live progress.
    pub fn list(&self) -> Result<Vec<DownloadSnapshot>, ManagerError> {
        let rows = self.inner.store.list_downloads()?;
        Ok(rows
            .into_iter()
            .filter_map(|row| self.inner.snapshot_of(&row.id))
            .collect())
    }

    pub fn get(&self, id: &str) -> Result<DownloadSnapshot, ManagerError> {
        self.inner.snapshot_of(id).ok_or(ManagerError::NotFound)
    }

    /// Pauses a running or queued download. A running one returns only after
    /// its workers stopped, offsets were synced and `paused` was persisted.
    pub async fn pause(&self, id: &str) -> Result<(), ManagerError> {
        let inner = &self.inner;
        let row = inner.store.get_download(id)?.ok_or(ManagerError::NotFound)?;
        let active = lock(&inner.active).get(id).cloned();
        if let Some(active) = active {
            // Media runs are never resumable but always pausable: the run is
            // stopped, its stage discarded and it restarts on resume.
            if !row.resumable && row.engine_kind == "multipart" {
                return Err(ManagerError::NotResumable);
            }
            active.token.cancel(CancelReason::Pause);
            active.done.wait().await;
        }
        let row = inner.store.get_download(id)?.ok_or(ManagerError::NotFound)?;
        match row.status.as_str() {
            "paused" => Ok(()),
            "queued" => {
                if inner.store.transition(id, "queued", "paused", None)? {
                    inner.emit_state(id);
                    Ok(())
                } else {
                    Err(ManagerError::InvalidState)
                }
            }
            _ => Err(ManagerError::InvalidState),
        }
    }

    /// Re-queues a paused download (`resume_download.sql`) or retries a failed
    /// one. Identity is re-verified when the scheduler starts it. A
    /// non-resumable download restarts from byte 0.
    pub fn resume(&self, id: &str) -> Result<(), ManagerError> {
        let inner = &self.inner;
        let row = inner.store.get_download(id)?.ok_or(ManagerError::NotFound)?;
        let requeued = match row.status.as_str() {
            "paused" => {
                if inner.store.resume_transition(id)? {
                    true
                } else if !row.resumable {
                    inner.restart_from_zero(&row)?;
                    inner.store.transition(id, "paused", "queued", None)?
                } else {
                    false
                }
            }
            "failed" => {
                if !row.resumable {
                    inner.restart_from_zero(&row)?;
                }
                inner.store.transition(id, "failed", "queued", None)?
            }
            "queued" | "downloading" | "merging" | "verifying" => return Ok(()),
            _ => return Err(ManagerError::InvalidState),
        };
        if !requeued {
            return Err(ManagerError::InvalidState);
        }
        inner.emit_state(id);
        inner.schedule();
        Ok(())
    }

    /// Stops (if running) and removes a download. The internal staging
    /// payload is always removed; the published file only with `delete_file`
    /// and only for a completed download.
    pub async fn delete(&self, id: &str, delete_file: bool) -> Result<(), ManagerError> {
        let inner = &self.inner;
        let row = inner.store.get_download(id)?.ok_or(ManagerError::NotFound)?;
        let active = lock(&inner.active).get(id).cloned();
        if let Some(active) = active {
            active.token.cancel(CancelReason::Delete);
            active.done.wait().await;
        }
        let row = inner.store.get_download(id)?.unwrap_or(row);
        inner.store.delete_download(id)?;
        lock(&inner.sessions).remove(id);
        let save_dir = PathBuf::from(&row.save_dir);
        let stage_id = id.to_owned();
        let completed = row.status == "completed";
        let file_name = row.file_name.clone();
        let _ = async_runtime::spawn_blocking(move || {
            let _ = StagedPart::remove(&save_dir, &stage_id);
            let _ = media_stage::remove_stage(&save_dir, &stage_id);
            if delete_file && completed && is_single_component(&file_name) {
                let path = save_dir.join(&file_name);
                if fs::symlink_metadata(&path).map(|m| m.is_file()).unwrap_or(false) {
                    let _ = fs::remove_file(&path);
                }
            }
        })
        .await;
        inner.schedule();
        Ok(())
    }

    /// Global limit in bytes per second (`0` = unlimited), persisted.
    pub fn set_global_limit(&self, bytes_per_sec: u64) -> Result<(), ManagerError> {
        self.inner
            .store
            .set_setting(GLOBAL_LIMIT_KEY, &bytes_per_sec.to_string())?;
        self.inner.global_limit.set_limit(bytes_per_sec);
        Ok(())
    }

    pub fn global_limit(&self) -> u64 {
        self.inner.global_limit.limit()
    }

    /// Per-download limit in bytes per second (`0` = none), persisted and
    /// applied to a running transfer within one limiter quantum.
    pub fn set_task_limit(&self, id: &str, bytes_per_sec: u64) -> Result<(), ManagerError> {
        if !self.inner.store.set_speed_limit(id, bytes_per_sec)? {
            return Err(ManagerError::NotFound);
        }
        if let Some(active) = lock(&self.inner.active).get(id).cloned() {
            active.limiter.set_limit(bytes_per_sec);
            lock(&active.meta).speed_limit_bps = bytes_per_sec;
        }
        self.inner.emit_state(id);
        Ok(())
    }

    /// App exit: stop scheduling, pause every running download (flushing its
    /// offsets) and wait up to `timeout`.
    pub async fn shutdown(&self, timeout: Duration) {
        self.stop_all(CancelReason::Shutdown, timeout).await;
    }

    pub fn shutdown_blocking(&self, timeout: Duration) {
        async_runtime::block_on(self.shutdown(timeout));
    }

    /// Test hook: behave like a killed process (no final writes).
    #[cfg(test)]
    pub async fn abandon(&self) {
        self.stop_all(CancelReason::Abandon, Duration::from_secs(60)).await;
    }

    /// Test hook: browser authorizations currently held in memory.
    #[cfg(test)]
    pub fn session_grants(&self) -> usize {
        self.inner.session_count()
    }

    async fn stop_all(&self, reason: CancelReason, timeout: Duration) {
        self.inner.closing.store(true, Ordering::SeqCst);
        let jobs: Vec<Arc<ActiveJob>> = lock(&self.inner.active).values().cloned().collect();
        for job in &jobs {
            job.token.cancel(reason);
        }
        let _ = tokio::time::timeout(timeout, async {
            for job in &jobs {
                job.done.wait().await;
            }
        })
        .await;
    }
}

async fn tick_loop(inner: Weak<Inner>, every: Duration) {
    loop {
        tokio::time::sleep(every).await;
        let Some(inner) = inner.upgrade() else {
            break;
        };
        if inner.closing.load(Ordering::SeqCst) {
            break;
        }
        let snapshots = inner.active_snapshots();
        if !snapshots.is_empty() {
            inner.sink.tick(snapshots);
        }
    }
}

impl Inner {
    fn active_snapshots(&self) -> Vec<DownloadSnapshot> {
        let jobs: Vec<Arc<ActiveJob>> = lock(&self.active).values().cloned().collect();
        jobs.iter().filter_map(|job| job.live_snapshot()).collect()
    }

    fn snapshot_of(&self, id: &str) -> Option<DownloadSnapshot> {
        let row = self.store.get_download(id).ok()??;
        let active = lock(&self.active).get(id).cloned();
        if let Some(active) = active {
            *lock(&active.meta) = row.clone();
            if let Some(live) = active.live_snapshot() {
                return Some(DownloadSnapshot {
                    row: DownloadRow {
                        downloaded_bytes: live.row.downloaded_bytes,
                        total_bytes: live.row.total_bytes,
                        ..row
                    },
                    ..live
                });
            }
        }
        let segments = self.store.segments(id).unwrap_or_default();
        Some(DownloadSnapshot {
            row,
            segments,
            speed_bps: 0.0,
            eta_seconds: None,
        })
    }

    fn emit_state(&self, id: &str) {
        if let Some(snapshot) = self.snapshot_of(id) {
            self.sink.state_changed(snapshot);
        }
    }

    /// Holds `cookies` for download `id` (bounded, expiring; see
    /// [`SessionGrant`]).
    fn grant_session(&self, id: &str, cookies: SessionCookies) -> Result<(), ManagerError> {
        let now = Instant::now();
        let mut sessions = lock(&self.sessions);
        sessions.retain(|_, grant| now < grant.expires);
        if sessions.len() >= MAX_SESSION_GRANTS {
            return Err(ManagerError::AuthorizationBusy);
        }
        sessions.insert(
            id.to_owned(),
            SessionGrant {
                cookies,
                expires: now + self.config.session_ttl,
            },
        );
        Ok(())
    }

    /// The bound `Cookie` value for a run of `id` against `url`, or `None`
    /// when the grant is missing, expired (then dropped) or for another URL.
    fn session_cookie(&self, id: &str, url: &Url) -> Option<reqwest::header::HeaderValue> {
        let mut sessions = lock(&self.sessions);
        let grant = sessions.get(id)?;
        if Instant::now() >= grant.expires {
            sessions.remove(id);
            return None;
        }
        grant.cookies.header_for(url)
    }

    /// After a run ended: the grant survives only a pause / shutdown /
    /// not-yet-started requeue (`paused` / `queued`). Completion, failure,
    /// deletion or an interrupted non-resumable run drop it, so any retry
    /// needs a fresh browser hand-off.
    fn settle_session(&self, id: &str) {
        let keep = self
            .store
            .get_download(id)
            .ok()
            .flatten()
            .is_some_and(|row| row.status == "paused" || row.status == "queued");
        if !keep {
            lock(&self.sessions).remove(id);
        }
    }

    #[cfg(test)]
    fn session_count(&self) -> usize {
        lock(&self.sessions).len()
    }

    fn restart_from_zero(&self, row: &DownloadRow) -> Result<(), ManagerError> {
        if row.engine_kind != "multipart" {
            self.store.reset_media_job(&row.id)?;
            return Ok(());
        }
        let total = row.total_bytes.unwrap_or(0);
        let plan = plan_segments(total, row.max_connections, false);
        self.store.reset_job(&row.id, total, None, false, &plan)?;
        Ok(())
    }

    /// Starts queued downloads while their queue has free slots.
    fn schedule(self: &Arc<Self>) {
        if self.closing.load(Ordering::SeqCst) {
            return;
        }
        let mut started = Vec::new();
        {
            let mut active = lock(&self.active);
            let queues = self.store.queues_with_queued().unwrap_or_default();
            for queue in queues {
                let max = self
                    .store
                    .queue_max_concurrent(&queue)
                    .ok()
                    .flatten()
                    .unwrap_or(0) as usize;
                let running = active.values().filter(|job| job.queue_id == queue).count();
                let mut slots = remaining_start_slots(max, running, 0);
                if slots == 0 {
                    continue;
                }
                for id in self.store.queued_ids(&queue).unwrap_or_default() {
                    if slots == 0 {
                        break;
                    }
                    if active.contains_key(&id) || !self.store.promote_queued(&id).unwrap_or(false) {
                        continue;
                    }
                    let Ok(Some(row)) = self.store.get_download(&id) else {
                        continue;
                    };
                    let job = Arc::new(ActiveJob {
                        id: id.clone(),
                        queue_id: queue.clone(),
                        token: Arc::new(CancelToken::new()),
                        limiter: Arc::new(RateLimiter::new(row.speed_limit_bps)),
                        live: Mutex::new(None),
                        meta: Mutex::new(row),
                        speed: Mutex::new(SpeedMeter::default()),
                        media: Mutex::new(None),
                        done: DoneSignal::new(),
                    });
                    active.insert(id.clone(), Arc::clone(&job));
                    slots -= 1;
                    started.push(job);
                }
            }
        }
        for job in started {
            self.emit_state(&job.id);
            let inner = Arc::clone(self);
            async_runtime::spawn(async move {
                let outcome = inner.drive(&job).await;
                inner.finish(&job, outcome).await;
            });
        }
    }

    async fn drive(self: &Arc<Self>, active: &Arc<ActiveJob>) -> Outcome {
        let token = Arc::clone(&active.token);
        let id = active.id.clone();
        let Ok(Some(row)) = self.store.get_download(&id) else {
            return failed("StorageError");
        };
        if row.engine_kind != "multipart" {
            return self.drive_media(active, row).await;
        }
        let Ok(stored_segments) = self.store.segments(&id) else {
            return failed("StorageError");
        };
        let Ok(url) = Url::parse(&row.url) else {
            return failed("InvalidUrl");
        };
        if validate_download_url(&url).is_err() {
            return failed("InvalidUrl");
        }
        // QA-02: a hand-off row runs only with its in-memory authorization,
        // bound to exactly this URL; without it (restart, expiry, earlier
        // failure) the run fails before any request. Other rows never get
        // cookies.
        let cookie = match self.store.requires_browser_session(&id) {
            Err(_) => return failed("StorageError"),
            Ok(false) => None,
            Ok(true) => match self.session_cookie(&id, &url) {
                Some(cookie) => Some(cookie),
                None => return failed(ManagerError::AuthorizationRequired.code()),
            },
        };
        let save_dir = PathBuf::from(&row.save_dir);
        let Ok(client) = build_download_client(
            self.config.connect_timeout,
            self.config.read_timeout,
            self.config.total_timeout,
        ) else {
            return failed("NetworkError");
        };

        // Identity check against the live resource.
        let identity = match token
            .run(probe_with_identity_authorized(&client, url.clone(), cookie.clone()))
            .await
        {
            None => {
                return Outcome::Cancelled(token.reason().unwrap_or(CancelReason::Pause), false)
            }
            Some(Err(_)) => return failed("NetworkError"),
            Some(Ok(identity)) => identity,
        };
        if identity.final_url != url {
            return failed("ProbeRejected");
        }
        let progress = stored_segments.iter().any(|seg| seg.current > seg.start);
        let stored_etag = row.etag.as_deref().and_then(|tag| StrongEtag::parse(tag).ok());
        let (total, mode) = match identity.decision {
            ProbeDecision::Ranged { total } => match identity.strong_etag {
                Some(etag) => {
                    let same =
                        row.total_bytes == Some(total) && stored_etag.as_ref() == Some(&etag);
                    if progress && !same {
                        return failed("SourceChanged");
                    }
                    (total, TransferMode::Validated(etag))
                }
                None if progress => return failed("SourceChanged"),
                None => (total, TransferMode::SingleRange),
            },
            ProbeDecision::Single { total: Some(total) } if !progress => (total, TransferMode::Full),
            ProbeDecision::Empty if !progress => (0, TransferMode::Full),
            ProbeDecision::Single { total: None } => return failed("UnknownSizeNotSupported"),
            ProbeDecision::Reject => return failed("ProbeRejected"),
            _ => return failed("SourceChanged"),
        };

        let resumable = mode.is_resumable();
        let segments = if progress {
            if !tiles(&stored_segments, total) {
                return failed("StateCorrupt");
            }
            stored_segments
        } else {
            let plan = plan_segments(total, row.max_connections, resumable);
            let etag = match &mode {
                TransferMode::Validated(tag) => Some(tag.as_str().to_owned()),
                _ => None,
            };
            if self
                .store
                .reset_job(&id, total, etag.as_deref(), resumable, &plan)
                .is_err()
            {
                return failed("StorageError");
            }
            plan
        };
        if let Ok(Some(fresh)) = self.store.get_download(&id) {
            *lock(&active.meta) = fresh;
        }

        let stage_root = save_dir.clone();
        let stage_id = id.clone();
        let stage = match async_runtime::spawn_blocking(move || {
            open_stage(&stage_root, &stage_id, total, progress)
        })
        .await
        {
            Ok(Ok(stage)) => stage,
            Ok(Err(code)) => return failed(code),
            Err(_) => return failed("StageInvalid"),
        };
        if let Some(reason) = token.reason() {
            return Outcome::Cancelled(reason, false);
        }

        let job = Arc::new(Job::new(JobParams {
            url,
            total,
            mode,
            client,
            stage,
            segments,
            connections: row.max_connections,
            cancel: Arc::clone(&token),
            task_limit: Arc::clone(&active.limiter),
            global_limit: Arc::clone(&self.global_limit),
            cookie,
        }));
        *lock(&active.live) = Some(Arc::clone(&job));
        self.emit_state(&id);

        let workers = job.spawn_workers();
        let flush_stop = Arc::new(CancelToken::new());
        let flusher = {
            let inner = Arc::clone(self);
            let job = Arc::clone(&job);
            let stop = Arc::clone(&flush_stop);
            let id = id.clone();
            async_runtime::spawn(async move {
                while stop.sleep(inner.config.flush_interval).await {
                    inner.flush(&id, &job, false).await;
                }
            })
        };
        for worker in workers {
            let _ = worker.await;
        }
        flush_stop.cancel(CancelReason::Pause);
        let _ = flusher.await;

        match token.reason() {
            Some(CancelReason::Abandon) => return Outcome::Cancelled(CancelReason::Abandon, true),
            Some(CancelReason::Delete) => return Outcome::Cancelled(CancelReason::Delete, true),
            Some(reason @ (CancelReason::Pause | CancelReason::Shutdown)) => {
                self.flush(&id, &job, true).await;
                return Outcome::Cancelled(reason, true);
            }
            Some(CancelReason::Fault) | None => {}
        }
        self.flush(&id, &job, true).await;
        if let Some(failure) = job.take_fatal() {
            return Outcome::Failed {
                code: failure.code(),
                status: failure.status(),
            };
        }
        if !job.all_complete() {
            return failed("Incomplete");
        }
        self.finalize(active, job, &save_dir).await
    }

    /// Snapshot, then `sync_data`, then persist: stored offsets never run
    /// ahead of durable payload data.
    async fn flush(self: &Arc<Self>, id: &str, job: &Arc<Job>, final_snapshot: bool) -> bool {
        let rows = job.snapshot(final_snapshot);
        let downloaded: u64 = rows.iter().map(SegmentRow::done_bytes).sum();
        let inner = Arc::clone(self);
        let job = Arc::clone(job);
        let id = id.to_owned();
        async_runtime::spawn_blocking(move || {
            job.sync().is_ok() && inner.store.save_progress(&id, &rows, downloaded).is_ok()
        })
        .await
        .unwrap_or(false)
    }

    async fn finalize(self: &Arc<Self>, active: &Arc<ActiveJob>, job: Arc<Job>, save_dir: &Path) -> Outcome {
        let id = active.id.clone();
        let row = lock(&active.meta).clone();
        let total = job.total();
        let stage_path = job.stage().path().to_path_buf();
        let synced = {
            let job = Arc::clone(&job);
            async_runtime::spawn_blocking(move || job.sync().is_ok())
                .await
                .unwrap_or(false)
        };
        if !synced {
            return failed("DiskError");
        }
        // Close the payload handle: every worker and the flusher are joined.
        *lock(&active.live) = None;
        drop(job);

        let mut computed = None;
        if let Some(expected) = row.expected_checksum.as_deref().and_then(ExpectedChecksum::parse) {
            if self.store.transition(&id, "downloading", "verifying", None).unwrap_or(false) {
                self.emit_state(&id);
            }
            let path = stage_path.clone();
            let algo = expected.algo;
            let digest = match async_runtime::spawn_blocking(move || hash_file(&path, algo)).await {
                Ok(Ok(digest)) => digest,
                _ => return failed("DiskError"),
            };
            if digest != expected.hex {
                // Corrupt payload: discard it and re-plan so a retry starts clean.
                let root = save_dir.to_path_buf();
                let stage_id = id.clone();
                let _ = async_runtime::spawn_blocking(move || StagedPart::remove(&root, &stage_id)).await;
                let plan = plan_segments(total, row.max_connections, row.resumable);
                let _ = self
                    .store
                    .reset_job(&id, total, row.etag.as_deref(), row.resumable, &plan);
                return failed("ChecksumMismatch");
            }
            computed = Some(format!("{}:{}", expected.algo.name(), digest));
        }

        let source = stage_path.clone();
        let destination = save_dir.to_path_buf();
        let name = row.file_name.clone();
        let published = match async_runtime::spawn_blocking(move || {
            publish_numbered_synced_artifact(&source, &destination, &name)
        })
        .await
        {
            Ok(Ok(path)) => path,
            // Stage retained: a retry republishes without re-downloading.
            _ => return failed("PublishFailed"),
        };
        let final_name = published
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
            .unwrap_or_else(|| row.file_name.clone());
        let root = save_dir.to_path_buf();
        let stage_id = id.clone();
        let _ = async_runtime::spawn_blocking(move || StagedPart::remove(&root, &stage_id)).await;
        match self
            .store
            .mark_completed(&id, &final_name, computed.as_deref(), total, now_ms())
        {
            Ok(true) => Outcome::Completed,
            Ok(false) => failed("InvalidState"),
            Err(_) => failed("StorageError"),
        }
    }

    /// One media run (see module docs). Never resumes: every run starts with
    /// a fresh stage and zero progress.
    async fn drive_media(self: &Arc<Self>, active: &Arc<ActiveJob>, row: DownloadRow) -> Outcome {
        let id = active.id.clone();
        let token = Arc::clone(&active.token);
        let Some(service) = self.config.media.clone() else {
            return failed(MediaError::ToolsUnavailable.code());
        };
        let Some(engine) = Engine::parse(&row.engine_kind).filter(|engine| *engine != Engine::Multipart)
        else {
            return failed("StateCorrupt");
        };
        let format_id = match self.store.media_format_id(&id) {
            Ok(Some(format_id)) if is_safe_format_id(&format_id) => format_id,
            Ok(_) => return failed(MediaError::FormatRequired.code()),
            Err(_) => return failed("StorageError"),
        };
        let Ok(url) = Url::parse(&row.url) else {
            return failed("InvalidUrl");
        };
        if validate_download_url(&url).is_err() {
            return failed("InvalidUrl");
        }
        let save_dir = PathBuf::from(&row.save_dir);
        if self.store.reset_media_job(&id).is_err() {
            return failed("StorageError");
        }
        if let Ok(Some(fresh)) = self.store.get_download(&id) {
            *lock(&active.meta) = fresh;
        }
        if let Some(reason) = token.reason() {
            return Outcome::Cancelled(reason, false);
        }

        let progress = Arc::new(MediaProgress::default());
        *lock(&active.media) = Some(Arc::clone(&progress));
        self.emit_state(&id);

        let phase: Arc<PhaseFn> = {
            let inner = Arc::clone(self);
            let id = id.clone();
            Arc::new(move |phase: MediaPhase| match phase {
                MediaPhase::Merging => {
                    if inner
                        .store
                        .transition(&id, "downloading", "merging", None)
                        .unwrap_or(false)
                    {
                        inner.emit_state(&id);
                    }
                }
            })
        };
        let job = MediaJob {
            id: id.clone(),
            url,
            engine,
            format_id,
            save_dir: save_dir.clone(),
        };
        let mut result = service
            .run_download(job, Arc::clone(&progress), Arc::clone(&phase), Arc::clone(&token))
            .await;
        if let Ok(output) = &result {
            // Always `merging` before the playability check, even when the
            // tool produced the container directly.
            (*phase)(MediaPhase::Merging);
            if let Err(err) = service.verify_output(&id, output, Arc::clone(&token)).await {
                result = Err(err);
            }
        }
        drop(phase);

        if let Some(reason) = token.reason() {
            if reason != CancelReason::Abandon {
                remove_media_stage(&save_dir, &id).await;
            }
            return Outcome::Cancelled(reason, true);
        }
        match result {
            Ok(output) => self.publish_media(&id, &save_dir, &output).await,
            Err(err) => {
                remove_media_stage(&save_dir, &id).await;
                failed(err.code())
            }
        }
    }

    /// Syncs the verified file, publishes it under a free numbered name (hard
    /// link, never replacing anything) and removes the stage.
    async fn publish_media(self: &Arc<Self>, id: &str, save_dir: &Path, output: &MediaOutput) -> Outcome {
        let name = match self.store.get_download(id) {
            Ok(Some(row)) => row.file_name,
            _ => {
                remove_media_stage(save_dir, id).await;
                return failed("StorageError");
            }
        };
        if validate_filename(&name).is_err() {
            remove_media_stage(save_dir, id).await;
            return failed("InvalidFileName");
        }
        let source = output.path.clone();
        let destination = save_dir.to_path_buf();
        let published = async_runtime::spawn_blocking(move || -> Result<(PathBuf, u64), &'static str> {
            let file = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&source)
                .map_err(|_| "DiskError")?;
            file.sync_all().map_err(|_| "DiskError")?;
            let len = file.metadata().map_err(|_| "DiskError")?.len();
            drop(file);
            if len == 0 {
                return Err(MediaError::OutputInvalid.code());
            }
            let path = publish_numbered_synced_artifact(&source, &destination, &name)
                .map_err(|_| MediaError::PublishFailed.code())?;
            Ok((path, len))
        })
        .await;
        let (path, len) = match published {
            Ok(Ok(done)) => done,
            Ok(Err(code)) => {
                remove_media_stage(save_dir, id).await;
                return failed(code);
            }
            Err(_) => {
                remove_media_stage(save_dir, id).await;
                return failed(MediaError::PublishFailed.code());
            }
        };
        let final_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
            .unwrap_or_default();
        remove_media_stage(save_dir, id).await;
        match self.store.mark_completed(id, &final_name, None, len, now_ms()) {
            Ok(true) => Outcome::Completed,
            Ok(false) => failed("InvalidState"),
            Err(_) => failed("StorageError"),
        }
    }

    async fn finish(self: &Arc<Self>, active: &Arc<ActiveJob>, outcome: Outcome) {
        let id = active.id.as_str();
        *lock(&active.live) = None;
        let media = lock(&active.media).take().is_some()
            || lock(&active.meta).engine_kind != "multipart";
        if media {
            return self.finish_media(active, outcome).await;
        }
        let mut emit = true;
        let mut reschedule = true;
        match outcome {
            Outcome::Completed => {}
            Outcome::Cancelled(CancelReason::Delete, _) => emit = false,
            Outcome::Cancelled(CancelReason::Abandon, _) => {
                emit = false;
                reschedule = false;
            }
            Outcome::Cancelled(reason, started) => {
                let resumable = self
                    .store
                    .get_download(id)
                    .ok()
                    .flatten()
                    .map(|row| row.resumable)
                    .unwrap_or(false);
                if resumable {
                    let _ = self.store.pause_transition(id);
                } else if !started {
                    let _ = self.store.transition(id, "downloading", "queued", None);
                } else {
                    let _ = self
                        .store
                        .transition(id, "downloading", "failed", Some("Interrupted"));
                }
                if reason == CancelReason::Shutdown {
                    reschedule = false;
                }
            }
            Outcome::Failed { code, status } => {
                if !self
                    .store
                    .transition(id, "downloading", status, Some(code))
                    .unwrap_or(false)
                {
                    let _ = self.store.transition(id, "verifying", status, Some(code));
                }
            }
        }
        self.settle_session(id);
        lock(&self.active).remove(id);
        if emit {
            self.emit_state(id);
        }
        active.done.signal();
        if reschedule {
            self.schedule();
        }
    }

    /// Media end of run. Pause/shutdown persist `paused` with zero progress
    /// (the stage was already discarded); failures record their code.
    async fn finish_media(self: &Arc<Self>, active: &Arc<ActiveJob>, outcome: Outcome) {
        let id = active.id.as_str();
        *lock(&active.media) = None;
        let mut emit = true;
        let mut reschedule = true;
        match outcome {
            Outcome::Completed => {}
            Outcome::Cancelled(CancelReason::Delete, _) => emit = false,
            Outcome::Cancelled(CancelReason::Abandon, _) => {
                emit = false;
                reschedule = false;
            }
            Outcome::Cancelled(reason @ (CancelReason::Pause | CancelReason::Shutdown), _) => {
                let _ = self.store.reset_media_job(id);
                for from in ["downloading", "merging"] {
                    if self.store.transition(id, from, "paused", None).unwrap_or(false) {
                        break;
                    }
                }
                if reason == CancelReason::Shutdown {
                    reschedule = false;
                }
            }
            Outcome::Cancelled(_, _) => {
                for from in ["downloading", "merging"] {
                    if self
                        .store
                        .transition(id, from, "failed", Some("Interrupted"))
                        .unwrap_or(false)
                    {
                        break;
                    }
                }
            }
            Outcome::Failed { code, status } => {
                for from in ["downloading", "merging", "verifying"] {
                    if self.store.transition(id, from, status, Some(code)).unwrap_or(false) {
                        break;
                    }
                }
            }
        }
        lock(&self.active).remove(id);
        if emit {
            self.emit_state(id);
        }
        active.done.signal();
        if reschedule {
            self.schedule();
        }
    }
}

/// Removes a media stage on a blocking thread (best effort; a stage that
/// cannot be removed never carries a real name and is replaced by the next
/// run's fresh stage).
async fn remove_media_stage(save_dir: &Path, id: &str) {
    let root = save_dir.to_path_buf();
    let stage_id = id.to_owned();
    let _ = async_runtime::spawn_blocking(move || media_stage::remove_stage(&root, &stage_id)).await;
}
