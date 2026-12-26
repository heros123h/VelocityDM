//! Verified yt-dlp updater tests. No network: release metadata and assets
//! come from an in-memory [`Fetcher`] that enforces the same origin policy
//! and size caps as the production `HttpsFetcher`, and records every URL it
//! was asked for. Install tests write into a fresh temp directory and use
//! fake [`InstallHooks`] (no process is started).

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use reqwest::Url;
use serde_json::json;

use super::service::{MediaConfig, MediaService};
use super::sidecar::{self, Tool, ToolDirs};
use super::tests::TempDir;
use super::updater::{
    self, api_url_allowed, asset_url_allowed, digest_for, parse_release, redirect_allowed, sha256_hex,
    valid_tag, Asset, BoxFuture, Fetcher, HttpsFetcher, InstallHooks, Release, Stage, UpdateError,
    VerifiedRelease, ASSET_NAME, MAX_EXE, MIN_EXE, RELEASES_API, SUMS_NAME,
};

const TAG: &str = "2025.10.22";

fn url(text: &str) -> Url {
    Url::parse(text).expect("test URL parses")
}

fn asset_url(tag: &str, name: &str) -> String {
    format!("https://github.com/yt-dlp/yt-dlp/releases/download/{tag}/{name}")
}

/// A fake `yt-dlp.exe`: `MZ` + deterministic filler, above the size floor.
fn fake_exe(seed: u8) -> Vec<u8> {
    let len = MIN_EXE as usize + 4096 + seed as usize;
    let mut bytes: Vec<u8> = (0..len).map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed)).collect();
    bytes[0] = b'M';
    bytes[1] = b'Z';
    bytes
}

fn sums_for(entries: &[(&str, &str)]) -> Vec<u8> {
    let mut text = String::new();
    for (hash, name) in entries {
        text.push_str(&format!("{hash}  {name}\n"));
    }
    text.into_bytes()
}

fn release_doc(tag: &str, assets: serde_json::Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "tag_name": tag,
        "draft": false,
        "prerelease": false,
        "assets": assets,
    }))
    .unwrap()
}

fn standard_assets(tag: &str, exe_size: usize, sums_size: usize) -> serde_json::Value {
    json!([
        {"name": "yt-dlp", "browser_download_url": asset_url(tag, "yt-dlp"), "size": 3_000_000, "state": "uploaded"},
        {"name": ASSET_NAME, "browser_download_url": asset_url(tag, ASSET_NAME), "size": exe_size, "state": "uploaded"},
        {"name": "yt-dlp_x86.exe", "browser_download_url": asset_url(tag, "yt-dlp_x86.exe"), "size": 9_000_000},
        {"name": SUMS_NAME, "browser_download_url": asset_url(tag, SUMS_NAME), "size": sums_size, "state": "uploaded"},
    ])
}

/// In-memory fetcher; mirrors `HttpsFetcher`'s pre-request origin check and
/// byte cap.
#[derive(Default)]
struct MemoryFetcher {
    routes: HashMap<String, Vec<u8>>,
    log: Mutex<Vec<String>>,
}

impl MemoryFetcher {
    fn with(mut self, target: &str, body: Vec<u8>) -> Self {
        self.routes.insert(url(target).to_string(), body);
        self
    }

    fn requested(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }

    /// A consistent, valid release for `exe`.
    fn release(exe: &[u8]) -> Self {
        let sums = sums_for(&[
            (&"0".repeat(64), "yt-dlp"),
            (&sha256_hex(exe), ASSET_NAME),
            (&"f".repeat(64), "yt-dlp_x86.exe"),
        ]);
        Self::default()
            .with(RELEASES_API, release_doc(TAG, standard_assets(TAG, exe.len(), sums.len())))
            .with(&asset_url(TAG, SUMS_NAME), sums)
            .with(&asset_url(TAG, ASSET_NAME), exe.to_vec())
    }
}

impl Fetcher for MemoryFetcher {
    fn fetch<'a>(
        &'a self,
        url: &'a Url,
        max_bytes: u64,
        on_bytes: &'a (dyn Fn(u64) + Send + Sync),
    ) -> BoxFuture<'a, Result<Vec<u8>, UpdateError>> {
        Box::pin(async move {
            self.log.lock().unwrap().push(url.to_string());
            if !api_url_allowed(url) && !redirect_allowed(url) {
                return Err(UpdateError::OriginRejected);
            }
            let body = self.routes.get(url.as_str()).cloned().ok_or(UpdateError::HttpStatus)?;
            if body.len() as u64 > max_bytes {
                return Err(UpdateError::TooLarge);
            }
            on_bytes(body.len() as u64);
            Ok(body)
        })
    }
}

type Events = Arc<Mutex<Vec<(Stage, u8)>>>;

fn recorder() -> (Events, impl Fn(Stage, u8, &'static str) + Send + Sync + 'static) {
    let events: Events = Arc::default();
    let sink = Arc::clone(&events);
    (events, move |stage: Stage, percent: u8, _message: &'static str| {
        sink.lock().unwrap().push((stage, percent));
    })
}

fn block_on<F: std::future::Future>(fut: F) -> F::Output {
    tauri::async_runtime::block_on(fut)
}

// ---------------------------------------------------------------------------
// Origin policy
// ---------------------------------------------------------------------------

#[test]
fn api_url_must_be_exact_canonical_https_endpoint() {
    assert!(api_url_allowed(&url(RELEASES_API)));
    for bad in [
        "http://api.github.com/repos/yt-dlp/yt-dlp/releases/latest",
        "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest?per_page=1",
        "https://api.github.com/repos/evil/yt-dlp/releases/latest",
        "https://api.github.com:8443/repos/yt-dlp/yt-dlp/releases/latest",
        "https://user@api.github.com/repos/yt-dlp/yt-dlp/releases/latest",
        "https://api.github.com.evil.example/repos/yt-dlp/yt-dlp/releases/latest",
    ] {
        assert!(!api_url_allowed(&url(bad)), "{bad}");
    }
}

#[test]
fn asset_urls_must_be_exact_github_release_paths() {
    assert!(asset_url_allowed(&url(&asset_url(TAG, ASSET_NAME)), TAG, ASSET_NAME));
    // The default port is normalised away by the URL parser.
    assert!(asset_url_allowed(
        &url(&format!("https://github.com:443/yt-dlp/yt-dlp/releases/download/{TAG}/{ASSET_NAME}")),
        TAG,
        ASSET_NAME
    ));
    for bad in [
        format!("http://github.com/yt-dlp/yt-dlp/releases/download/{TAG}/{ASSET_NAME}"),
        format!("https://github.com:8443/yt-dlp/yt-dlp/releases/download/{TAG}/{ASSET_NAME}"),
        format!("https://objects.githubusercontent.com/yt-dlp/yt-dlp/releases/download/{TAG}/{ASSET_NAME}"),
        format!("https://github.com/evil/yt-dlp/releases/download/{TAG}/{ASSET_NAME}"),
        format!("https://github.com/yt-dlp/yt-dlp/releases/download/2020.01.01/{ASSET_NAME}"),
        format!("https://github.com/yt-dlp/yt-dlp/releases/download/{TAG}/yt-dlp_x86.exe"),
        format!("https://github.com/yt-dlp/yt-dlp/releases/download/{TAG}/{ASSET_NAME}?x=1"),
        format!("https://github.com/yt-dlp/yt-dlp/releases/download/{TAG}/{ASSET_NAME}#f"),
        format!("https://a:b@github.com/yt-dlp/yt-dlp/releases/download/{TAG}/{ASSET_NAME}"),
    ] {
        assert!(!asset_url_allowed(&url(&bad), TAG, ASSET_NAME), "{bad}");
    }
}

#[test]
fn redirects_only_to_allowed_https_hosts() {
    for ok in [
        "https://github.com/x",
        "https://objects.githubusercontent.com/github-production-release-asset/1",
        "https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=a",
    ] {
        assert!(redirect_allowed(&url(ok)), "{ok}");
    }
    for bad in [
        "http://objects.githubusercontent.com/x",
        "https://evil.example/x",
        "https://githubusercontent.com/x",
        "https://objects.githubusercontent.com.evil.example/x",
        "https://u:p@objects.githubusercontent.com/x",
        "https://objects.githubusercontent.com:444/x",
        "https://127.0.0.1/x",
    ] {
        assert!(!redirect_allowed(&url(bad)), "{bad}");
    }
}

#[test]
fn production_fetcher_refuses_foreign_origins_before_any_request() {
    let fetcher = HttpsFetcher::new().expect("client builds offline");
    let noop = |_: u64| {};
    for bad in [
        "https://evil.example/yt-dlp.exe",
        "http://github.com/yt-dlp/yt-dlp/releases/download/2025.10.22/yt-dlp.exe",
        "https://api.github.com/repos/evil/x/releases/latest",
    ] {
        let target = url(bad);
        let result = block_on(fetcher.fetch(&target, 1024, &noop));
        assert_eq!(result.err(), Some(UpdateError::OriginRejected), "{bad}");
    }
}

#[test]
fn release_tags_are_date_versions_only() {
    for ok in ["2025.10.22", "2024.01.01.1", "2023.12.31.123456789"] {
        assert!(valid_tag(ok), "{ok}");
    }
    for bad in ["", "v2025.10.22", "2025.1.22", "2025.10", "2025.10.22.", "2025.10.22.x", "2025.10.22.1.2", "../x"] {
        assert!(!valid_tag(bad), "{bad}");
    }
}

// ---------------------------------------------------------------------------
// Release document
// ---------------------------------------------------------------------------

#[test]
fn release_document_happy_path() {
    let doc = release_doc(TAG, standard_assets(TAG, 20_000_000, 1200));
    let release = parse_release(&doc).expect("valid release");
    assert_eq!(release.tag, TAG);
    assert_eq!(release.exe.url.as_str(), asset_url(TAG, ASSET_NAME));
    assert_eq!(release.exe.size, 20_000_000);
    assert_eq!(release.sums.url.as_str(), asset_url(TAG, SUMS_NAME));
    assert_eq!(release.sums.size, 1200);
}

#[test]
fn release_document_missing_and_duplicate_assets() {
    let only_sums = json!([{"name": SUMS_NAME, "browser_download_url": asset_url(TAG, SUMS_NAME), "size": 100}]);
    assert_eq!(parse_release(&release_doc(TAG, only_sums)), Err(UpdateError::MissingAsset));

    let only_exe = json!([{"name": ASSET_NAME, "browser_download_url": asset_url(TAG, ASSET_NAME), "size": 2_000_000}]);
    assert_eq!(parse_release(&release_doc(TAG, only_exe)), Err(UpdateError::MissingAsset));

    let duplicate_exe = json!([
        {"name": ASSET_NAME, "browser_download_url": asset_url(TAG, ASSET_NAME), "size": 2_000_000},
        {"name": ASSET_NAME, "browser_download_url": asset_url(TAG, ASSET_NAME), "size": 2_000_001},
        {"name": SUMS_NAME, "browser_download_url": asset_url(TAG, SUMS_NAME), "size": 100},
    ]);
    assert_eq!(parse_release(&release_doc(TAG, duplicate_exe)), Err(UpdateError::DuplicateAsset));

    let duplicate_sums = json!([
        {"name": ASSET_NAME, "browser_download_url": asset_url(TAG, ASSET_NAME), "size": 2_000_000},
        {"name": SUMS_NAME, "browser_download_url": asset_url(TAG, SUMS_NAME), "size": 100},
        {"name": SUMS_NAME, "browser_download_url": asset_url(TAG, SUMS_NAME), "size": 100},
    ]);
    assert_eq!(parse_release(&release_doc(TAG, duplicate_sums)), Err(UpdateError::DuplicateAsset));

    // Near-miss names are not the asset.
    let near_miss = json!([
        {"name": "YT-DLP.EXE", "browser_download_url": asset_url(TAG, "YT-DLP.EXE"), "size": 2_000_000},
        {"name": "yt-dlp.exe ", "browser_download_url": asset_url(TAG, "yt-dlp.exe "), "size": 2_000_000},
        {"name": SUMS_NAME, "browser_download_url": asset_url(TAG, SUMS_NAME), "size": 100},
    ]);
    assert_eq!(parse_release(&release_doc(TAG, near_miss)), Err(UpdateError::MissingAsset));
}

#[test]
fn release_document_non_https_or_foreign_asset_origin_is_rejected() {
    for exe_url in [
        format!("http://github.com/yt-dlp/yt-dlp/releases/download/{TAG}/{ASSET_NAME}"),
        format!("https://objects.githubusercontent.com/x/{ASSET_NAME}"),
        format!("https://github.com/attacker/yt-dlp/releases/download/{TAG}/{ASSET_NAME}"),
        format!("https://github.com/yt-dlp/yt-dlp/releases/download/2024.01.01/{ASSET_NAME}"),
        "not a url".to_owned(),
    ] {
        let assets = json!([
            {"name": ASSET_NAME, "browser_download_url": exe_url, "size": 2_000_000},
            {"name": SUMS_NAME, "browser_download_url": asset_url(TAG, SUMS_NAME), "size": 100},
        ]);
        assert_eq!(parse_release(&release_doc(TAG, assets)), Err(UpdateError::OriginRejected), "{exe_url}");
    }
}

#[test]
fn release_document_state_sizes_and_flags() {
    let with = |exe_size: u64, sums_size: u64, state: &str| {
        json!([
            {"name": ASSET_NAME, "browser_download_url": asset_url(TAG, ASSET_NAME), "size": exe_size, "state": state},
            {"name": SUMS_NAME, "browser_download_url": asset_url(TAG, SUMS_NAME), "size": sums_size},
        ])
    };
    assert_eq!(parse_release(&release_doc(TAG, with(MIN_EXE - 1, 100, "uploaded"))), Err(UpdateError::TooLarge));
    assert_eq!(parse_release(&release_doc(TAG, with(MAX_EXE + 1, 100, "uploaded"))), Err(UpdateError::TooLarge));
    assert_eq!(parse_release(&release_doc(TAG, with(MIN_EXE, 0, "uploaded"))), Err(UpdateError::TooLarge));
    assert_eq!(
        parse_release(&release_doc(TAG, with(MIN_EXE, updater::MAX_SUMS + 1, "uploaded"))),
        Err(UpdateError::TooLarge)
    );
    assert_eq!(parse_release(&release_doc(TAG, with(MIN_EXE, 100, "new"))), Err(UpdateError::InvalidRelease));
    assert!(parse_release(&release_doc(TAG, with(MIN_EXE, 100, "uploaded"))).is_ok());

    assert_eq!(parse_release(&release_doc("v1.0", with(MIN_EXE, 100, "uploaded"))), Err(UpdateError::InvalidRelease));
    let mut draft: serde_json::Value = serde_json::from_slice(&release_doc(TAG, with(MIN_EXE, 100, "uploaded"))).unwrap();
    draft["draft"] = json!(true);
    assert_eq!(parse_release(&serde_json::to_vec(&draft).unwrap()), Err(UpdateError::InvalidRelease));
    draft["draft"] = json!(false);
    draft["prerelease"] = json!(true);
    assert_eq!(parse_release(&serde_json::to_vec(&draft).unwrap()), Err(UpdateError::InvalidRelease));
    assert_eq!(parse_release(b"{not json"), Err(UpdateError::InvalidRelease));
    assert_eq!(parse_release(b"{\"tag_name\":\"2025.10.22\"}"), Err(UpdateError::InvalidRelease));
}

// ---------------------------------------------------------------------------
// SHA2-256SUMS
// ---------------------------------------------------------------------------

#[test]
fn sums_lookup_exact_name_and_separators() {
    let hash = "AB".repeat(32);
    let sums = format!(
        "{}  yt-dlp\r\n{hash} *{ASSET_NAME}\n\n{}  yt-dlp.exe.sig\n",
        "0".repeat(64),
        "1".repeat(64)
    );
    assert_eq!(digest_for(sums.as_bytes(), ASSET_NAME), Ok("ab".repeat(32)));
}

#[test]
fn sums_duplicate_missing_and_malformed_entries_fail() {
    let a = "a".repeat(64);
    let b = "b".repeat(64);
    assert_eq!(
        digest_for(&sums_for(&[(&a, ASSET_NAME), (&b, ASSET_NAME)]), ASSET_NAME),
        Err(UpdateError::DuplicateDigest)
    );
    // Even two identical lines are a duplicate.
    assert_eq!(
        digest_for(&sums_for(&[(&a, ASSET_NAME), (&a, ASSET_NAME)]), ASSET_NAME),
        Err(UpdateError::DuplicateDigest)
    );
    assert_eq!(digest_for(&sums_for(&[(&a, "yt-dlp")]), ASSET_NAME), Err(UpdateError::MissingDigest));
    assert_eq!(digest_for(b"", ASSET_NAME), Err(UpdateError::MissingDigest));
    for bad in [
        format!("{}  {ASSET_NAME}\n", "a".repeat(63)),
        format!("{}  {ASSET_NAME}\n", "g".repeat(64)),
        format!("{a} {ASSET_NAME}\n"),
        format!("{a}\t{ASSET_NAME}\n"),
        format!("{a}  dir/{ASSET_NAME}\n"),
        format!("{a}  ..\\{ASSET_NAME}\n"),
        format!("{a}  \n"),
    ] {
        assert_eq!(digest_for(bad.as_bytes(), ASSET_NAME), Err(UpdateError::SumsMalformed), "{bad:?}");
    }
    assert_eq!(digest_for(&[0xff, 0xfe], ASSET_NAME), Err(UpdateError::SumsMalformed));
    let huge = vec![b'a'; updater::MAX_SUMS as usize + 1];
    assert_eq!(digest_for(&huge, ASSET_NAME), Err(UpdateError::TooLarge));
}

// ---------------------------------------------------------------------------
// Fetch + verify (no network)
// ---------------------------------------------------------------------------

#[test]
fn verified_release_end_to_end_reports_progress_and_only_touches_release_urls() {
    let exe = fake_exe(1);
    let fetcher = MemoryFetcher::release(&exe);
    let (events, progress) = recorder();
    let verified = block_on(updater::fetch_verified_release(&fetcher, &progress)).expect("verified");
    assert_eq!(verified.tag, TAG);
    assert_eq!(verified.sha256, sha256_hex(&exe));
    assert_eq!(verified.bytes, exe);

    assert_eq!(
        fetcher.requested(),
        vec![
            url(RELEASES_API).to_string(),
            url(&asset_url(TAG, SUMS_NAME)).to_string(),
            url(&asset_url(TAG, ASSET_NAME)).to_string(),
        ],
        "metadata, then sums, then the executable; nothing else"
    );
    let events = events.lock().unwrap().clone();
    assert_eq!(events.first(), Some(&(Stage::Fetching, 0)));
    assert_eq!(events.last(), Some(&(Stage::VerifyingSha256, 90)));
    assert!(events.windows(2).all(|w| w[0].1 <= w[1].1), "monotonic percent: {events:?}");
    assert!(!events.iter().any(|(s, _)| *s == Stage::Completed), "completion is reported after install");
}

#[test]
fn digest_mismatch_is_rejected() {
    let exe = fake_exe(2);
    let mut tampered = exe.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 0x55;
    // SUMS lists the genuine digest; the served bytes are tampered (same size).
    let sums = sums_for(&[(&sha256_hex(&exe), ASSET_NAME)]);
    let fetcher = MemoryFetcher::default()
        .with(RELEASES_API, release_doc(TAG, standard_assets(TAG, tampered.len(), sums.len())))
        .with(&asset_url(TAG, SUMS_NAME), sums)
        .with(&asset_url(TAG, ASSET_NAME), tampered);
    let (events, progress) = recorder();
    let result = block_on(updater::fetch_verified_release(&fetcher, &progress));
    assert_eq!(result.err(), Some(UpdateError::DigestMismatch));
    assert!(events.lock().unwrap().iter().any(|(s, _)| *s == Stage::VerifyingSha256));
}

#[test]
fn duplicate_digest_in_served_sums_stops_before_executable_download() {
    let exe = fake_exe(3);
    let sums = sums_for(&[(&sha256_hex(&exe), ASSET_NAME), (&"c".repeat(64), ASSET_NAME)]);
    let fetcher = MemoryFetcher::default()
        .with(RELEASES_API, release_doc(TAG, standard_assets(TAG, exe.len(), sums.len())))
        .with(&asset_url(TAG, SUMS_NAME), sums)
        .with(&asset_url(TAG, ASSET_NAME), exe);
    let (_, progress) = recorder();
    let result = block_on(updater::fetch_verified_release(&fetcher, &progress));
    assert_eq!(result.err(), Some(UpdateError::DuplicateDigest));
    assert!(
        !fetcher.requested().contains(&url(&asset_url(TAG, ASSET_NAME)).to_string()),
        "executable must not be fetched after a bad SUMS file"
    );
}

#[test]
fn duplicate_asset_in_metadata_stops_before_any_asset_download() {
    let exe = fake_exe(4);
    let assets = json!([
        {"name": ASSET_NAME, "browser_download_url": asset_url(TAG, ASSET_NAME), "size": exe.len()},
        {"name": ASSET_NAME, "browser_download_url": asset_url(TAG, ASSET_NAME), "size": exe.len()},
        {"name": SUMS_NAME, "browser_download_url": asset_url(TAG, SUMS_NAME), "size": 100},
    ]);
    let fetcher = MemoryFetcher::default().with(RELEASES_API, release_doc(TAG, assets));
    let (_, progress) = recorder();
    let result = block_on(updater::fetch_verified_release(&fetcher, &progress));
    assert_eq!(result.err(), Some(UpdateError::DuplicateAsset));
    assert_eq!(fetcher.requested(), vec![url(RELEASES_API).to_string()]);
}

#[test]
fn size_mismatch_and_non_executable_are_rejected() {
    // Served executable shorter than declared.
    let exe = fake_exe(5);
    let sums = sums_for(&[(&sha256_hex(&exe), ASSET_NAME)]);
    let fetcher = MemoryFetcher::default()
        .with(RELEASES_API, release_doc(TAG, standard_assets(TAG, exe.len() + 10, sums.len())))
        .with(&asset_url(TAG, SUMS_NAME), sums.clone())
        .with(&asset_url(TAG, ASSET_NAME), exe.clone());
    let (_, progress) = recorder();
    assert_eq!(
        block_on(updater::fetch_verified_release(&fetcher, &progress)).err(),
        Some(UpdateError::SizeMismatch)
    );

    // Served executable longer than declared: capped by the fetcher.
    let fetcher = MemoryFetcher::default()
        .with(RELEASES_API, release_doc(TAG, standard_assets(TAG, exe.len() - 10, sums.len())))
        .with(&asset_url(TAG, SUMS_NAME), sums)
        .with(&asset_url(TAG, ASSET_NAME), exe);
    assert_eq!(
        block_on(updater::fetch_verified_release(&fetcher, &progress)).err(),
        Some(UpdateError::TooLarge)
    );

    // Hash matches but the bytes are not a PE image.
    let mut not_pe = fake_exe(6);
    not_pe[0] = b'#';
    let sums = sums_for(&[(&sha256_hex(&not_pe), ASSET_NAME)]);
    let fetcher = MemoryFetcher::default()
        .with(RELEASES_API, release_doc(TAG, standard_assets(TAG, not_pe.len(), sums.len())))
        .with(&asset_url(TAG, SUMS_NAME), sums)
        .with(&asset_url(TAG, ASSET_NAME), not_pe);
    assert_eq!(
        block_on(updater::fetch_verified_release(&fetcher, &progress)).err(),
        Some(UpdateError::NotExecutable)
    );
}

#[test]
fn download_verified_rechecks_origins_without_fetching() {
    let fetcher = MemoryFetcher::default();
    let (_, progress) = recorder();
    let release = Release {
        tag: TAG.to_owned(),
        exe: Asset {
            url: url(&format!("http://github.com/yt-dlp/yt-dlp/releases/download/{TAG}/{ASSET_NAME}")),
            size: MIN_EXE,
        },
        sums: Asset {
            url: url(&asset_url(TAG, SUMS_NAME)),
            size: 100,
        },
    };
    assert_eq!(
        block_on(updater::download_verified(&fetcher, &release, &progress)).err(),
        Some(UpdateError::OriginRejected)
    );
    assert!(fetcher.requested().is_empty());
}

// ---------------------------------------------------------------------------
// Install (step 5)
// ---------------------------------------------------------------------------

struct FakeHooks {
    version: Option<String>,
    busy: bool,
    seen_sha: Mutex<Option<String>>,
    exclusive_calls: AtomicUsize,
    managed: PathBuf,
}

impl FakeHooks {
    fn new(managed: &Path, version: Option<&str>, busy: bool) -> Self {
        Self {
            version: version.map(str::to_owned),
            busy,
            seen_sha: Mutex::new(None),
            exclusive_calls: AtomicUsize::new(0),
            managed: managed.to_path_buf(),
        }
    }
}

impl InstallHooks for FakeHooks {
    fn version_of(&self, path: &Path) -> Option<String> {
        // The candidate is the uniquely named temp copy inside the managed
        // directory, never the live `yt-dlp.exe`.
        assert_eq!(path.parent(), Some(self.managed.as_path()));
        assert_ne!(path.file_name().and_then(|n| n.to_str()), Some(ASSET_NAME));
        *self.seen_sha.lock().unwrap() = Some(sha256_hex(&fs::read(path).ok()?));
        self.version.clone()
    }

    fn exclusive(&self) -> Result<Box<dyn Send>, UpdateError> {
        self.exclusive_calls.fetch_add(1, Ordering::SeqCst);
        if self.busy {
            Err(UpdateError::Busy)
        } else {
            Ok(Box::new(()))
        }
    }
}

fn verified(exe: Vec<u8>) -> VerifiedRelease {
    VerifiedRelease {
        tag: TAG.to_owned(),
        sha256: sha256_hex(&exe),
        bytes: exe,
    }
}

fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

const OLD: &[u8] = b"MZ old yt-dlp";

#[test]
fn install_replaces_atomically_and_writes_matching_record() {
    let temp = TempDir::new("install-ok");
    let managed = temp.sub("bin");
    fs::write(managed.join(ASSET_NAME), OLD).unwrap();
    let release = verified(fake_exe(7));
    let hooks = FakeHooks::new(&managed, Some(TAG), false);

    updater::install(&managed, &release, &hooks).expect("install");
    assert_eq!(fs::read(managed.join(ASSET_NAME)).unwrap(), release.bytes);
    assert_eq!(hooks.seen_sha.lock().unwrap().as_deref(), Some(release.sha256.as_str()));
    assert_eq!(hooks.exclusive_calls.load(Ordering::SeqCst), 1);
    let record = sidecar::read_record(&managed).expect("record written");
    assert_eq!((record.sha256.as_str(), record.version.as_str()), (release.sha256.as_str(), TAG));
    assert_eq!(entries(&managed), vec![ASSET_NAME.to_owned(), format!("{ASSET_NAME}.sha256")]);
}

#[test]
fn install_version_mismatch_keeps_old_copy_and_cleans_up() {
    let temp = TempDir::new("install-version");
    let managed = temp.sub("bin");
    fs::write(managed.join(ASSET_NAME), OLD).unwrap();
    for version in [None, Some("2020.01.01")] {
        let hooks = FakeHooks::new(&managed, version, false);
        assert_eq!(updater::install(&managed, &verified(fake_exe(8)), &hooks), Err(UpdateError::VersionMismatch));
        assert_eq!(hooks.exclusive_calls.load(Ordering::SeqCst), 0, "no swap attempted");
        assert_eq!(fs::read(managed.join(ASSET_NAME)).unwrap(), OLD);
        assert_eq!(entries(&managed), vec![ASSET_NAME.to_owned()]);
    }
}

#[test]
fn install_tampered_release_and_busy_tool_keep_old_copy() {
    let temp = TempDir::new("install-tamper");
    let managed = temp.sub("bin");
    fs::write(managed.join(ASSET_NAME), OLD).unwrap();

    let mut tampered = verified(fake_exe(9));
    tampered.sha256 = "0".repeat(64);
    let hooks = FakeHooks::new(&managed, Some(TAG), false);
    assert_eq!(updater::install(&managed, &tampered, &hooks), Err(UpdateError::DigestMismatch));
    assert!(hooks.seen_sha.lock().unwrap().is_none(), "unverified bytes are never executed");
    assert_eq!(entries(&managed), vec![ASSET_NAME.to_owned()]);

    let busy = FakeHooks::new(&managed, Some(TAG), true);
    assert_eq!(updater::install(&managed, &verified(fake_exe(10)), &busy), Err(UpdateError::Busy));
    assert_eq!(fs::read(managed.join(ASSET_NAME)).unwrap(), OLD);
    assert_eq!(entries(&managed), vec![ASSET_NAME.to_owned()]);
    assert!(sidecar::read_record(&managed).is_none());
}

// ---------------------------------------------------------------------------
// Service-level update (explicit action, no network)
// ---------------------------------------------------------------------------

fn offline_service(temp: &TempDir) -> MediaService {
    let data = temp.sub("data");
    MediaService::new(MediaConfig {
        dirs: ToolDirs {
            ytdlp_bundled: None,
            ffmpeg_bundled: None,
            managed: data.join("bin"),
        },
        data_dir: data,
        connect_timeout: std::time::Duration::from_secs(5),
        read_timeout: std::time::Duration::from_secs(5),
        manifest_timeout: std::time::Duration::from_secs(10),
        probe_timeout: std::time::Duration::from_secs(10),
        tool_timeout: std::time::Duration::from_secs(30),
    })
}

#[test]
fn service_update_with_digest_mismatch_installs_nothing() {
    let temp = TempDir::new("service-update");
    let service = offline_service(&temp);
    let exe = fake_exe(11);
    let sums = sums_for(&[(&"d".repeat(64), ASSET_NAME)]);
    let fetcher = MemoryFetcher::default()
        .with(RELEASES_API, release_doc(TAG, standard_assets(TAG, exe.len(), sums.len())))
        .with(&asset_url(TAG, SUMS_NAME), sums)
        .with(&asset_url(TAG, ASSET_NAME), exe);
    let (events, progress) = recorder();
    let progress: Arc<updater::ProgressFn> = Arc::new(progress);
    let result = block_on(service.update_ytdlp(&fetcher, progress));
    assert_eq!(result, Err(UpdateError::DigestMismatch));
    assert!(!service.managed_dir().join(Tool::YtDlp.file_name()).exists());
    assert!(!events.lock().unwrap().iter().any(|(s, _)| *s == Stage::Completed));
}

#[test]
fn service_update_unverifiable_binary_is_never_installed() {
    // Valid digest, but the binary cannot report the release version (it is
    // not a real program): the swap must not happen.
    let temp = TempDir::new("service-version");
    let service = offline_service(&temp);
    let exe = fake_exe(12);
    let fetcher = MemoryFetcher::release(&exe);
    let (events, progress) = recorder();
    let progress: Arc<updater::ProgressFn> = Arc::new(progress);
    let result = block_on(service.update_ytdlp(&fetcher, progress));
    assert_eq!(result, Err(UpdateError::VersionMismatch));
    let managed = service.managed_dir();
    assert!(!managed.join(ASSET_NAME).exists());
    assert!(sidecar::read_record(&managed).is_none());
    if managed.exists() {
        assert!(entries(&managed).is_empty(), "temp copy removed: {:?}", entries(&managed));
    }
    assert!(!events.lock().unwrap().iter().any(|(s, _)| *s == Stage::Completed));
}
