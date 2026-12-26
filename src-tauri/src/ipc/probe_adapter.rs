//! `probe_url` adapter: direct HTTP(S) metadata probe only (CORE-09, Wave 1).
//!
//! The contract below is pinned by the `probe_ipc_*` tests in `ipc/tests.rs`.
//!
//! Scope of this slice: a single bounded metadata probe of a direct HTTP(S)
//! URL through the frozen `probe_url` command (SPEC.md §4.2). No download,
//! no file or directory is created, no database, no `yt-dlp`/HLS/DASH.
//!
//! Contract, checks in this order, every rejection before any network
//! activity (no DNS, no connect):
//! 1. `url` must parse and pass
//!    [`validate_download_url`](crate::engine::http_client::validate_download_url):
//!    malformed, non-`http(s)` or host-less URLs are `InvalidUrl`; any
//!    userinfo (username and/or password) is `CredentialsNotSupported`.
//! 2. `pageUrl`, when present, gets the same checks (`InvalidPageUrl` /
//!    `CredentialsNotSupported`). It is never fetched or sent (no `Referer`).
//! 3. Supplied `headers` with at least one entry are
//!    `RequestHeadersNotSupported`; supplied `cookies` with at least one entry
//!    are `CookiesNotSupported`. They are rejected rather than silently
//!    dropped or forwarded. Empty collections supply nothing and are accepted.
//! 4. `forceEngine` `hls_dash` / `ytdlp` is `UnsupportedEngine`; `multipart`
//!    or absent proceeds.
//! 5. Exactly one probe request via
//!    [`probe_with_identity`](crate::engine::http_probe::probe_with_identity)
//!    on a dedicated client from
//!    [`build_download_client`](crate::engine::http_client::build_download_client)
//!    (no redirects, no proxy, no cookie store, no default headers, TLS
//!    verification on). Client construction and transport errors are
//!    `ProbeFailed`; a `Reject` classification (non-2xx/416 status, `3xx`,
//!    malformed framing) or a final URL other than the requested one is
//!    `ProbeRejected`.
//!
//! Errors are the typed [`ProbeError`] codes only. Underlying error values
//! (which can embed the request URL, including its query) are discarded,
//! never logged and never returned; no error ever echoes request data.
//!
//! On success the result is:
//! - `url`: the request URL string as supplied; `finalUrl`: the probed
//!   response URL; `engineKind`: `multipart`.
//! - `totalBytes`: `Ranged { total }` / `Single { total: Some(n) }` -> the
//!   size, `Empty` -> `0`, `Single { total: None }` -> `null` (unknown).
//! - `resumable`: `true` only for a `Ranged` (`206`) answer that also carried
//!   a usable strong `ETag` — exactly the condition under which the Milestone A
//!   multipart engine persists offsets and resumes with `If-Match`. Every other
//!   answer (no/weak/duplicate ETag, `200`, empty) is `false`.
//! - `suggestedFileName`: first candidate accepted by
//!   [`validate_filename`](crate::engine::finalize::validate_filename):
//!   the request's `suggestedFileName`, then the last URL path segment after
//!   percent-decoding (as UTF-8), else `download.bin`. Candidates are not
//!   rewritten; the result is always a single safe ASCII path component.
//! - `category`: from the suggested file name's extension (ASCII
//!   case-insensitive) per SPEC.md §5.1; anything else is `general`.
//! - `suggestedSaveDir`: from [`SaveDirSource`] — an explicit absolute,
//!   UTF-8 local directory verbatim, or the platform downloads directory; an
//!   unavailable, relative or non-UTF-8 directory is an honest empty string.
//!   It is a suggestion only: the directory is never created or probed.
//! - No optional media fields (`title`, `formats`, ...) are emitted.
//!
//! Admission (CORE-09H), pinned by the `probe_harden_*` tests:
//! - One [`ProbeLimiter`] is shared app-wide: clones share one permit count.
//!   The production adapter uses [`ProbeLimiter::default`]
//!   ([`DEFAULT_MAX_CONCURRENT_PROBES`] = 4); tests may configure max one.
//! - After validation (steps 1-4) and before the client is built or any
//!   request starts, the probe takes a counted [`ProbePermit`] with the
//!   nonblocking [`ProbeLimiter::try_acquire`]. When none is free the probe
//!   fails at once with the fixed `ProbeBusy` code (no URL, no credentials,
//!   no request data) and makes no network activity.
//! - The permit is released by RAII on drop: after success and after every
//!   error path (client construction, transport, rejection).
//! - The limiter's lock (if any) only guards the count: no I/O, await or
//!   logging happens while it is held.
//!
//! Implementation: the count is one shared `Arc<AtomicUsize>` updated by a
//! compare-and-swap loop, so there is no lock at all. Acquisition never
//! waits or queues; the permit is moved into the probe and lives across the
//! request `.await`, and its `Drop` gives the slot back on every exit path
//! (including early `?` returns and a cancelled/dropped command future).
//! `ProbeBusy` is an error code only: [`ProbeResult`] and the other wire DTOs
//! are unchanged.
//!
//! Sensitive output: `url` (echoed request) and `finalUrl` can carry a
//! signed query string (tokens, signatures, expiries). They are returned
//! only because the caller needs them to start the download. The UI must
//! treat both as secrets: never log them, never persist them (storage,
//! history, crash reports, analytics) and never show the query unmasked.
//! This adapter itself never logs them.
//!
//! Not covered here: which native callers/origins may invoke `probe_url`
//! (Tauri capabilities, CSP) is configured outside this module and is
//! deliberately unchanged by CORE-09H.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use reqwest::Url;

use super::dto::{DownloadCategory, EngineKind, ProbeRequest, ProbeResult};
use crate::engine::finalize::validate_filename;
use crate::engine::http_client::{
    build_download_client, validate_download_url, ClientPolicyError,
};
use crate::engine::http_probe::probe_with_identity_authorized;
use crate::engine::probe::ProbeDecision;
use crate::engine::session_cookies::SessionCookies;

/// Spec §5.1 connect timeout.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Spec §5.1 read-stall timeout.
const READ_TIMEOUT: Duration = Duration::from_secs(30);
/// Whole-probe deadline (head only; the body is never read).
const TOTAL_TIMEOUT: Duration = Duration::from_secs(30);

/// Used when neither the request nor the URL yields a safe file name.
const FALLBACK_FILE_NAME: &str = "download.bin";

/// Where `suggestedSaveDir` comes from. Never invented by the adapter.
#[derive(Debug, Clone)]
// `Explicit` / `Unavailable` are currently constructed only by tests.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) enum SaveDirSource {
    /// The platform downloads directory, resolved by the command layer.
    Platform,
    /// An explicit, caller-known local directory.
    Explicit(PathBuf),
    /// No trusted source: report an empty string.
    Unavailable,
}

/// Stable, non-echoing error codes returned to the frontend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProbeError {
    InvalidUrl,
    InvalidPageUrl,
    CredentialsNotSupported,
    RequestHeadersNotSupported,
    CookiesNotSupported,
    UnsupportedEngine,
    ProbeRejected,
    ProbeFailed,
    /// No admission permit free. Fixed code, never echoes request data.
    ProbeBusy,
    /// QA-02: the hand-off's browser authorization does not cover this URL.
    HandoffAuthorizationRequired,
}

impl ProbeError {
    /// The wire error string. Never contains request data.
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::InvalidUrl => "InvalidUrl",
            Self::InvalidPageUrl => "InvalidPageUrl",
            Self::CredentialsNotSupported => "CredentialsNotSupported",
            Self::RequestHeadersNotSupported => "RequestHeadersNotSupported",
            Self::CookiesNotSupported => "CookiesNotSupported",
            Self::UnsupportedEngine => "UnsupportedEngine",
            Self::ProbeRejected => "ProbeRejected",
            Self::ProbeFailed => "ProbeFailed",
            Self::ProbeBusy => "ProbeBusy",
            Self::HandoffAuthorizationRequired => super::handoff::HANDOFF_AUTHORIZATION_REQUIRED,
        }
    }
}

/// Default app-wide cap on concurrent `probe_url` probes.
pub(crate) const DEFAULT_MAX_CONCURRENT_PROBES: usize = 4;

/// App-wide, nonblocking admission limiter for probes. Clones share one
/// permit count (see the module contract).
#[derive(Debug, Clone)]
pub(crate) struct ProbeLimiter {
    max: usize,
    /// Permits currently held, shared by every clone. Never exceeds `max`.
    in_use: Arc<AtomicUsize>,
}

impl Default for ProbeLimiter {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_CONCURRENT_PROBES)
    }
}

impl ProbeLimiter {
    /// A limiter admitting at most `max` concurrent permits (`0` admits none).
    pub(crate) fn new(max: usize) -> Self {
        Self {
            max,
            in_use: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// Take a permit without waiting, or `ProbeBusy` if none is free.
    ///
    /// Lock-free: a single compare-and-swap increments the shared count only
    /// while it is below `max`, so concurrent callers can never overshoot.
    pub(crate) fn try_acquire(&self) -> Result<ProbePermit, ProbeError> {
        let max = self.max;
        self.in_use
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |held| {
                // `held + 1` is only computed below `max`: cannot overflow.
                if held < max {
                    Some(held + 1)
                } else {
                    None
                }
            })
            .map_err(|_| ProbeError::ProbeBusy)?;
        Ok(ProbePermit {
            in_use: Arc::clone(&self.in_use),
        })
    }
}

/// A counted admission permit, released when dropped.
#[derive(Debug)]
#[must_use = "dropping the permit releases it immediately"]
pub(crate) struct ProbePermit {
    /// The limiter's shared count; decremented exactly once, on drop.
    in_use: Arc<AtomicUsize>,
}

impl Drop for ProbePermit {
    fn drop(&mut self) {
        // Each permit incremented the count exactly once in `try_acquire`,
        // so this cannot underflow.
        self.in_use.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Managed Tauri state behind `probe_url`.
#[derive(Debug, Clone)]
pub(crate) struct ProbeAdapter {
    save_dir: SaveDirSource,
    connect_timeout: Duration,
    read_timeout: Duration,
    total_timeout: Duration,
    /// Admission gate. Tauri manages one `ProbeAdapter`, so this one limiter
    /// (and every clone of it) bounds `probe_url` app-wide.
    limiter: ProbeLimiter,
}

impl ProbeAdapter {
    /// Production configuration: platform downloads directory, spec timeouts.
    pub(crate) fn platform() -> Self {
        Self::new(SaveDirSource::Platform, CONNECT_TIMEOUT, READ_TIMEOUT, TOTAL_TIMEOUT)
    }

    /// Explicit configuration (tests use short loopback timeouts). Timeouts
    /// are checked by `build_download_client` at probe time. Uses the
    /// default limiter unless replaced with [`Self::with_limiter`].
    pub(crate) fn new(
        save_dir: SaveDirSource,
        connect_timeout: Duration,
        read_timeout: Duration,
        total_timeout: Duration,
    ) -> Self {
        Self {
            save_dir,
            connect_timeout,
            read_timeout,
            total_timeout,
            limiter: ProbeLimiter::default(),
        }
    }

    /// Use `limiter` (shared with its clones) for probe admission.
    // Currently called only by tests.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn with_limiter(mut self, limiter: ProbeLimiter) -> Self {
        self.limiter = limiter;
        self
    }

    /// A permit from this adapter's app-wide limiter (shared with the
    /// Milestone B media probe, `media_probe.rs`).
    pub(crate) fn try_acquire_permit(&self) -> Result<ProbePermit, ProbeError> {
        self.limiter.try_acquire()
    }

    /// `suggestedSaveDir` per [`SaveDirSource`] (same policy as `probe`).
    pub(crate) fn suggested_save_dir<F>(&self, platform_download_dir: F) -> String
    where
        F: FnOnce() -> Option<PathBuf>,
    {
        let save_dir = match &self.save_dir {
            SaveDirSource::Platform => platform_download_dir(),
            SaveDirSource::Explicit(dir) => Some(dir.clone()),
            SaveDirSource::Unavailable => None,
        };
        save_dir
            .as_deref()
            .and_then(trusted_dir_string)
            .unwrap_or_default()
    }

    /// Probe `req` per the module contract. `platform_download_dir` is only
    /// called for [`SaveDirSource::Platform`], after a successful probe.
    pub(crate) async fn probe<F>(
        &self,
        req: ProbeRequest,
        platform_download_dir: F,
    ) -> Result<ProbeResult, ProbeError>
    where
        F: FnOnce() -> Option<PathBuf> + Send,
    {
        self.probe_with_session(req, platform_download_dir, None).await
    }

    /// [`probe`](Self::probe) for an explicitly authorized browser hand-off
    /// (QA-02). Steps 1-4 are unchanged (supplied `headers` / `cookies` stay
    /// rejected); then `session` must be bound to exactly the requested URL
    /// (`HandoffAuthorizationRequired` otherwise, before any network
    /// activity) and the single probe carries its cookies. `None` is the
    /// unchanged contract.
    pub(crate) async fn probe_with_session<F>(
        &self,
        req: ProbeRequest,
        platform_download_dir: F,
        session: Option<&SessionCookies>,
    ) -> Result<ProbeResult, ProbeError>
    where
        F: FnOnce() -> Option<PathBuf> + Send,
    {
        // 1-4. Validation, all before any network activity.
        let url = checked_url(&req.url, ProbeError::InvalidUrl)?;
        if let Some(page_url) = req.page_url.as_deref() {
            // Validated only: never fetched, never sent.
            checked_url(page_url, ProbeError::InvalidPageUrl)?;
        }
        if req.headers.as_ref().is_some_and(|headers| !headers.is_empty()) {
            return Err(ProbeError::RequestHeadersNotSupported);
        }
        if req.cookies.as_ref().is_some_and(|cookies| !cookies.is_empty()) {
            return Err(ProbeError::CookiesNotSupported);
        }
        match req.force_engine {
            None | Some(EngineKind::Multipart) => {}
            Some(EngineKind::HlsDash | EngineKind::Ytdlp) => {
                return Err(ProbeError::UnsupportedEngine)
            }
        }
        let cookie = match session {
            None => None,
            Some(session) => {
                let mut target = url.clone();
                target.set_fragment(None);
                Some(
                    session
                        .header_for(&target)
                        .ok_or(ProbeError::HandoffAuthorizationRequired)?,
                )
            }
        };

        // Admission: after validation, before the client or any request.
        // Nonblocking; exhaustion is the fixed `ProbeBusy` code with no
        // network activity. The permit is held across the `.await` below and
        // released by `Drop` on every return path (success or error).
        let _permit = self.limiter.try_acquire()?;

        // 5. One probe on a dedicated, bounded client. Underlying errors are
        // dropped unlogged: they can carry the URL (and its query).
        let client =
            build_download_client(self.connect_timeout, self.read_timeout, self.total_timeout)
                .map_err(|_| ProbeError::ProbeFailed)?;
        let identity = probe_with_identity_authorized(&client, url.clone(), cookie)
            .await
            .map_err(|_| ProbeError::ProbeFailed)?;
        drop(client);

        // Impossible under the no-redirect client; checked anyway.
        if identity.final_url != url {
            return Err(ProbeError::ProbeRejected);
        }
        let resumable = matches!(identity.decision, ProbeDecision::Ranged { .. })
            && identity.strong_etag.is_some();
        let total_bytes = match identity.decision {
            ProbeDecision::Ranged { total } => Some(total),
            ProbeDecision::Single { total } => total,
            ProbeDecision::Empty => Some(0),
            ProbeDecision::Reject => return Err(ProbeError::ProbeRejected),
        };

        let suggested_file_name = suggest_file_name(req.suggested_file_name.as_deref(), &url);
        let category = category_for(&suggested_file_name);
        let save_dir = match &self.save_dir {
            SaveDirSource::Platform => platform_download_dir(),
            SaveDirSource::Explicit(dir) => Some(dir.clone()),
            SaveDirSource::Unavailable => None,
        };
        let suggested_save_dir = save_dir
            .as_deref()
            .and_then(trusted_dir_string)
            .unwrap_or_default();

        Ok(ProbeResult {
            url: req.url,
            final_url: identity.final_url.to_string(),
            engine_kind: EngineKind::Multipart,
            suggested_file_name,
            suggested_save_dir,
            category,
            total_bytes,
            // Same condition the engine uses for durable, validated resume.
            resumable,
            title: None,
            thumbnail_url: None,
            duration_sec: None,
            formats: None,
            playlist_items: None,
        })
    }
}

/// Parse and policy-check a URL; `invalid` is the code for anything other
/// than embedded credentials. Never echoes the input.
pub(super) fn checked_url(raw: &str, invalid: ProbeError) -> Result<Url, ProbeError> {
    let url = Url::parse(raw).map_err(|_| invalid)?;
    match validate_download_url(&url) {
        Ok(()) => Ok(url),
        Err(ClientPolicyError::Credentials) => Err(ProbeError::CredentialsNotSupported),
        Err(_) => Err(invalid),
    }
}

/// First safe candidate: request name, decoded last URL path segment, fallback.
fn suggest_file_name(requested: Option<&str>, url: &Url) -> String {
    if let Some(name) = requested {
        if validate_filename(name).is_ok() {
            return name.to_owned();
        }
    }
    let from_url = url
        .path_segments()
        .and_then(|mut segments| segments.next_back())
        .and_then(percent_decode_utf8);
    if let Some(name) = from_url {
        if validate_filename(&name).is_ok() {
            return name;
        }
    }
    FALLBACK_FILE_NAME.to_owned()
}

/// Percent-decode `segment`; malformed escapes stay literal. `None` if the
/// decoded bytes are not UTF-8.
fn percent_decode_utf8(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = bytes.get(i + 1).copied().and_then(hex_value);
            let lo = bytes.get(i + 2).copied().and_then(hex_value);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

fn hex_value(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// SPEC.md §5.1 `CategoryResolver`, keyed on the last extension.
fn category_for(file_name: &str) -> DownloadCategory {
    let Some((_, ext)) = file_name.rsplit_once('.') else {
        return DownloadCategory::General;
    };
    match ext.to_ascii_lowercase().as_str() {
        "zip" | "rar" | "7z" | "tar" | "gz" | "bz2" | "xz" | "zst" => DownloadCategory::Compressed,
        "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "txt" | "csv" | "epub" => {
            DownloadCategory::Documents
        }
        "mp3" | "flac" | "wav" | "aac" | "m4a" | "ogg" | "opus" | "wma" => DownloadCategory::Music,
        "exe" | "msi" | "msix" | "appx" | "iso" | "img" | "apk" => DownloadCategory::Programs,
        "mp4" | "mkv" | "webm" | "avi" | "mov" | "flv" | "ts" | "m4v" => DownloadCategory::Video,
        _ => DownloadCategory::General,
    }
}

/// An absolute, UTF-8 directory as a suggestion string. Pure path check: the
/// directory is never created, opened or probed.
fn trusted_dir_string(dir: &Path) -> Option<String> {
    if dir.is_absolute() {
        dir.to_str().map(str::to_owned)
    } else {
        None
    }
}
