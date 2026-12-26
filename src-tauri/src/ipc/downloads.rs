//! Milestone A command glue: frozen §4.2 DTOs <-> [`DownloadManager`].
//!
//! Validation order for `create_download` (every rejection happens before any
//! network activity, and no error echoes request data):
//! 1. `engineKind` `hls_dash` / `ytdlp` follow the media contract
//!    ([`validate_media`], Milestone B). For `multipart`, `mediaFormatId` /
//!    `subtitleLangs` belong to the media engines (`UnsupportedOption`).
//! 2. `url` / `pageUrl`: same policy as `probe_url` (HTTP(S) only, host
//!    required, no userinfo: `InvalidUrl` / `InvalidPageUrl` /
//!    `CredentialsNotSupported`). The page URL is stored for display only; it
//!    is never fetched and never sent (no `Referer`).
//! 3. Non-empty `headers` / `cookies` are `RequestHeadersNotSupported` /
//!    `CookiesNotSupported`: nothing is forwarded (to any origin) or persisted.
//!    The only cookie path is the separate `handoffRequestId` argument of an
//!    accepted, authorized browser hand-off (QA-02, see `handoff.rs` and
//!    [`create`]); it never comes from these DTO fields.
//! 4. `maxConnections` must be an integer in `1..=32` (`InvalidConnections`),
//!    `expectedChecksum` `sha256:<hex>` / `md5:<hex>` (`InvalidChecksum`).
//! 5. The manager checks the file name, the existing absolute save folder and
//!    the queue, then probes once and persists the row.
//!
//! Events go only to the local `main` webview: `download://state-changed`
//! (one `DownloadItemDto`) and `download://tick` (`DownloadItemDto[]`).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, Runtime};

use super::dto::{CreateDownloadInput, DownloadItemDto, EngineKind};
use super::handoff::HandoffAuthority;
use super::media_probe::engine_of;
use super::probe_adapter::{checked_url, ProbeError};
use crate::engine::checksum::ExpectedChecksum;
use crate::engine::finalize::validate_filename;
use crate::engine::multipart::MAX_CONNECTIONS;
use crate::media::formats::{is_safe_format_id, media_file_name, AUDIO_MP3_ID};
use crate::media::service::{MediaConfig, MediaService};
use crate::media::MediaError;
use crate::queue::manager::{
    DownloadManager, DownloadSnapshot, EventSink, ManagerConfig, ManagerError, NewDownload,
    NewMediaDownload,
};

pub(crate) const MAIN_WEBVIEW: &str = "main";
pub(crate) const TICK_EVENT: &str = "download://tick";
pub(crate) const STATE_EVENT: &str = "download://state-changed";
const DB_FILE: &str = "velocitydm.sqlite3";
/// How long app exit waits for running downloads to flush and pause.
pub(crate) const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

pub(super) const ENGINE_UNAVAILABLE: &str = "EngineUnavailable";

/// Emits manager events to the local main webview only.
pub(crate) struct TauriEventSink<R: Runtime> {
    app: AppHandle<R>,
}

impl<R: Runtime> EventSink for TauriEventSink<R> {
    fn state_changed(&self, snapshot: DownloadSnapshot) {
        let _ = self.app.emit_to(
            MAIN_WEBVIEW,
            STATE_EVENT,
            DownloadItemDto::from_snapshot(&snapshot),
        );
    }

    fn tick(&self, snapshots: Vec<DownloadSnapshot>) {
        let items: Vec<DownloadItemDto> =
            snapshots.iter().map(DownloadItemDto::from_snapshot).collect();
        let _ = self.app.emit_to(MAIN_WEBVIEW, TICK_EVENT, items);
    }
}

/// Opens the engine on `db_path` and manages it as Tauri state.
pub(crate) fn manage_download_engine<R: Runtime>(
    app: &AppHandle<R>,
    db_path: &Path,
    config: ManagerConfig,
) -> Result<DownloadManager, ManagerError> {
    let sink: Arc<dyn EventSink> = Arc::new(TauriEventSink { app: app.clone() });
    let manager = DownloadManager::open(db_path, sink, config)?;
    app.manage(manager.clone());
    Ok(manager)
}

/// `Builder::setup` hook: the database lives in the app-local data folder.
/// A failure leaves the app usable for probing; download commands then
/// answer `EngineUnavailable`.
pub(crate) fn init_download_engine<R: Runtime>(
    app: &mut tauri::App<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let data_dir: Option<PathBuf> = handle
        .path()
        .app_local_data_dir()
        .ok()
        .and_then(|dir| fs::create_dir_all(&dir).ok().map(|()| dir));
    // Milestone B: media engines rooted in the app-owned local data folder
    // (managed yt-dlp, sidecar work dirs, yt-dlp cache). Bundled sidecars
    // come only from `<exe dir>\bin`; nothing is looked up on PATH.
    let media = data_dir.as_deref().map(|dir| {
        let service = MediaService::new(MediaConfig::production(dir));
        handle.manage(service.clone());
        service
    });
    match data_dir.map(|dir| dir.join(DB_FILE)) {
        Some(path) => {
            let config = ManagerConfig {
                media,
                ..ManagerConfig::default()
            };
            if manage_download_engine(&handle, &path, config).is_err() {
                eprintln!("VelocityDM: download database unavailable");
            }
        }
        None => eprintln!("VelocityDM: app data directory unavailable"),
    }
    Ok(())
}

pub(crate) fn shutdown_download_engine<R: Runtime>(app: &AppHandle<R>) {
    if let Some(manager) = app.try_state::<DownloadManager>() {
        manager.shutdown_blocking(SHUTDOWN_GRACE);
    }
}

pub(super) fn manager<R: Runtime>(app: &AppHandle<R>) -> Result<DownloadManager, &'static str> {
    app.try_state::<DownloadManager>()
        .map(|state| state.inner().clone())
        .ok_or(ENGINE_UNAVAILABLE)
}

fn probe_code(err: ProbeError) -> &'static str {
    err.code()
}

/// A validated create request for one of the engines.
pub(super) enum ValidatedCreate {
    Multipart(NewDownload),
    Media(NewMediaDownload),
}

/// Steps 1-4 of the module contract (multipart), or the media contract
/// (see [`validate_media`]).
pub(super) fn validate_create(input: CreateDownloadInput) -> Result<ValidatedCreate, &'static str> {
    if input.engine_kind != EngineKind::Multipart {
        return validate_media(input).map(ValidatedCreate::Media);
    }
    if input.media_format_id.is_some() || input.subtitle_langs.is_some() {
        return Err("UnsupportedOption");
    }
    let mut url = checked_url(&input.url, ProbeError::InvalidUrl).map_err(probe_code)?;
    // Fragments are never sent on the wire; do not store them.
    url.set_fragment(None);
    let page_url = match input.page_url.as_deref() {
        Some(raw) => Some(
            checked_url(raw, ProbeError::InvalidPageUrl)
                .map_err(probe_code)?
                .to_string(),
        ),
        None => None,
    };
    if input.headers.as_ref().is_some_and(|headers| !headers.is_empty()) {
        return Err("RequestHeadersNotSupported");
    }
    if input.cookies.as_ref().is_some_and(|cookies| !cookies.is_empty()) {
        return Err("CookiesNotSupported");
    }
    let max_connections = match input.max_connections {
        None => None,
        Some(value)
            if value.is_finite()
                && value.fract() == 0.0
                && value >= 1.0
                && value <= f64::from(MAX_CONNECTIONS) =>
        {
            Some(value as u32)
        }
        Some(_) => return Err("InvalidConnections"),
    };
    let expected_checksum = match input.expected_checksum.as_deref() {
        None => None,
        Some(raw) => Some(ExpectedChecksum::parse(raw).ok_or("InvalidChecksum")?),
    };
    Ok(ValidatedCreate::Multipart(NewDownload {
        url,
        page_url,
        file_name: input.file_name,
        save_dir: PathBuf::from(input.save_dir),
        category: input.category.as_str().to_owned(),
        max_connections,
        queue_id: input.queue_id,
        expected_checksum,
        start_immediately: input.start_immediately,
    }))
}

/// Media create (Milestone B), every rejection before any network activity:
/// 1. `mediaFormatId` is required (`MediaFormatRequired`) and must match the
///    safe grammar (`MediaFormatNotOffered`); `subtitleLangs`,
///    `maxConnections` and `expectedChecksum` are `UnsupportedOption`.
/// 2. `url` / `pageUrl` / `headers` / `cookies`: as for multipart.
/// 3. `fileName` is the probe's extension-less stem (or a name that already
///    carries the format's extension); the published name is
///    `<stem>.<mp4|mp3>` and must pass `validate_filename`
///    (`InvalidFileName`).
/// 4. In [`create`]: the format id must have been offered by the latest
///    probe of exactly this URL for this engine (`MediaFormatNotOffered`).
fn validate_media(input: CreateDownloadInput) -> Result<NewMediaDownload, &'static str> {
    let engine = engine_of(input.engine_kind);
    let format_id = input
        .media_format_id
        .clone()
        .ok_or(MediaError::FormatRequired.code())?;
    if !is_safe_format_id(&format_id) {
        return Err(MediaError::FormatNotOffered.code());
    }
    if input.subtitle_langs.is_some()
        || input.max_connections.is_some()
        || input.expected_checksum.is_some()
    {
        return Err("UnsupportedOption");
    }
    let mut url = checked_url(&input.url, ProbeError::InvalidUrl).map_err(probe_code)?;
    url.set_fragment(None);
    let page_url = match input.page_url.as_deref() {
        Some(raw) => Some(
            checked_url(raw, ProbeError::InvalidPageUrl)
                .map_err(probe_code)?
                .to_string(),
        ),
        None => None,
    };
    if input.headers.as_ref().is_some_and(|headers| !headers.is_empty()) {
        return Err("RequestHeadersNotSupported");
    }
    if input.cookies.as_ref().is_some_and(|cookies| !cookies.is_empty()) {
        return Err("CookiesNotSupported");
    }
    let file_name = media_file_name(&input.file_name, &format_id).ok_or("InvalidFileName")?;
    validate_filename(&file_name).map_err(|_| "InvalidFileName")?;
    let category = if format_id == AUDIO_MP3_ID {
        "music"
    } else {
        "video"
    };
    Ok(NewMediaDownload {
        url,
        page_url,
        file_name,
        save_dir: PathBuf::from(input.save_dir),
        category: category.to_owned(),
        engine,
        format_id,
        queue_id: input.queue_id,
        start_immediately: input.start_immediately,
    })
}

/// `authority` is the explicit `handoffRequestId` of an authorized browser
/// hand-off (QA-02), or `None` for the unchanged contract. With it, the
/// validated multipart URL must be exactly the hand-off's URL; the hand-off
/// is claimed exclusively, the download is created with its cookies, and
/// the ticket is consumed only once the row exists (released otherwise).
/// Media creates with it are `CookiesNotSupported`.
pub(super) async fn create(
    manager: DownloadManager,
    media: Option<MediaService>,
    input: CreateDownloadInput,
    authority: Option<HandoffAuthority>,
) -> Result<DownloadItemDto, &'static str> {
    let snapshot = match (validate_create(input)?, authority) {
        (ValidatedCreate::Multipart(new), None) => {
            manager.create(new).await.map_err(ManagerError::code)?
        }
        (ValidatedCreate::Multipart(new), Some(authority)) => {
            let claim = authority.claim(&new.url)?;
            let snapshot = manager
                .create_authorized(new, claim.cookies())
                .await
                .map_err(ManagerError::code)?;
            claim.commit();
            snapshot
        }
        (ValidatedCreate::Media(_), Some(_)) => return Err(ProbeError::CookiesNotSupported.code()),
        (ValidatedCreate::Media(new), None) => {
            let service = media.ok_or(MediaError::ToolsUnavailable.code())?;
            service
                .check_offered(new.url.as_str(), new.engine, &new.format_id)
                .map_err(MediaError::code)?;
            manager.create_media(new).map_err(ManagerError::code)?
        }
    };
    Ok(DownloadItemDto::from_snapshot(&snapshot))
}

pub(super) fn media_service<R: Runtime>(app: &AppHandle<R>) -> Option<MediaService> {
    app.try_state::<MediaService>().map(|state| state.inner().clone())
}

pub(super) fn list(manager: &DownloadManager) -> Result<Vec<DownloadItemDto>, &'static str> {
    let snapshots = manager.list().map_err(ManagerError::code)?;
    Ok(snapshots.iter().map(DownloadItemDto::from_snapshot).collect())
}

/// `bytesPerSec` from the wire: finite, non-negative, `0` = unlimited.
pub(super) fn speed_limit(bytes_per_sec: f64) -> Result<u64, &'static str> {
    if bytes_per_sec.is_finite() && bytes_per_sec >= 0.0 && bytes_per_sec <= u64::MAX as f64 {
        Ok(bytes_per_sec.floor() as u64)
    } else {
        Err("InvalidSpeedLimit")
    }
}
