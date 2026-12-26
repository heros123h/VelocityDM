//! Admitted ranged download followed by no-replace publication (CORE-08B).
//!
//! Internal only: not wired to IPC/Tauri commands. The contract below is
//! pinned by `download_publish_tests.rs`.
//!
//! Contract of [`download_and_publish`], in order:
//! 1. **Name first.** `filename` is checked with
//!    [`validate_filename`](super::finalize::validate_filename) before
//!    anything else. A rejected name is
//!    [`DownloadPublishError::InvalidFilename`] (`ErrorKind::InvalidInput`):
//!    no admission slot is taken, no HTTP request is sent, and nothing is
//!    created under `stage_root` or `destination_root`.
//! 2. **Download.** The existing admitted ranged download
//!    ([`download_ranged_admitted`](super::ranged_download::download_ranged_admitted))
//!    is awaited with the shared `admission`, `url`, `stage_root`, `id` and
//!    `requested_connections`, unchanged. Any failure is
//!    [`DownloadPublishError::Download`] carrying the original error, and no
//!    publication is attempted: `destination_root/filename` is never created.
//!    This is not a promise that nothing exists under `destination_root`: a
//!    failure after the stage was claimed (e.g. a transfer or sync failure)
//!    leaves the incomplete `stage_root/.velocitydm-{id}/` artifact in place,
//!    and if `stage_root` is or lies inside `destination_root` that staging
//!    directory is visible there.
//!    Its `Ok(stage)` is the only proof used that every planned byte was
//!    written and the payload's `sync_data` succeeded; this module does not
//!    re-read, re-hash or re-sync the stage.
//! 3. **Publish.** The staged payload is published as
//!    `destination_root/filename` with
//!    [`publish_synced_artifact`](super::finalize::publish_synced_artifact)
//!    (one no-replace hard link) on a blocking worker thread. An existing
//!    entry at the destination is never replaced or modified: the unmodified
//!    OS error (e.g. `AlreadyExists`) is returned as
//!    [`DownloadPublishError::Publish`] together with the retained stage path.
//!    A failed join of that worker is [`DownloadPublishError::PublishWorker`].
//! 4. **Outcome.** `Ok(`[`PublishedDownload`]`)` with the published path and
//!    the retained stage path. The stage is never removed, renamed or
//!    rewritten on any path; retained stages are a separate lifecycle
//!    concern. No retry and no cleanup.
//!
//! Preconditions (trusted, not verified): `stage_root` and
//! `destination_root` are existing, caller-trusted directories on the same
//! volume, on a filesystem that supports hard links.
//!
//! Explicit non-guarantees: `Ok` means the published name is *visible now*.
//! The destination directory entry is not synced, so nothing is claimed
//! about its survival across power loss or an OS crash. No defence against
//! untrusted writers inside either root. No cancellation API.
//!
//! Execution model and dropped futures (describes current behavior only; it
//! is **not** a cancellation guarantee): the returned future first awaits the
//! admitted download, whose single blocking worker owns the admission permit
//! and the stage (see `ranged_download`). Only after that future resolves to
//! `Ok` is a separate blocking publication task spawned, and the future then
//! only awaits its join handle. With the current implementation:
//! - If the future is dropped while the download is in progress, the download
//!   worker keeps running to completion and keeps its permit until it
//!   finishes. No publication task has been spawned, so nothing is published
//!   for that call; the stage is left in place.
//! - If the future is dropped while awaiting the publication task, that task
//!   is detached, not aborted: it may still create the destination link. The
//!   caller then observes no result, and the destination may or may not
//!   contain the published name.
//!
//! Either way, nothing is ever removed, renamed or replaced in response.

use std::fmt;
use std::io;
use std::path::PathBuf;

use tauri::async_runtime;

use super::admission::Admission;
use super::finalize::{publish_synced_artifact, validate_filename};
use super::ranged_download::{download_ranged_admitted, RangedDownloadError};

/// Successful outcome of [`download_and_publish`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishedDownload {
    /// The published file: `destination_root.join(filename)`.
    pub path: PathBuf,
    /// The retained, synced staging payload (a second directory entry for the
    /// same file). Must not be modified; removing it is the caller's call.
    pub stage: PathBuf,
}

/// Why [`download_and_publish`] failed. See the module docs.
#[derive(Debug)]
pub enum DownloadPublishError {
    /// `filename` was rejected before any admission, network or filesystem
    /// access (`ErrorKind::InvalidInput`).
    InvalidFilename(io::Error),
    /// The admitted ranged download failed; nothing was published.
    Download(RangedDownloadError),
    /// The payload was staged and synced, but the no-replace publication
    /// failed with this unmodified OS error. The stage is retained at `stage`.
    Publish { stage: PathBuf, source: io::Error },
    /// The blocking publication worker panicked or could not be joined; the
    /// stage is retained at `stage` and the publication outcome is unknown.
    PublishWorker { stage: PathBuf },
}

impl fmt::Display for DownloadPublishError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            // Never echo the (possibly hostile) name itself.
            Self::InvalidFilename(err) => write!(f, "invalid destination file name: {err}"),
            Self::Download(err) => write!(f, "download failed: {err}"),
            Self::Publish { .. } => f.write_str("could not publish the staged download"),
            Self::PublishWorker { .. } => f.write_str("publication worker failed"),
        }
    }
}

impl std::error::Error for DownloadPublishError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::InvalidFilename(err) | Self::Publish { source: err, .. } => Some(err),
            Self::Download(err) => Some(err),
            Self::PublishWorker { .. } => None,
        }
    }
}

/// Validate `filename`, download `url` through the shared `admission` into
/// `stage_root/.velocitydm-{id}/payload.vdmpart`, then publish that synced
/// stage as `destination_root/filename` without replacing anything. See the
/// module docs for the contract.
pub(crate) async fn download_and_publish(
    admission: &Admission,
    url: reqwest::Url,
    stage_root: PathBuf,
    id: String,
    requested_connections: usize,
    destination_root: PathBuf,
    filename: String,
) -> Result<PublishedDownload, DownloadPublishError> {
    // 1. Name first: pure check, before admission, network or filesystem.
    validate_filename(&filename).map_err(DownloadPublishError::InvalidFilename)?;

    // 2. Admitted ranged download, arguments passed through unchanged. Its
    // `Ok(stage)` is the sole proof that every byte was written and synced.
    let stage = download_ranged_admitted(admission, url, stage_root, id, requested_connections)
        .await
        .map_err(DownloadPublishError::Download)?;

    // 3. One no-replace hard link on a separate blocking worker, joined here.
    // No pre-check, retry, fallback or cleanup; the stage is never touched.
    let worker_stage = stage.clone();
    let joined = async_runtime::spawn_blocking(move || {
        publish_synced_artifact(&worker_stage, &destination_root, &filename)
    })
    .await;

    // 4. Outcome; the stage path is retained on every path.
    match joined {
        Ok(Ok(path)) => Ok(PublishedDownload { path, stage }),
        Ok(Err(source)) => Err(DownloadPublishError::Publish { stage, source }),
        Err(_join_error) => Err(DownloadPublishError::PublishWorker { stage }),
    }
}
