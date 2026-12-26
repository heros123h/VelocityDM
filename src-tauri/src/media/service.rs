//! [`MediaService`]: the managed media engine state (Tauri state + shared
//! with the download manager).
//!
//! - `probe`: HLS natively (manifest fetched with the Milestone A policy
//!   client: no redirects, no proxy, no cookies, bounded body), DASH and
//!   social URLs through `yt-dlp -J`. Offered format ids are remembered per
//!   exact URL ([`ProbeCache`], bounded, 2 h TTL) so `create_download` can
//!   refuse any id the app did not offer.
//! - `run_download`: stage 1 into a fresh stage (`downloading`), stage 2 /
//!   post-processing (`merging`), returning the produced file inside the
//!   stage. The caller verifies and publishes it.
//! - `verify_output`: FFmpeg demux of every packet plus expected streams.
//! - `update_ytdlp`: the verified updater; yt-dlp runs and the final swap
//!   are mutually exclusive.

use std::collections::VecDeque;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::header::{HeaderValue, ACCEPT_ENCODING};
use reqwest::Url;
use serde_json::Value;
use tauri::async_runtime;

use super::ffmpeg::{self, StreamSummary};
use super::formats::{self, MediaFormat, AUDIO_MP3_ID};
use super::hls::{self, Playlist};
use super::process::{self, Invocation, Limits, RunError, Stream};
use super::router::{self, Engine, Route, StreamKind};
use super::sidecar::{self, Tool, ToolDirs, VerifiedTool, VerifyCache};
use super::stage;
use super::updater::{self, Fetcher, InstallHooks, ProgressFn, Stage, UpdateError};
use super::ytdlp;
use super::MediaError;
use crate::engine::cancel::CancelToken;
use crate::engine::http_client::build_download_client;

const PROBE_CACHE_LIMIT: usize = 32;
const PROBE_CACHE_TTL: Duration = Duration::from_secs(2 * 60 * 60);
const MAX_PROBE_JSON: usize = 48 * 1024 * 1024;
const MAX_LOG: usize = 256 * 1024;
const UNKNOWN: u64 = u64::MAX;

#[derive(Debug, Clone)]
pub struct MediaConfig {
    pub dirs: ToolDirs,
    /// App-owned root (`<app local data>`): `run\`, `cache\`, `bin\`.
    pub data_dir: PathBuf,
    pub connect_timeout: Duration,
    pub read_timeout: Duration,
    pub manifest_timeout: Duration,
    pub probe_timeout: Duration,
    pub tool_timeout: Duration,
}

impl MediaConfig {
    pub fn production(data_dir: &Path) -> Self {
        Self {
            dirs: ToolDirs::production(data_dir),
            data_dir: data_dir.to_path_buf(),
            connect_timeout: Duration::from_secs(15),
            read_timeout: Duration::from_secs(30),
            manifest_timeout: Duration::from_secs(30),
            probe_timeout: Duration::from_secs(120),
            tool_timeout: Duration::from_secs(12 * 60 * 60),
        }
    }
}

/// Live progress of one media run (read by the manager's tick).
#[derive(Debug)]
pub struct MediaProgress {
    downloaded: AtomicU64,
    total: AtomicU64,
    eta_ms: AtomicU64,
}

impl Default for MediaProgress {
    fn default() -> Self {
        Self {
            downloaded: AtomicU64::new(0),
            total: AtomicU64::new(UNKNOWN),
            eta_ms: AtomicU64::new(UNKNOWN),
        }
    }
}

impl MediaProgress {
    pub fn set_downloaded(&self, bytes: u64) {
        self.downloaded.store(bytes, Ordering::Relaxed);
    }

    pub fn set_total(&self, total: Option<u64>) {
        self.total.store(total.unwrap_or(UNKNOWN), Ordering::Relaxed);
    }

    pub fn set_eta(&self, seconds: Option<f64>) {
        let value = seconds
            .filter(|s| s.is_finite() && *s >= 0.0)
            .map(|s| (s * 1000.0) as u64)
            .unwrap_or(UNKNOWN);
        self.eta_ms.store(value, Ordering::Relaxed);
    }

    pub fn downloaded(&self) -> u64 {
        self.downloaded.load(Ordering::Relaxed)
    }

    pub fn total(&self) -> Option<u64> {
        Some(self.total.load(Ordering::Relaxed)).filter(|t| *t != UNKNOWN)
    }

    pub fn eta_seconds(&self) -> Option<f64> {
        Some(self.eta_ms.load(Ordering::Relaxed))
            .filter(|t| *t != UNKNOWN)
            .map(|ms| ms as f64 / 1000.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaPhase {
    Merging,
}

pub type PhaseFn = dyn Fn(MediaPhase) + Send + Sync;

/// One media download run.
#[derive(Debug, Clone)]
pub struct MediaJob {
    pub id: String,
    pub url: Url,
    pub engine: Engine,
    pub format_id: String,
    pub save_dir: PathBuf,
}

/// The produced (not yet verified or published) file inside the stage.
#[derive(Debug, Clone)]
pub struct MediaOutput {
    pub path: PathBuf,
    pub expects_video: bool,
    pub expects_audio: bool,
    pub audio_only: bool,
}

/// What `probe_url` reports for media.
#[derive(Debug, Clone)]
pub struct MediaProbe {
    pub engine: Engine,
    pub title: Option<String>,
    pub duration_sec: Option<f64>,
    pub thumbnail_url: Option<String>,
    pub formats: Vec<MediaFormat>,
    /// Suggested file name stem (no extension; the format decides it).
    pub stem: String,
}

#[derive(Debug, Clone)]
struct ProbeEntry {
    url: String,
    engine: Engine,
    format_ids: Vec<String>,
    at: Instant,
}

struct Inner {
    config: MediaConfig,
    verify_cache: VerifyCache,
    probes: Mutex<VecDeque<ProbeEntry>>,
    ytdlp_runs: AtomicUsize,
    swapping: AtomicBool,
    updating: AtomicBool,
}

#[derive(Clone)]
pub struct MediaService {
    inner: Arc<Inner>,
}

impl fmt::Debug for MediaService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("MediaService")
    }
}

/// Keeps yt-dlp "in use" so the updater cannot swap it.
struct RunGuard(Arc<Inner>);

impl Drop for RunGuard {
    fn drop(&mut self) {
        self.0.ytdlp_runs.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Clone, Copy)]
enum Flag {
    Updating,
    Swapping,
}

/// Clears a flag on drop.
struct FlagGuard(Arc<Inner>, Flag);

impl Drop for FlagGuard {
    fn drop(&mut self) {
        let flag = match self.1 {
            Flag::Updating => &self.0.updating,
            Flag::Swapping => &self.0.swapping,
        };
        flag.store(false, Ordering::SeqCst);
    }
}

fn unique_id(prefix: &str) -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    format!("{prefix}-{:016x}", hasher.finish())
}

fn tool_error(tool: Tool) -> MediaError {
    match tool {
        Tool::YtDlp => MediaError::YtDlpUnavailable,
        Tool::Ffmpeg => MediaError::FfmpegUnavailable,
    }
}

fn run_error(err: RunError) -> MediaError {
    match err {
        RunError::Cancelled => MediaError::Cancelled,
        RunError::TimedOut => MediaError::TimedOut,
        RunError::Spawn | RunError::Io => MediaError::ToolFailed,
    }
}

/// A readable stem from the URL path (skipping generic manifest names).
fn stem_from_url(url: &Url) -> String {
    const GENERIC: &[&str] = &["master", "index", "playlist", "manifest", "prog_index", "main", "stream", "video"];
    let segments: Vec<&str> = url
        .path_segments()
        .map(|s| s.filter(|seg| !seg.is_empty()).collect())
        .unwrap_or_default();
    for segment in segments.iter().rev() {
        let stem = segment.rsplit_once('.').map_or(*segment, |(stem, _)| stem);
        if !GENERIC.contains(&stem.to_ascii_lowercase().as_str()) {
            let clean = formats::sanitize_stem(stem);
            if clean != "media" {
                return clean;
            }
        }
    }
    "video".to_owned()
}

impl MediaService {
    pub fn new(config: MediaConfig) -> Self {
        Self {
            inner: Arc::new(Inner {
                config,
                verify_cache: VerifyCache::default(),
                probes: Mutex::new(VecDeque::new()),
                ytdlp_runs: AtomicUsize::new(0),
                swapping: AtomicBool::new(false),
                updating: AtomicBool::new(false),
            }),
        }
    }

    fn run_root(&self) -> PathBuf {
        self.inner.config.data_dir.join("run")
    }

    fn cache_dir(&self) -> PathBuf {
        self.inner.config.data_dir.join("cache").join("yt-dlp")
    }

    pub fn managed_dir(&self) -> PathBuf {
        self.inner.config.dirs.managed.clone()
    }

    fn ytdlp_guard(&self) -> Result<RunGuard, MediaError> {
        let inner = &self.inner;
        if inner.swapping.load(Ordering::SeqCst) {
            return Err(MediaError::ToolBusy);
        }
        inner.ytdlp_runs.fetch_add(1, Ordering::SeqCst);
        let guard = RunGuard(Arc::clone(inner));
        if inner.swapping.load(Ordering::SeqCst) {
            return Err(MediaError::ToolBusy);
        }
        Ok(guard)
    }

    /// Blocking: resolves and write-locks a verified tool.
    fn resolve(&self, tool: Tool) -> Result<VerifiedTool, MediaError> {
        sidecar::resolve(tool, &self.inner.config.dirs, &self.inner.verify_cache).map_err(|_| tool_error(tool))
    }

    // -----------------------------------------------------------------------
    // Probe cache
    // -----------------------------------------------------------------------

    fn remember(&self, url: &str, engine: Engine, formats: &[MediaFormat]) {
        let mut probes = self.inner.probes.lock().unwrap_or_else(|e| e.into_inner());
        probes.retain(|entry| entry.url != url && entry.at.elapsed() < PROBE_CACHE_TTL);
        probes.push_back(ProbeEntry {
            url: url.to_owned(),
            engine,
            format_ids: formats.iter().map(|f| f.format_id.clone()).collect(),
            at: Instant::now(),
        });
        while probes.len() > PROBE_CACHE_LIMIT {
            probes.pop_front();
        }
    }

    /// `create_download` gate: the id must come from the latest probe of
    /// exactly this URL, for this engine, within the TTL.
    pub fn check_offered(&self, url: &str, engine: Engine, format_id: &str) -> Result<(), MediaError> {
        if !formats::is_safe_format_id(format_id) {
            return Err(MediaError::FormatNotOffered);
        }
        let probes = self.inner.probes.lock().unwrap_or_else(|e| e.into_inner());
        let offered = probes.iter().rev().find(|entry| entry.url == url).is_some_and(|entry| {
            entry.engine == engine
                && entry.at.elapsed() < PROBE_CACHE_TTL
                && entry.format_ids.iter().any(|id| id == format_id)
        });
        if offered {
            Ok(())
        } else {
            Err(MediaError::FormatNotOffered)
        }
    }

    // -----------------------------------------------------------------------
    // Manifest fetch (policy client)
    // -----------------------------------------------------------------------

    async fn fetch_manifest(&self, url: &Url) -> Result<String, MediaError> {
        let config = &self.inner.config;
        let client = build_download_client(config.connect_timeout, config.read_timeout, config.manifest_timeout)
            .map_err(|_| MediaError::ProbeFailed)?;
        let mut response = client
            .get(url.clone())
            .header(ACCEPT_ENCODING, HeaderValue::from_static("identity"))
            .send()
            .await
            .map_err(|_| MediaError::ProbeFailed)?;
        if response.status().as_u16() != 200 || response.url() != url {
            return Err(MediaError::ProbeRejected);
        }
        if response
            .content_length()
            .is_some_and(|len| len > hls::MAX_PLAYLIST_BYTES as u64)
        {
            return Err(MediaError::InvalidManifest);
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| MediaError::ProbeFailed)? {
            if body.len() + chunk.len() > hls::MAX_PLAYLIST_BYTES {
                return Err(MediaError::InvalidManifest);
            }
            body.extend_from_slice(&chunk);
        }
        String::from_utf8(body).map_err(|_| MediaError::InvalidManifest)
    }

    async fn fetch_cancellable(&self, url: &Url, token: &CancelToken) -> Result<String, MediaError> {
        token
            .run(self.fetch_manifest(url))
            .await
            .unwrap_or(Err(MediaError::Cancelled))
    }

    /// Manifest flavour of a forced `hls_dash` URL without a known extension.
    async fn sniff(&self, url: &Url) -> Result<(StreamKind, String), MediaError> {
        let body = self.fetch_manifest(url).await?;
        let head = body.trim_start_matches('\u{feff}').trim_start();
        if head.starts_with("#EXTM3U") {
            Ok((StreamKind::Hls, body))
        } else if head.contains("<MPD") {
            Ok((StreamKind::Dash, body))
        } else {
            Err(MediaError::ProbeRejected)
        }
    }

    // -----------------------------------------------------------------------
    // Probe
    // -----------------------------------------------------------------------

    pub async fn probe(&self, url: &Url, route: Route) -> Result<MediaProbe, MediaError> {
        let probe = match route {
            Route::Multipart => return Err(MediaError::ProbeRejected),
            Route::YtDlp => self.probe_ytdlp(url, Engine::YtDlp, false).await?,
            Route::Stream(StreamKind::Hls) => self.probe_hls(url, None).await?,
            Route::Stream(StreamKind::Dash) => self.probe_ytdlp(url, Engine::HlsDash, true).await?,
            Route::Stream(StreamKind::Detect) => match self.sniff(url).await? {
                (StreamKind::Hls, body) => self.probe_hls(url, Some(body)).await?,
                _ => self.probe_ytdlp(url, Engine::HlsDash, true).await?,
            },
        };
        self.remember(url.as_str(), probe.engine, &probe.formats);
        Ok(probe)
    }

    async fn ensure_ffmpeg(&self) -> Result<(), MediaError> {
        let service = self.clone();
        async_runtime::spawn_blocking(move || service.resolve(Tool::Ffmpeg).map(drop))
            .await
            .map_err(|_| MediaError::FfmpegUnavailable)?
    }

    async fn probe_hls(&self, url: &Url, prefetched: Option<String>) -> Result<MediaProbe, MediaError> {
        self.ensure_ffmpeg().await?;
        let body = match prefetched {
            Some(body) => body,
            None => self.fetch_manifest(url).await?,
        };
        let playlist = hls::parse(&body, url)?;
        let (formats, duration) = match &playlist {
            Playlist::Master { variants, audio } => {
                // Duration plus DRM/live check on the top variant and the
                // first separate audio rendition.
                let top = variants
                    .iter()
                    .max_by_key(|v| (v.height, v.bandwidth))
                    .ok_or(MediaError::NoFormats)?;
                let media = hls::parse(&self.fetch_manifest(&top.uri).await?, &top.uri)?;
                let duration = match media {
                    Playlist::Media { duration_sec } => Some(duration_sec),
                    Playlist::Master { .. } => return Err(MediaError::InvalidManifest),
                };
                if let Some(uri) = audio.iter().find_map(|r| r.uri.clone()) {
                    hls::parse(&self.fetch_manifest(&uri).await?, &uri)?;
                }
                (hls::master_formats(variants, audio, duration), duration)
            }
            Playlist::Media { duration_sec } => (hls::media_formats(), Some(*duration_sec)),
        };
        Ok(MediaProbe {
            engine: Engine::HlsDash,
            title: None,
            duration_sec: duration,
            thumbnail_url: None,
            formats,
            stem: stem_from_url(url),
        })
    }

    async fn probe_ytdlp(&self, url: &Url, engine: Engine, generic: bool) -> Result<MediaProbe, MediaError> {
        let guard = self.ytdlp_guard()?;
        let service = self.clone();
        let target = url.clone();
        let output = async_runtime::spawn_blocking(move || service.run_ytdlp_probe(&target, generic))
            .await
            .map_err(|_| MediaError::ToolFailed)??;
        drop(guard);
        let json: Value = serde_json::from_slice(&output).map_err(|_| MediaError::InvalidManifest)?;
        let info = formats::ytdlp_info(&json)?;
        let stem = info
            .title
            .as_deref()
            .map(formats::sanitize_stem)
            .filter(|stem| stem != "media")
            .unwrap_or_else(|| stem_from_url(url));
        Ok(MediaProbe {
            engine,
            title: info.title,
            duration_sec: info.duration_sec,
            thumbnail_url: info.thumbnail_url,
            formats: info.formats,
            stem,
        })
    }

    fn run_ytdlp_probe(&self, url: &Url, generic: bool) -> Result<Vec<u8>, MediaError> {
        let ytdlp = self.resolve(Tool::YtDlp)?;
        let ffmpeg = self.resolve(Tool::Ffmpeg)?;
        let cache = self.cache_dir();
        fs::create_dir_all(&cache).map_err(|_| MediaError::DiskError)?;
        let work = stage::create_work_dir(&self.run_root(), &unique_id("probe"))
            .map_err(|_| MediaError::DiskError)?;
        let invocation = Invocation {
            program: ytdlp.path.clone(),
            args: ytdlp::probe_args(url, &ffmpeg.path, &cache, generic),
            work_dir: work.clone(),
        };
        let limits = Limits {
            timeout: self.inner.config.probe_timeout,
            max_capture: MAX_PROBE_JSON,
        };
        let result = process::run(&invocation, limits, &|| false, &mut |_, _| {});
        stage::remove_work_dir(&work);
        drop((ytdlp, ffmpeg));
        let finished = result.map_err(run_error)?;
        if finished.truncated {
            return Err(MediaError::InvalidManifest);
        }
        if !finished.success {
            return Err(classify_ytdlp_failure(&finished.stderr));
        }
        Ok(finished.stdout)
    }

    // -----------------------------------------------------------------------
    // Download
    // -----------------------------------------------------------------------

    /// Runs one media download into a fresh stage. The caller owns the
    /// stage afterwards (verify + publish, or remove).
    pub async fn run_download(
        &self,
        job: MediaJob,
        progress: Arc<MediaProgress>,
        phase: Arc<PhaseFn>,
        token: Arc<CancelToken>,
    ) -> Result<MediaOutput, MediaError> {
        if !formats::is_safe_format_id(&job.format_id) {
            return Err(MediaError::FormatUnavailable);
        }
        let save_dir = job.save_dir.clone();
        let id = job.id.clone();
        let stage_dir = async_runtime::spawn_blocking(move || stage::create_stage(&save_dir, &id))
            .await
            .map_err(|_| MediaError::DiskError)?
            .map_err(|_| MediaError::DiskError)?;
        match job.engine {
            Engine::YtDlp => self.download_ytdlp(job, stage_dir, false, progress, phase, token).await,
            Engine::HlsDash => {
                let kind = match router::manifest_kind(&job.url) {
                    Some(kind) => kind,
                    None => match token.run(self.sniff(&job.url)).await {
                        None => return Err(MediaError::Cancelled),
                        Some(result) => result?.0,
                    },
                };
                match kind {
                    StreamKind::Dash => {
                        self.download_ytdlp(job, stage_dir, true, progress, phase, token).await
                    }
                    _ => self.download_hls(job, stage_dir, progress, phase, token).await,
                }
            }
            Engine::Multipart => Err(MediaError::FormatUnavailable),
        }
    }

    async fn download_hls(
        &self,
        job: MediaJob,
        stage_dir: PathBuf,
        progress: Arc<MediaProgress>,
        phase: Arc<PhaseFn>,
        token: Arc<CancelToken>,
    ) -> Result<MediaOutput, MediaError> {
        let body = self.fetch_cancellable(&job.url, &token).await?;
        let playlist = hls::parse(&body, &job.url)?;
        let plan = hls::plan(&playlist, &job.url, &job.format_id)?;
        // Re-check DRM/live and get the duration from the selected playlists.
        let duration = match &playlist {
            Playlist::Media { duration_sec } => Some(*duration_sec),
            Playlist::Master { .. } => {
                let media = hls::parse(&self.fetch_cancellable(&plan.primary, &token).await?, &plan.primary)?;
                if let Some(audio) = &plan.audio {
                    hls::parse(&self.fetch_cancellable(audio, &token).await?, audio)?;
                }
                match media {
                    Playlist::Media { duration_sec } => Some(duration_sec),
                    Playlist::Master { .. } => return Err(MediaError::InvalidManifest),
                }
            }
        };
        let service = self.clone();
        async_runtime::spawn_blocking(move || {
            service.run_hls_blocking(&job, &stage_dir, &plan, duration, &progress, &*phase, &token)
        })
        .await
        .map_err(|_| MediaError::ToolFailed)?
    }

    #[allow(clippy::too_many_arguments)]
    fn run_hls_blocking(
        &self,
        job: &MediaJob,
        stage_dir: &Path,
        plan: &hls::HlsPlan,
        duration: Option<f64>,
        progress: &MediaProgress,
        phase: &PhaseFn,
        token: &CancelToken,
    ) -> Result<MediaOutput, MediaError> {
        let ffmpeg = self.resolve(Tool::Ffmpeg)?;
        let work = stage::create_work_dir(&self.run_root(), &job.id).map_err(|_| MediaError::DiskError)?;
        let result = (|| {
            let intermediate = stage_dir.join("download.ts");
            let started = Instant::now();
            let mut state = ffmpeg::Progress::default();
            let download = Invocation {
                program: ffmpeg.path.clone(),
                args: ffmpeg::hls_download_args(plan, &intermediate),
                work_dir: work.clone(),
            };
            let limits = Limits {
                timeout: self.inner.config.tool_timeout,
                max_capture: MAX_LOG,
            };
            let finished = process::run(&download, limits, &|| token.is_cancelled(), &mut |stream, line| {
                if stream != Stream::Stdout {
                    return;
                }
                state.apply(line);
                if let Some(bytes) = state.total_size {
                    progress.set_downloaded(bytes);
                }
                if let (Some(out_us), Some(total)) = (state.out_time_us, duration.filter(|d| *d > 0.0)) {
                    let fraction = ((out_us as f64 / 1_000_000.0) / total).clamp(0.0, 1.0);
                    if fraction > 0.01 {
                        let elapsed = started.elapsed().as_secs_f64();
                        progress.set_eta(Some(elapsed * (1.0 - fraction) / fraction));
                    }
                }
            })
            .map_err(run_error)?;
            if !finished.success {
                return Err(classify_ffmpeg_failure(&finished.stderr));
            }
            let size = fs::metadata(&intermediate).map(|m| m.len()).unwrap_or(0);
            if size == 0 {
                return Err(MediaError::OutputInvalid);
            }
            progress.set_downloaded(size);
            progress.set_eta(None);

            phase(MediaPhase::Merging);
            let ext = formats::output_ext(&job.format_id);
            let output = stage_dir.join(format!("{}.{ext}", ytdlp::OUTPUT_STEM));
            let finalize = Invocation {
                program: ffmpeg.path.clone(),
                args: ffmpeg::finalize_args(&intermediate, &output, plan.audio_only),
                work_dir: work.clone(),
            };
            let finished = process::run(&finalize, limits, &|| token.is_cancelled(), &mut |_, _| {})
                .map_err(run_error)?;
            if !finished.success {
                return Err(classify_ffmpeg_failure(&finished.stderr));
            }
            let _ = fs::remove_file(&intermediate);
            Ok(MediaOutput {
                path: output,
                expects_video: plan.expects_video,
                expects_audio: plan.expects_audio || plan.audio_only,
                audio_only: plan.audio_only,
            })
        })();
        stage::remove_work_dir(&work);
        drop(ffmpeg);
        result
    }

    async fn download_ytdlp(
        &self,
        job: MediaJob,
        stage_dir: PathBuf,
        generic: bool,
        progress: Arc<MediaProgress>,
        phase: Arc<PhaseFn>,
        token: Arc<CancelToken>,
    ) -> Result<MediaOutput, MediaError> {
        let guard = self.ytdlp_guard()?;
        let service = self.clone();
        let result = async_runtime::spawn_blocking(move || {
            service.run_ytdlp_blocking(&job, &stage_dir, generic, &progress, &*phase, &token)
        })
        .await
        .map_err(|_| MediaError::ToolFailed)?;
        drop(guard);
        result
    }

    fn run_ytdlp_blocking(
        &self,
        job: &MediaJob,
        stage_dir: &Path,
        generic: bool,
        progress: &MediaProgress,
        phase: &PhaseFn,
        token: &CancelToken,
    ) -> Result<MediaOutput, MediaError> {
        let ytdlp = self.resolve(Tool::YtDlp)?;
        let ffmpeg = self.resolve(Tool::Ffmpeg)?;
        let cache = self.cache_dir();
        fs::create_dir_all(&cache).map_err(|_| MediaError::DiskError)?;
        let work = stage::create_work_dir(&self.run_root(), &job.id).map_err(|_| MediaError::DiskError)?;
        let invocation = Invocation {
            program: ytdlp.path.clone(),
            args: ytdlp::download_args(&job.url, &job.format_id, stage_dir, &ffmpeg.path, &cache, generic),
            work_dir: work.clone(),
        };
        let limits = Limits {
            timeout: self.inner.config.tool_timeout,
            max_capture: MAX_LOG,
        };
        let mut tracker = ytdlp::ProgressTracker::default();
        let mut merging = false;
        let result = process::run(&invocation, limits, &|| token.is_cancelled(), &mut |stream, line| {
            if stream != Stream::Stdout {
                return;
            }
            if let Some(parsed) = ytdlp::parse_progress(line) {
                let (downloaded, total) = tracker.apply(parsed);
                progress.set_downloaded(downloaded);
                progress.set_total(total);
                progress.set_eta(parsed.eta_sec);
            } else if !merging && ytdlp::is_postprocess_line(line) {
                merging = true;
                progress.set_eta(None);
                phase(MediaPhase::Merging);
            }
        });
        stage::remove_work_dir(&work);
        drop((ytdlp, ffmpeg));
        let finished = result.map_err(run_error)?;
        if !finished.success {
            return Err(classify_ytdlp_failure(&finished.stderr));
        }
        let ext = formats::output_ext(&job.format_id);
        let output = stage_dir.join(format!("{}.{ext}", ytdlp::OUTPUT_STEM));
        match fs::symlink_metadata(&output) {
            Ok(meta) if meta.is_file() && meta.len() > 0 => {}
            _ => return Err(MediaError::OutputInvalid),
        }
        if !merging {
            phase(MediaPhase::Merging);
        }
        let audio_only = job.format_id == AUDIO_MP3_ID;
        Ok(MediaOutput {
            path: output,
            expects_video: !audio_only,
            // A `video+audio` pair must contain both.
            expects_audio: audio_only || job.format_id.contains('+'),
            audio_only,
        })
    }

    /// FFmpeg demuxes every packet; the expected streams must be present
    /// (MP3 for audio-only).
    pub async fn verify_output(
        &self,
        id: &str,
        output: &MediaOutput,
        token: Arc<CancelToken>,
    ) -> Result<StreamSummary, MediaError> {
        let service = self.clone();
        let output = output.clone();
        let work_id = format!("{id}-verify");
        async_runtime::spawn_blocking(move || {
            let ffmpeg = service.resolve(Tool::Ffmpeg)?;
            let work = stage::create_work_dir(&service.run_root(), &work_id).map_err(|_| MediaError::DiskError)?;
            let invocation = Invocation {
                program: ffmpeg.path.clone(),
                args: ffmpeg::verify_args(&output.path),
                work_dir: work.clone(),
            };
            let limits = Limits {
                timeout: service.inner.config.tool_timeout,
                max_capture: MAX_LOG,
            };
            let result = process::run(&invocation, limits, &|| token.is_cancelled(), &mut |_, _| {});
            stage::remove_work_dir(&work);
            drop(ffmpeg);
            let finished = result.map_err(run_error)?;
            let summary = ffmpeg::parse_streams(&String::from_utf8_lossy(&finished.stderr));
            if !finished.success {
                return Err(MediaError::OutputInvalid);
            }
            check_streams(&summary, &output)?;
            Ok(summary)
        })
        .await
        .map_err(|_| MediaError::ToolFailed)?
    }

    // -----------------------------------------------------------------------
    // Tools status and update
    // -----------------------------------------------------------------------

    fn version_of(&self, tool: Tool, program: &Path) -> Option<String> {
        let work = stage::create_work_dir(&self.run_root(), &unique_id("version")).ok()?;
        let invocation = Invocation {
            program: program.to_path_buf(),
            args: match tool {
                Tool::YtDlp => ytdlp::version_args(),
                Tool::Ffmpeg => ffmpeg::version_args(),
            },
            work_dir: work.clone(),
        };
        let limits = Limits {
            timeout: Duration::from_secs(60),
            max_capture: 64 * 1024,
        };
        let result = process::run(&invocation, limits, &|| false, &mut |_, _| {});
        stage::remove_work_dir(&work);
        let finished = result.ok().filter(|f| f.success)?;
        let text = String::from_utf8_lossy(&finished.stdout);
        match tool {
            Tool::YtDlp => ytdlp::parse_version(&text),
            Tool::Ffmpeg => ffmpeg::parse_version(&text),
        }
    }

    fn current_version(&self, tool: Tool) -> Option<String> {
        let _guard = if tool == Tool::YtDlp {
            Some(self.ytdlp_guard().ok()?)
        } else {
            None
        };
        let verified = self.resolve(tool).ok()?;
        self.version_of(tool, &verified.path)
    }

    /// `(ytdlpVersion, ffmpegVersion)`; an empty string means the tool is
    /// missing or failed verification.
    pub async fn tools_status(&self) -> (String, String) {
        let service = self.clone();
        async_runtime::spawn_blocking(move || {
            (
                service.current_version(Tool::YtDlp).unwrap_or_default(),
                service.current_version(Tool::Ffmpeg).unwrap_or_default(),
            )
        })
        .await
        .unwrap_or_default()
    }

    /// Explicit user-triggered update (see `updater`). Returns
    /// `(oldVersion, newVersion)`; equal when already current.
    pub async fn update_ytdlp(
        &self,
        fetcher: &dyn Fetcher,
        progress: Arc<ProgressFn>,
    ) -> Result<(String, String), UpdateError> {
        let inner = &self.inner;
        if inner.updating.swap(true, Ordering::SeqCst) {
            return Err(UpdateError::InProgress);
        }
        let _single = FlagGuard(Arc::clone(inner), Flag::Updating);

        let service = self.clone();
        let old = async_runtime::spawn_blocking(move || service.current_version(Tool::YtDlp))
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
        let release = updater::fetch_release(fetcher, &*progress).await?;
        if release.tag == old {
            (*progress)(Stage::Completed, 100, "up_to_date");
            return Ok((old.clone(), old));
        }
        let verified = updater::download_verified(fetcher, &release, &*progress).await?;
        let service = self.clone();
        let managed = self.managed_dir();
        let tag = verified.tag.clone();
        async_runtime::spawn_blocking(move || updater::install(&managed, &verified, &Hooks(service)))
            .await
            .map_err(|_| UpdateError::Disk)??;
        (*progress)(Stage::Completed, 100, "completed");
        Ok((old, tag))
    }
}

/// Installer hooks backed by the service.
struct Hooks(MediaService);

impl InstallHooks for Hooks {
    fn version_of(&self, path: &Path) -> Option<String> {
        self.0.version_of(Tool::YtDlp, path)
    }

    fn exclusive(&self) -> Result<Box<dyn Send>, UpdateError> {
        let inner = &self.0.inner;
        inner.swapping.store(true, Ordering::SeqCst);
        let guard = FlagGuard(Arc::clone(inner), Flag::Swapping);
        if inner.ytdlp_runs.load(Ordering::SeqCst) > 0 {
            return Err(UpdateError::Busy);
        }
        Ok(Box::new(guard))
    }
}

fn check_streams(summary: &StreamSummary, output: &MediaOutput) -> Result<(), MediaError> {
    if output.expects_video && summary.video_codec.is_none() {
        return Err(MediaError::NoVideoStream);
    }
    if output.expects_audio && summary.audio_codec.is_none() {
        return Err(MediaError::NoAudioStream);
    }
    if output.audio_only && summary.audio_codec.as_deref() != Some("mp3") {
        return Err(MediaError::OutputInvalid);
    }
    if summary.video_codec.is_none() && summary.audio_codec.is_none() {
        return Err(MediaError::OutputInvalid);
    }
    Ok(())
}

fn classify_ytdlp_failure(stderr: &[u8]) -> MediaError {
    let text = String::from_utf8_lossy(stderr);
    if text.contains("DRM") {
        MediaError::DrmNotSupported
    } else if text.contains("Requested format is not available") {
        MediaError::FormatUnavailable
    } else if text.contains("Unsupported URL") {
        MediaError::ProbeRejected
    } else {
        MediaError::ToolFailed
    }
}

fn classify_ffmpeg_failure(stderr: &[u8]) -> MediaError {
    let text = String::from_utf8_lossy(stderr);
    if text.contains("matches no streams") || text.contains("Stream map") {
        MediaError::NoAudioStream
    } else {
        MediaError::ToolFailed
    }
}
