mod downloads;
mod dto;
pub(crate) mod handoff;
#[cfg(test)]
mod handoff_lifecycle_tests;
#[cfg(test)]
mod handoff_linearize_tests;
#[cfg(test)]
mod handoff_presenter_tests;
#[cfg(test)]
mod handoff_registration_tests;
#[cfg(test)]
mod handoff_session_tests;
#[cfg(test)]
mod handoff_tests;
#[cfg(test)]
mod handoff_withdraw_tests;
mod media_probe;
#[cfg(test)]
mod mvp_create;
#[cfg(test)]
mod mvp_create_publish;
#[cfg(test)]
mod mvp_create_publish_tests;
#[cfg(test)]
mod mvp_create_tests;
mod probe_adapter;
#[cfg(test)]
mod qa01_tests;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use dto::{
    AppSettingsDto, CreateDownloadInput, DownloadItemDto, Headers, MediaToolsStatus, ProbeRequest,
    ProbeResult, QueueAction, QueueConfigDto, YtdlpUpdateProgress, YtdlpUpdateResult,
};
use probe_adapter::ProbeAdapter;
use tauri::{AppHandle, Builder, Emitter, Manager, Runtime, State};

use crate::media::updater::{HttpsFetcher, ProgressFn, Stage};
use crate::media::MediaError;

/// SPEC §4.2 updater progress event (local `main` webview only).
pub(crate) const YTDLP_UPDATE_EVENT: &str = "media://ytdlp-update-progress";

pub(crate) use downloads::{init_download_engine, shutdown_download_engine};
#[cfg(test)]
pub(crate) use downloads::{manage_download_engine, STATE_EVENT, TICK_EVENT};

const UNIMPLEMENTED: &str = "Unimplemented";
type CommandResult<T> = Result<T, &'static str>;

pub fn with_commands<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    with_commands_and_probe_adapter(builder, ProbeAdapter::platform())
}

/// Registers every §4.2 command and manages the given `probe_url` adapter.
pub(crate) fn with_commands_and_probe_adapter<R: Runtime>(
    builder: Builder<R>,
    probe_adapter: ProbeAdapter,
) -> Builder<R> {
    builder.manage(probe_adapter).invoke_handler(tauri::generate_handler![
        probe_url,
        create_download,
        create_batch_downloads,
        pause_download,
        resume_download,
        refresh_download_url,
        delete_download,
        set_global_speed_limit,
        control_queue,
        update_queue_config,
        open_completed_file,
        get_media_tools_status,
        update_ytdlp_verified,
        get_app_settings,
        save_app_settings,
        list_downloads,
        set_download_speed_limit,
        bridge_handoff_ready,
        bridge_settle_handoff,
    ])
}

/// Additive (Native Messaging hand-off): the local main webview registered
/// its `bridge://open-add-dialog` listener. Granted only to the local `main`
/// webview (`app-main-compat`); the hub re-checks the caller label.
/// Returns `{ registration }`: the page accepts only events carrying exactly
/// this registration and passes it back with every settle (candidate-10).
#[tauri::command]
async fn bridge_handoff_ready<R: Runtime>(
    webview: tauri::Webview<R>,
) -> CommandResult<handoff::HandoffRegistration> {
    let hub = handoff::hub(webview.app_handle())?;
    hub.register(webview.label())
}

/// Additive (Native Messaging hand-off): the main view's answer for one
/// delivered `requestId`. `accepted: true` only once the populated Add dialog
/// is on screen; the browser is told `accepted: true` only after this
/// returns `Ok` for the matching ID and the hub's final check (same view
/// registration, hub open, ticket not revoked, window visible and not
/// minimized) still passes right before the reply. `accepted: false` after
/// an acceptance (the dialog was closed) withdraws it only while the browser
/// answer is not committed yet; afterwards it changes nothing.
/// `registration` (candidate-10) is the one the proposal arrived with; a
/// settle from or for another registration is `StaleView` and changes
/// nothing, and none at all is `RegistrationRequired`. `Ok` echoes the exact
/// `requestId` and `registration` with `disposition` `recorded` / `final`.
#[tauri::command]
async fn bridge_settle_handoff<R: Runtime>(
    webview: tauri::Webview<R>,
    request_id: String,
    accepted: bool,
    registration: Option<u64>,
) -> CommandResult<handoff::HandoffSettleReceipt> {
    let hub = handoff::hub(webview.app_handle())?;
    hub.settle_bound(webview.label(), registration, &request_id, accepted)
}

/// `handoffRequestId` (additive, optional, QA-02): the `requestId` of the
/// browser hand-off this dialog shows. Only when present, and only for the
/// local `main` webview after it accepted that hand-off, is the probe sent
/// with that hand-off's browser cookies, for exactly its URL; otherwise
/// `HandoffAuthorizationRequired`. Without it nothing changes.
#[tauri::command]
async fn probe_url<R: Runtime>(
    webview: tauri::Webview<R>,
    adapter: State<'_, ProbeAdapter>,
    req: ProbeRequest,
    handoff_request_id: Option<String>,
) -> CommandResult<ProbeResult> {
    // Multipart URLs keep the Milestone A adapter contract; media URLs
    // (social hosts, `.m3u8` / `.mpd`, forced engines) go to the media
    // service (`media_probe.rs`).
    let app = webview.app_handle().clone();
    let media = downloads::media_service(&app);
    let authority = handoff_request_id.map(|id| handoff::HandoffAuthority::from_command(&webview, id));
    media_probe::probe(adapter.inner(), media, req, authority, || {
        app.path().download_dir().ok()
    })
    .await
}

/// Milestone A: validated create on the real multipart engine (see
/// `downloads.rs`). Returns the persisted record; the transfer continues in
/// the background and reports through `download://*` events.
/// `handoffRequestId`: as for `probe_url`; a successful create consumes the
/// hand-off's authorization (one download per hand-off).
#[cfg(not(test))]
#[tauri::command]
async fn create_download<R: Runtime>(
    webview: tauri::Webview<R>,
    input: CreateDownloadInput,
    handoff_request_id: Option<String>,
) -> CommandResult<DownloadItemDto> {
    let manager = downloads::manager(webview.app_handle())?;
    let media = downloads::media_service(webview.app_handle());
    let authority = handoff_request_id.map(|id| handoff::HandoffAuthority::from_command(&webview, id));
    downloads::create(manager, media, input, authority).await
}

/// Test builds: the real engine when a test manages one; otherwise the
/// reviewed fixture harness (`mvp_create_publish`) stays reachable unchanged.
#[cfg(test)]
#[tauri::command]
async fn create_download<R: Runtime>(
    webview: tauri::Webview<R>,
    input: CreateDownloadInput,
    handoff_request_id: Option<String>,
) -> CommandResult<DownloadItemDto> {
    let authority = handoff_request_id.map(|id| handoff::HandoffAuthority::from_command(&webview, id));
    match downloads::manager(webview.app_handle()) {
        Ok(manager) => {
            let media = downloads::media_service(webview.app_handle());
            downloads::create(manager, media, input, authority).await
        }
        Err(code) if authority.is_some() => Err(code),
        Err(_) => mvp_create_publish::create_from_fixture(webview, input).await,
    }
}

#[tauri::command]
fn create_batch_downloads(inputs: Vec<CreateDownloadInput>) -> CommandResult<Vec<DownloadItemDto>> {
    let _ = inputs;
    Err(UNIMPLEMENTED)
}

/// Additive (Milestone A): every persisted download, for the main list.
#[tauri::command]
fn list_downloads<R: Runtime>(app: AppHandle<R>) -> CommandResult<Vec<DownloadItemDto>> {
    let manager = downloads::manager(&app)?;
    downloads::list(&manager)
}

/// Returns once workers stopped, offsets were synced and `paused` persisted.
#[tauri::command]
async fn pause_download<R: Runtime>(app: AppHandle<R>, id: String) -> CommandResult<()> {
    let manager = downloads::manager(&app)?;
    manager
        .pause(&id)
        .await
        .map_err(crate::queue::manager::ManagerError::code)
}

/// Re-queues; source identity and the stage are re-verified when it starts.
#[tauri::command]
fn resume_download<R: Runtime>(app: AppHandle<R>, id: String) -> CommandResult<()> {
    let manager = downloads::manager(&app)?;
    manager
        .resume(&id)
        .map_err(crate::queue::manager::ManagerError::code)
}

#[tauri::command]
fn refresh_download_url(
    id: String,
    new_url: String,
    headers: Option<Headers>,
) -> CommandResult<()> {
    let _ = (id, new_url, headers);
    Err(UNIMPLEMENTED)
}

#[tauri::command]
async fn delete_download<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    delete_file_on_disk: bool,
) -> CommandResult<()> {
    let manager = downloads::manager(&app)?;
    manager
        .delete(&id, delete_file_on_disk)
        .await
        .map_err(crate::queue::manager::ManagerError::code)
}

/// `0` = unlimited; persisted in `settings`; applies within one quantum.
#[tauri::command]
fn set_global_speed_limit<R: Runtime>(app: AppHandle<R>, bytes_per_sec: f64) -> CommandResult<()> {
    let manager = downloads::manager(&app)?;
    let limit = downloads::speed_limit(bytes_per_sec)?;
    manager
        .set_global_limit(limit)
        .map_err(crate::queue::manager::ManagerError::code)
}

/// Additive (Milestone A, DL-05 per-task limit): `0` = no task limit.
#[tauri::command]
fn set_download_speed_limit<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    bytes_per_sec: f64,
) -> CommandResult<()> {
    let manager = downloads::manager(&app)?;
    let limit = downloads::speed_limit(bytes_per_sec)?;
    manager
        .set_task_limit(&id, limit)
        .map_err(crate::queue::manager::ManagerError::code)
}

#[tauri::command]
fn control_queue(queue_id: String, action: QueueAction) -> CommandResult<()> {
    let _ = (queue_id, action);
    Err(UNIMPLEMENTED)
}

#[tauri::command]
fn update_queue_config(config: QueueConfigDto) -> CommandResult<()> {
    let _ = config;
    Err(UNIMPLEMENTED)
}

#[tauri::command]
fn open_completed_file(id: String, reveal_in_explorer: bool) -> CommandResult<()> {
    let _ = (id, reveal_in_explorer);
    Err(UNIMPLEMENTED)
}

/// Versions of the verified app-owned sidecars; an empty string means the
/// tool is missing or failed verification (it is never looked up on PATH).
#[tauri::command]
async fn get_media_tools_status<R: Runtime>(app: AppHandle<R>) -> CommandResult<MediaToolsStatus> {
    let service = downloads::media_service(&app).ok_or(MediaError::ToolsUnavailable.code())?;
    let (ytdlp, ffmpeg) = service.tools_status().await;
    Ok(MediaToolsStatus::new(ytdlp, ffmpeg))
}

/// Explicit, user-triggered yt-dlp update from the canonical official
/// release (`media::updater`). Progress goes to the local main webview as
/// `media://ytdlp-update-progress`; failures keep the previous executable
/// and answer a fixed `Update*` / `MediaToolBusy` code.
#[tauri::command]
async fn update_ytdlp_verified<R: Runtime>(app: AppHandle<R>) -> CommandResult<YtdlpUpdateResult> {
    let service = downloads::media_service(&app).ok_or(MediaError::ToolsUnavailable.code())?;
    let emitter = app.clone();
    let progress: Arc<ProgressFn> = Arc::new(move |stage: Stage, percent: u8, message: &'static str| {
        let _ = emitter.emit_to(
            downloads::MAIN_WEBVIEW,
            YTDLP_UPDATE_EVENT,
            YtdlpUpdateProgress {
                stage: stage.as_str(),
                percent,
                message: message.to_owned(),
            },
        );
    });
    let result = match HttpsFetcher::new() {
        Ok(fetcher) => service.update_ytdlp(&fetcher, Arc::clone(&progress)).await,
        Err(err) => Err(err),
    };
    match result {
        Ok((old, new)) => Ok(YtdlpUpdateResult::new(old, new)),
        Err(err) => {
            (*progress)(Stage::Error, 100, err.code());
            Err(err.code())
        }
    }
}

#[tauri::command]
fn get_app_settings(settings: Option<AppSettingsDto>) -> CommandResult<AppSettingsDto> {
    let _ = settings;
    Err(UNIMPLEMENTED)
}

#[tauri::command]
fn save_app_settings(settings: Option<AppSettingsDto>) -> CommandResult<AppSettingsDto> {
    let _ = settings;
    Err(UNIMPLEMENTED)
}
