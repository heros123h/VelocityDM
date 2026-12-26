//! `probe_url` front door (Milestone B): routes the request, then either
//! delegates to the Milestone A multipart adapter (unchanged contract, see
//! `probe_adapter.rs`) or probes media through [`MediaService`].
//!
//! Order, every rejection before any network activity:
//! 1. `url` / `pageUrl` / `headers` / `cookies`: exactly the adapter's steps
//!    1-3 (same codes). Cookies stay rejected for every engine: nothing from
//!    the browser is forwarded to a sidecar.
//! 2. Route (`media::router::route`): `forceEngine` wins, then social hosts
//!    (`ytdlp`), then `.m3u8` / `.mpd` (`hls_dash`), else multipart.
//! 3. Multipart: the adapter (admission, one bounded probe). With an
//!    explicit `handoffRequestId` (QA-02) the probe carries that accepted
//!    browser hand-off's cookies for exactly this URL
//!    (`HandoffAuthorizationRequired` otherwise); media routes with one are
//!    `CookiesNotSupported`.
//! 4. Media: without a managed media service `MediaToolsUnavailable`; then
//!    the shared admission permit (`ProbeBusy`), then the media probe.
//!
//! Media result: `engineKind` `hls_dash` / `ytdlp`, `suggestedFileName` is a
//! safe ASCII stem WITHOUT extension (the selected format decides `.mp4` /
//! `.mp3` at create time), `category` `video`, `totalBytes` `null`,
//! `resumable` `false`, plus `title?`, `durationSec?`, `thumbnailUrl?`
//! (HTTPS only) and the typed `formats`. Errors are fixed codes only.

use std::path::PathBuf;

use super::dto::{DownloadCategory, EngineKind, MediaFormatOption, ProbeRequest, ProbeResult};
use super::handoff::HandoffAuthority;
use super::probe_adapter::{checked_url, ProbeAdapter, ProbeError};
use crate::media::router::{self, Engine, Route};
use crate::media::service::MediaService;
use crate::media::MediaError;

pub(super) fn engine_of(kind: EngineKind) -> Engine {
    match kind {
        EngineKind::Multipart => Engine::Multipart,
        EngineKind::HlsDash => Engine::HlsDash,
        EngineKind::Ytdlp => Engine::YtDlp,
    }
}

fn engine_kind(engine: Engine) -> EngineKind {
    match engine {
        Engine::Multipart => EngineKind::Multipart,
        Engine::HlsDash => EngineKind::HlsDash,
        Engine::YtDlp => EngineKind::Ytdlp,
    }
}

pub(super) async fn probe<F>(
    adapter: &ProbeAdapter,
    media: Option<MediaService>,
    req: ProbeRequest,
    authority: Option<HandoffAuthority>,
    platform_download_dir: F,
) -> Result<ProbeResult, &'static str>
where
    F: FnOnce() -> Option<PathBuf> + Send,
{
    let mut url = checked_url(&req.url, ProbeError::InvalidUrl).map_err(ProbeError::code)?;
    if let Some(page_url) = req.page_url.as_deref() {
        checked_url(page_url, ProbeError::InvalidPageUrl).map_err(ProbeError::code)?;
    }
    if req.headers.as_ref().is_some_and(|headers| !headers.is_empty()) {
        return Err(ProbeError::RequestHeadersNotSupported.code());
    }
    if req.cookies.as_ref().is_some_and(|cookies| !cookies.is_empty()) {
        return Err(ProbeError::CookiesNotSupported.code());
    }
    let route = router::route(&url, req.force_engine.map(engine_of));
    if route == Route::Multipart {
        // QA-02: an explicit `handoffRequestId` probes with that accepted
        // hand-off's cookies for exactly this URL, or fails (never an
        // unauthenticated fallback).
        let session = match &authority {
            Some(authority) => Some(authority.session_for_probe(&url)?),
            None => None,
        };
        return adapter
            .probe_with_session(req, platform_download_dir, session.as_ref())
            .await
            .map_err(ProbeError::code);
    }
    if authority.is_some() {
        // Media engines never receive browser cookies.
        return Err(ProbeError::CookiesNotSupported.code());
    }

    let Some(service) = media else {
        return Err(MediaError::ToolsUnavailable.code());
    };
    let _permit = adapter.try_acquire_permit().map_err(ProbeError::code)?;
    // Fragments are never sent; the create gate keys on the same string.
    url.set_fragment(None);
    let probe = service.probe(&url, route).await.map_err(MediaError::code)?;
    if probe.formats.is_empty() {
        return Err(MediaError::NoFormats.code());
    }
    let suggested_save_dir = adapter.suggested_save_dir(platform_download_dir);
    Ok(ProbeResult {
        url: req.url,
        final_url: url.to_string(),
        engine_kind: engine_kind(probe.engine),
        suggested_file_name: probe.stem,
        suggested_save_dir,
        category: DownloadCategory::Video,
        total_bytes: None,
        resumable: false,
        title: probe.title,
        thumbnail_url: probe.thumbnail_url,
        duration_sec: probe.duration_sec.filter(|d| d.is_finite() && *d >= 0.0),
        formats: Some(probe.formats.iter().map(MediaFormatOption::from_format).collect()),
        playlist_items: None,
    })
}
