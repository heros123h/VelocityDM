//! Test-only adapter for a synthetic multipart create request.

use std::any::TypeId;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use reqwest::Url;
use tauri::{test::MockRuntime, Builder, Manager, Runtime, Webview};

use crate::engine::admission::Admission;
use crate::engine::download_publish::{
    download_and_publish, DownloadPublishError, PublishedDownload,
};

use super::dto::{CreateDownloadInput, DownloadItemDto, EngineKind};
use super::{CommandResult, UNIMPLEMENTED};

pub(super) const STAGE_ID: &str = "mvp-create-publish";
const BYTE_LIMIT: u64 = 4096;
const CONNECTIONS: u16 = 1;
const FIXTURE_PUBLISH_FAILED: &str = "FixturePublishFailed";

struct FixtureAuthority {
    url: Url,
    stage_root: PathBuf,
    destination_root: PathBuf,
}

/// Opts a mock app into publishing with the fixture's private, same-volume roots.
pub(super) fn with_fixture_authority(
    builder: Builder<MockRuntime>,
    url: &Url,
    stage_root: &Path,
    destination_root: &Path,
) -> Builder<MockRuntime> {
    builder.manage(FixtureAuthority {
        url: url.clone(),
        stage_root: stage_root.to_owned(),
        destination_root: destination_root.to_owned(),
    })
}

pub(super) async fn create_from_fixture<R: Runtime>(
    webview: Webview<R>,
    input: CreateDownloadInput,
) -> CommandResult<DownloadItemDto> {
    // Tauri's dispatch checks the invoke origin before this local app command.
    if TypeId::of::<R>() != TypeId::of::<MockRuntime>() || webview.label() != "main" {
        return Err(UNIMPLEMENTED);
    }
    let fixture = webview
        .app_handle()
        .try_state::<FixtureAuthority>()
        .ok_or(UNIMPLEMENTED)?;

    let created_at = SystemTime::now();
    let published = create_and_publish(
        input.clone(),
        &fixture.url,
        &fixture.stage_root,
        &fixture.destination_root,
    )
    .await
    .map_err(|_| FIXTURE_PUBLISH_FAILED)?;
    let published_bytes = std::fs::metadata(&published.path)
        .map_err(|_| FIXTURE_PUBLISH_FAILED)?
        .len();

    DownloadItemDto::from_published_fixture(
        input,
        &published.path,
        published_bytes,
        created_at,
        u32::from(CONNECTIONS),
    )
    .ok_or(FIXTURE_PUBLISH_FAILED)
}

#[derive(Debug)]
pub(super) enum CreatePublishError {
    UnsupportedInput,
    InvalidFixtureUrl,
    UrlMismatch,
    DestinationMismatch,
    Engine(DownloadPublishError),
}

/// The fixture supplies the URL and owns both existing roots on the same volume.
pub(super) async fn create_and_publish(
    input: CreateDownloadInput,
    fixture_url: &Url,
    stage_root: &Path,
    destination_root: &Path,
) -> Result<PublishedDownload, CreatePublishError> {
    if !matches!(input.engine_kind(), EngineKind::Multipart)
        || !input.start_immediately()
        || input.has_optional_fields()
    {
        return Err(CreatePublishError::UnsupportedInput);
    }

    if fixture_url.scheme() != "http"
        || fixture_url.host_str() != Some("127.0.0.1")
        || fixture_url.port().unwrap_or(0) == 0
        || !fixture_url.username().is_empty()
        || fixture_url.password().is_some()
        || fixture_url.fragment().is_some()
    {
        return Err(CreatePublishError::InvalidFixtureUrl);
    }
    if input.url() != fixture_url.as_str() {
        return Err(CreatePublishError::UrlMismatch);
    }
    if OsStr::new(input.save_dir()) != destination_root.as_os_str() {
        return Err(CreatePublishError::DestinationMismatch);
    }

    let admission = Admission::new(1, BYTE_LIMIT, BYTE_LIMIT).expect("fixed fixture limits");
    download_and_publish(
        &admission,
        fixture_url.clone(),
        stage_root.to_path_buf(),
        STAGE_ID.to_owned(),
        usize::from(CONNECTIONS),
        destination_root.to_path_buf(),
        input.file_name().to_owned(),
    )
    .await
    .map_err(CreatePublishError::Engine)
}
