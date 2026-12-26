//! Explicit, user-triggered `yt-dlp.exe` update (SPEC §3.4 item 3, UI-07).
//!
//! Flow (every check fails closed; the current executable is untouched
//! until the final atomic rename):
//! 1. `GET https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest`
//!    (exact URL, HTTPS only, ≤ 2 MiB JSON).
//! 2. Release checks: not a draft/prerelease; `tag_name` is
//!    `YYYY.MM.DD[.N]`; exactly one asset named exactly `yt-dlp.exe` and
//!    exactly one named exactly `SHA2-256SUMS` (missing or duplicate assets
//!    fail); each `browser_download_url` must be exactly
//!    `https://github.com/yt-dlp/yt-dlp/releases/download/<tag>/<name>`;
//!    declared sizes within bounds (`SHA2-256SUMS` ≤ 64 KiB,
//!    `yt-dlp.exe` 1–128 MiB).
//! 3. Downloads follow redirects only to HTTPS hosts on
//!    [`ALLOWED_DOWNLOAD_HOSTS`] (≤ 5 hops, no userinfo); bodies are capped at
//!    the declared size and must match it exactly.
//! 4. `SHA2-256SUMS`: every non-empty line must be `<64 hex><sep><name>`;
//!    exactly one line for `yt-dlp.exe` (duplicates fail). The downloaded
//!    bytes must hash to it and start with `MZ`.
//! 5. Install into the app-owned managed directory (`<app local data>\bin`,
//!    never `%TEMP%`): write a uniquely named `.new` file, sync, re-hash it
//!    from disk, ask the new binary for `--version` (must equal the tag), then
//!    — only while no yt-dlp run is active — `rename` it over `yt-dlp.exe`
//!    (atomic on one volume) and write the digest record.
//!
//! Progress events: `fetching` (0–90 %), `verifying_sha256` (90–99 %),
//! `completed` (100 %) or `error` with a fixed code as message.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{HeaderValue, ACCEPT, USER_AGENT};
use reqwest::Url;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::sidecar::{format_record, record_path, ManagedRecord, Tool};
use crate::engine::checksum::to_hex;

pub const RELEASES_API: &str = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
pub const ASSET_NAME: &str = "yt-dlp.exe";
pub const SUMS_NAME: &str = "SHA2-256SUMS";
const DOWNLOAD_PATH_PREFIX: &str = "/yt-dlp/yt-dlp/releases/download/";
/// Hosts a release download may be served from (GitHub's redirect targets).
pub const ALLOWED_DOWNLOAD_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
const API_HOST: &str = "api.github.com";
pub const MAX_RELEASE_JSON: u64 = 2 * 1024 * 1024;
pub const MAX_SUMS: u64 = 64 * 1024;
pub const MIN_EXE: u64 = 1024 * 1024;
pub const MAX_EXE: u64 = 128 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
/// Generic client name; no user or machine data.
const CLIENT_NAME: &str = "VelocityDM-yt-dlp-updater";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateError {
    ToolsUnavailable,
    InProgress,
    Busy,
    Network,
    HttpStatus,
    OriginRejected,
    TooLarge,
    InvalidRelease,
    MissingAsset,
    DuplicateAsset,
    SizeMismatch,
    SumsMalformed,
    MissingDigest,
    DuplicateDigest,
    DigestMismatch,
    NotExecutable,
    VersionMismatch,
    Disk,
}

impl UpdateError {
    pub fn code(self) -> &'static str {
        match self {
            Self::ToolsUnavailable => "MediaToolsUnavailable",
            Self::InProgress => "UpdateInProgress",
            Self::Busy => "MediaToolBusy",
            Self::Network => "UpdateNetworkError",
            Self::HttpStatus => "UpdateHttpStatus",
            Self::OriginRejected => "UpdateOriginRejected",
            Self::TooLarge => "UpdateTooLarge",
            Self::InvalidRelease => "UpdateInvalidRelease",
            Self::MissingAsset => "UpdateMissingAsset",
            Self::DuplicateAsset => "UpdateDuplicateAsset",
            Self::SizeMismatch => "UpdateSizeMismatch",
            Self::SumsMalformed => "UpdateSumsMalformed",
            Self::MissingDigest => "UpdateMissingDigest",
            Self::DuplicateDigest => "UpdateDuplicateDigest",
            Self::DigestMismatch => "UpdateDigestMismatch",
            Self::NotExecutable => "UpdateNotExecutable",
            Self::VersionMismatch => "UpdateVersionMismatch",
            Self::Disk => "UpdateDiskError",
        }
    }
}

/// `media://ytdlp-update-progress` stages (frozen wire values).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Fetching,
    VerifyingSha256,
    Completed,
    Error,
}

impl Stage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fetching => "fetching",
            Self::VerifyingSha256 => "verifying_sha256",
            Self::Completed => "completed",
            Self::Error => "error",
        }
    }
}

pub type ProgressFn = dyn Fn(Stage, u8, &'static str) + Send + Sync;
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Byte source for the updater (HTTPS in the app, in-memory in tests).
/// `on_bytes` receives the running byte count.
pub trait Fetcher: Send + Sync {
    fn fetch<'a>(
        &'a self,
        url: &'a Url,
        max_bytes: u64,
        on_bytes: &'a (dyn Fn(u64) + Send + Sync),
    ) -> BoxFuture<'a, Result<Vec<u8>, UpdateError>>;
}

// ---------------------------------------------------------------------------
// Origin policy
// ---------------------------------------------------------------------------

fn plain_https(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.port(), None | Some(443))
}

/// A redirect hop (or final URL) of an asset download.
pub fn redirect_allowed(url: &Url) -> bool {
    plain_https(url)
        && url
            .host_str()
            .is_some_and(|host| ALLOWED_DOWNLOAD_HOSTS.contains(&host))
}

/// The release metadata URL must be exactly the canonical API endpoint.
pub fn api_url_allowed(url: &Url) -> bool {
    plain_https(url) && url.host_str() == Some(API_HOST) && url.as_str() == RELEASES_API
}

/// `https://github.com/yt-dlp/yt-dlp/releases/download/<tag>/<name>`, exactly.
pub fn asset_url_allowed(url: &Url, tag: &str, name: &str) -> bool {
    plain_https(url)
        && url.host_str() == Some("github.com")
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path() == format!("{DOWNLOAD_PATH_PREFIX}{tag}/{name}")
}

pub fn valid_tag(tag: &str) -> bool {
    let parts: Vec<&str> = tag.split('.').collect();
    let digits = |s: &str, min: usize, max: usize| {
        (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
    };
    match parts.as_slice() {
        [y, m, d] => digits(y, 4, 4) && digits(m, 2, 2) && digits(d, 2, 2),
        [y, m, d, n] => digits(y, 4, 4) && digits(m, 2, 2) && digits(d, 2, 2) && digits(n, 1, 9),
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Release metadata and SHA2-256SUMS
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asset {
    pub url: Url,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    pub tag: String,
    pub exe: Asset,
    pub sums: Asset,
}

fn single_asset(assets: &[Value], name: &str, tag: &str, min: u64, max: u64) -> Result<Asset, UpdateError> {
    let matches: Vec<&Value> = assets
        .iter()
        .filter(|asset| asset.get("name").and_then(Value::as_str) == Some(name))
        .collect();
    let asset = match matches.as_slice() {
        [] => return Err(UpdateError::MissingAsset),
        [one] => *one,
        _ => return Err(UpdateError::DuplicateAsset),
    };
    if let Some(state) = asset.get("state").and_then(Value::as_str) {
        if state != "uploaded" {
            return Err(UpdateError::InvalidRelease);
        }
    }
    let raw_url = asset
        .get("browser_download_url")
        .and_then(Value::as_str)
        .ok_or(UpdateError::InvalidRelease)?;
    let url = Url::parse(raw_url).map_err(|_| UpdateError::OriginRejected)?;
    if !asset_url_allowed(&url, tag, name) {
        return Err(UpdateError::OriginRejected);
    }
    let size = asset
        .get("size")
        .and_then(Value::as_u64)
        .ok_or(UpdateError::InvalidRelease)?;
    if !(min..=max).contains(&size) {
        return Err(UpdateError::TooLarge);
    }
    Ok(Asset { url, size })
}

/// Validates the `releases/latest` document (step 2).
pub fn parse_release(body: &[u8]) -> Result<Release, UpdateError> {
    let doc: Value = serde_json::from_slice(body).map_err(|_| UpdateError::InvalidRelease)?;
    if doc.get("draft").and_then(Value::as_bool) == Some(true)
        || doc.get("prerelease").and_then(Value::as_bool) == Some(true)
    {
        return Err(UpdateError::InvalidRelease);
    }
    let tag = doc
        .get("tag_name")
        .and_then(Value::as_str)
        .filter(|tag| valid_tag(tag))
        .ok_or(UpdateError::InvalidRelease)?
        .to_owned();
    let assets = doc
        .get("assets")
        .and_then(Value::as_array)
        .ok_or(UpdateError::InvalidRelease)?;
    if assets.len() > 500 {
        return Err(UpdateError::InvalidRelease);
    }
    let exe = single_asset(assets, ASSET_NAME, &tag, MIN_EXE, MAX_EXE)?;
    let sums = single_asset(assets, SUMS_NAME, &tag, 1, MAX_SUMS)?;
    Ok(Release { tag, exe, sums })
}

/// The lowercase digest for `name` in a `SHA2-256SUMS` body (step 4).
pub fn digest_for(sums: &[u8], name: &str) -> Result<String, UpdateError> {
    if sums.len() as u64 > MAX_SUMS {
        return Err(UpdateError::TooLarge);
    }
    let text = std::str::from_utf8(sums).map_err(|_| UpdateError::SumsMalformed)?;
    let mut found: Option<String> = None;
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        if line.len() < 64 || !line.is_char_boundary(64) {
            return Err(UpdateError::SumsMalformed);
        }
        let (hash, rest) = line.split_at(64);
        if !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(UpdateError::SumsMalformed);
        }
        // `sha256sum` separators: two spaces (text) or space + `*` (binary).
        let entry = rest
            .strip_prefix("  ")
            .or_else(|| rest.strip_prefix(" *"))
            .ok_or(UpdateError::SumsMalformed)?;
        if entry.is_empty() || entry.contains(['/', '\\']) {
            return Err(UpdateError::SumsMalformed);
        }
        if entry == name {
            if found.is_some() {
                return Err(UpdateError::DuplicateDigest);
            }
            found = Some(hash.to_ascii_lowercase());
        }
    }
    found.ok_or(UpdateError::MissingDigest)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    to_hex(hasher.finalize().as_slice())
}

// ---------------------------------------------------------------------------
// Fetch + verify (steps 1-4)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct VerifiedRelease {
    pub tag: String,
    pub sha256: String,
    pub bytes: Vec<u8>,
}

/// Steps 1–2: the validated release document.
pub async fn fetch_release(fetcher: &dyn Fetcher, progress: &ProgressFn) -> Result<Release, UpdateError> {
    progress(Stage::Fetching, 0, "fetching");
    let api = Url::parse(RELEASES_API).map_err(|_| UpdateError::OriginRejected)?;
    if !api_url_allowed(&api) {
        return Err(UpdateError::OriginRejected);
    }
    let body = fetcher.fetch(&api, MAX_RELEASE_JSON, &|_| {}).await?;
    parse_release(&body)
}

/// Steps 1–4. Nothing is written to disk here.
pub async fn fetch_verified_release(
    fetcher: &dyn Fetcher,
    progress: &ProgressFn,
) -> Result<VerifiedRelease, UpdateError> {
    let release = fetch_release(fetcher, progress).await?;
    download_verified(fetcher, &release, progress).await
}

/// Steps 3–4 for an already validated release.
pub async fn download_verified(
    fetcher: &dyn Fetcher,
    release: &Release,
    progress: &ProgressFn,
) -> Result<VerifiedRelease, UpdateError> {
    // Defence in depth: the URLs were checked by `parse_release`.
    if !asset_url_allowed(&release.sums.url, &release.tag, SUMS_NAME)
        || !asset_url_allowed(&release.exe.url, &release.tag, ASSET_NAME)
    {
        return Err(UpdateError::OriginRejected);
    }
    let sums = fetcher.fetch(&release.sums.url, release.sums.size, &|_| {}).await?;
    if sums.len() as u64 != release.sums.size {
        return Err(UpdateError::SizeMismatch);
    }
    let expected = digest_for(&sums, ASSET_NAME)?;
    progress(Stage::Fetching, 5, "fetching");

    let total = release.exe.size;
    let report = move |bytes: u64| {
        let percent = 5 + (bytes.min(total) * 85 / total.max(1)) as u8;
        progress(Stage::Fetching, percent.min(90), "fetching");
    };
    let exe = fetcher.fetch(&release.exe.url, total, &report).await?;
    if exe.len() as u64 != total {
        return Err(UpdateError::SizeMismatch);
    }

    progress(Stage::VerifyingSha256, 90, "verifying_sha256");
    let actual = sha256_hex(&exe);
    if actual != expected {
        return Err(UpdateError::DigestMismatch);
    }
    if exe.get(..2) != Some(b"MZ".as_slice()) {
        return Err(UpdateError::NotExecutable);
    }
    Ok(VerifiedRelease {
        tag: release.tag.clone(),
        sha256: actual,
        bytes: exe,
    })
}

// ---------------------------------------------------------------------------
// Install (step 5)
// ---------------------------------------------------------------------------

fn unique_suffix() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u32(std::process::id());
    hasher.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    format!("{:016x}", hasher.finish())
}

fn write_synced(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Hooks the installer needs from the running app.
pub trait InstallHooks {
    /// Runs `<path> --version` and returns the printed version.
    fn version_of(&self, path: &Path) -> Option<String>;
    /// Blocks new yt-dlp runs; `Err(Busy)` while any run is active. The
    /// returned guard re-allows runs when dropped.
    fn exclusive(&self) -> Result<Box<dyn Send>, UpdateError>;
}

/// Step 5 (blocking). On every error the current `yt-dlp.exe` is unchanged
/// and the temporary file is removed.
pub fn install(managed_dir: &Path, release: &VerifiedRelease, hooks: &dyn InstallHooks) -> Result<(), UpdateError> {
    std::fs::create_dir_all(managed_dir).map_err(|_| UpdateError::Disk)?;
    let target = managed_dir.join(Tool::YtDlp.file_name());
    let temp = managed_dir.join(format!(".yt-dlp-{}.new.exe", unique_suffix()));
    let cleanup = |path: &PathBuf| {
        let _ = std::fs::remove_file(path);
    };

    if write_synced(&temp, &release.bytes).is_err() {
        cleanup(&temp);
        return Err(UpdateError::Disk);
    }
    let on_disk = match std::fs::read(&temp) {
        Ok(bytes) => sha256_hex(&bytes),
        Err(_) => {
            cleanup(&temp);
            return Err(UpdateError::Disk);
        }
    };
    if on_disk != release.sha256 {
        cleanup(&temp);
        return Err(UpdateError::DigestMismatch);
    }
    if hooks.version_of(&temp).as_deref() != Some(release.tag.as_str()) {
        cleanup(&temp);
        return Err(UpdateError::VersionMismatch);
    }
    let guard = match hooks.exclusive() {
        Ok(guard) => guard,
        Err(err) => {
            cleanup(&temp);
            return Err(err);
        }
    };
    // Atomic replace on the same volume; a running or locked old copy makes
    // this fail and the old copy stays.
    if std::fs::rename(&temp, &target).is_err() {
        cleanup(&temp);
        return Err(UpdateError::Busy);
    }
    let record = ManagedRecord {
        sha256: release.sha256.clone(),
        version: release.tag.clone(),
    };
    let record_temp = managed_dir.join(format!(".record.{}.new", unique_suffix()));
    let recorded = write_synced(&record_temp, format_record(&record).as_bytes()).is_ok()
        && std::fs::rename(&record_temp, record_path(managed_dir)).is_ok();
    drop(guard);
    if !recorded {
        // The new copy has no matching record, so it is never used (the
        // bundled copy is); the user can retry.
        cleanup(&record_temp);
        return Err(UpdateError::Disk);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// HTTPS fetcher (production)
// ---------------------------------------------------------------------------

/// HTTPS-only client: redirects only to [`ALLOWED_DOWNLOAD_HOSTS`], no proxy,
/// no cookies, bounded timeouts, generic `User-Agent`.
pub struct HttpsFetcher {
    client: reqwest::Client,
}

impl HttpsFetcher {
    pub fn new() -> Result<Self, UpdateError> {
        let policy = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= MAX_REDIRECTS {
                attempt.error("too many redirects")
            } else if redirect_allowed(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("redirect target rejected")
            }
        });
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(policy)
            .referer(false)
            .no_proxy()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(30))
            .timeout(Duration::from_secs(15 * 60))
            .build()
            .map_err(|_| UpdateError::Network)?;
        Ok(Self { client })
    }
}

impl Fetcher for HttpsFetcher {
    fn fetch<'a>(
        &'a self,
        url: &'a Url,
        max_bytes: u64,
        on_bytes: &'a (dyn Fn(u64) + Send + Sync),
    ) -> BoxFuture<'a, Result<Vec<u8>, UpdateError>> {
        Box::pin(async move {
            let is_api = api_url_allowed(url);
            if !is_api && !redirect_allowed(url) {
                return Err(UpdateError::OriginRejected);
            }
            let accept = if is_api {
                "application/vnd.github+json"
            } else {
                "application/octet-stream"
            };
            let mut response = self
                .client
                .get(url.clone())
                .header(USER_AGENT, HeaderValue::from_static(CLIENT_NAME))
                .header(ACCEPT, HeaderValue::from_static(accept))
                .send()
                .await
                .map_err(|_| UpdateError::Network)?;
            if response.status().as_u16() != 200 {
                return Err(UpdateError::HttpStatus);
            }
            let final_ok = if is_api {
                api_url_allowed(response.url())
            } else {
                redirect_allowed(response.url())
            };
            if !final_ok {
                return Err(UpdateError::OriginRejected);
            }
            if response.content_length().is_some_and(|len| len > max_bytes) {
                return Err(UpdateError::TooLarge);
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| UpdateError::Network)? {
                if body.len() as u64 + chunk.len() as u64 > max_bytes {
                    return Err(UpdateError::TooLarge);
                }
                body.extend_from_slice(&chunk);
                on_bytes(body.len() as u64);
            }
            Ok(body)
        })
    }
}

/// Shared handle so one fetcher can be reused (tests keep a recorder).
pub type SharedFetcher = Arc<dyn Fetcher>;
