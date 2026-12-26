//! Media engine regression tests against the real [`MediaService`] HLS
//! handler, fed from a loopback HTTP server (`127.0.0.1:0`, std only).
//!
//! Part 1 (always runs, offline, no sidecar): the handler fetches exactly the
//! original localhost URL, refuses DRM / live / unoffered formats before any
//! tool runs, honours a pre-cancelled token without touching the network and
//! fails closed (`FfmpegUnavailable`) when no verified FFmpeg exists.
//!
//! Part 2 (controlled real sidecars): when the test runner supplies
//! - `VELOCITYDM_QA_MEDIA_TOOLS_DIR`: absolute directory holding the verified
//!   `ffmpeg.exe` (and optionally `yt-dlp.exe`), outside every temp root, and
//! - `VELOCITYDM_QA_HLS_DIR`: absolute directory holding the generated
//!   six-second flash + test-tone HLS rendition (`master.m3u8`,
//!   `index.m3u8`, or exactly one top-level `*.m3u8`, plus its segments),
//!
//! the fixture is served from loopback and run end to end through
//! `probe` -> `check_offered` -> `run_download` -> `verify_output` for an MP4
//! selection and the MP3 preset.
//!
//! Absent fixture vs PASS: when neither variable is set the fixture test
//! prints `VELOCITYDM-QA-FIXTURE-ABSENT` and returns without asserting
//! anything; set `VELOCITYDM_QA_REQUIRE_MEDIA_FIXTURES=1` to turn absence into
//! a failure. Setting only one variable, or a relative / missing path, is a
//! configuration error and always fails.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use reqwest::Url;

use super::formats::{is_safe_format_id, AUDIO_MP3_ID};
use super::hls::SOURCE_ID;
use super::router::{self, Engine, Route, StreamKind};
use super::service::{MediaConfig, MediaJob, MediaPhase, MediaProgress, MediaService, PhaseFn};
use super::sidecar::{self, Tool, ToolDirs, VerifyCache};
use super::stage;
use super::tests::TempDir;
use super::MediaError;
use crate::engine::cancel::{CancelReason, CancelToken};

pub(super) const TOOLS_ENV: &str = "VELOCITYDM_QA_MEDIA_TOOLS_DIR";
pub(super) const HLS_ENV: &str = "VELOCITYDM_QA_HLS_DIR";
pub(super) const REQUIRE_ENV: &str = "VELOCITYDM_QA_REQUIRE_MEDIA_FIXTURES";

// ---------------------------------------------------------------------------
// Loopback HTTP server
// ---------------------------------------------------------------------------

type Body = (&'static str, Vec<u8>);
type Routes = Arc<dyn Fn(&str) -> Option<Body> + Send + Sync>;

/// Minimal HTTP/1.1 server: `GET` / `HEAD`, one request per connection
/// (`Connection: close`), records every request target.
struct LoopbackServer {
    base: Url,
    stop: Arc<AtomicBool>,
    log: Arc<Mutex<Vec<String>>>,
    handle: Option<JoinHandle<()>>,
}

impl LoopbackServer {
    fn start(routes: Routes) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
        listener.set_nonblocking(true).expect("non-blocking listener");
        let port = listener.local_addr().expect("local addr").port();
        let stop = Arc::new(AtomicBool::new(false));
        let log = Arc::new(Mutex::new(Vec::new()));
        let (stop_flag, log_sink) = (Arc::clone(&stop), Arc::clone(&log));
        let handle = thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let routes = Arc::clone(&routes);
                        let log = Arc::clone(&log_sink);
                        thread::spawn(move || serve_one(stream, &routes, &log));
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            base: Url::parse(&format!("http://127.0.0.1:{port}/")).unwrap(),
            stop,
            log,
            handle: Some(handle),
        }
    }

    fn url(&self, target: &str) -> Url {
        self.base.join(target).expect("loopback URL")
    }

    fn requests(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }
}

impl Drop for LoopbackServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn serve_one(mut stream: TcpStream, routes: &Routes, log: &Mutex<Vec<String>>) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let mut head = Vec::new();
    let mut buf = [0u8; 2048];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => head.extend_from_slice(&buf[..n]),
        }
        if head.len() > 32 * 1024 {
            return;
        }
    }
    let text = String::from_utf8_lossy(&head).into_owned();
    let mut parts = text.lines().next().unwrap_or("").split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let target = parts.next().unwrap_or("").to_owned();
    log.lock().unwrap().push(target.clone());

    let found = if method == "GET" || method == "HEAD" {
        (**routes)(&target)
    } else {
        None
    };
    let (status, content_type, body) = match found {
        Some((content_type, body)) => ("200 OK", content_type, body),
        None => ("404 Not Found", "text/plain", b"not found".to_vec()),
    };
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    if method != "HEAD" {
        let _ = stream.write_all(&body);
    }
    let _ = stream.flush();
}

fn static_routes(map: Vec<(&'static str, &'static str)>) -> Routes {
    let map: HashMap<String, Vec<u8>> = map
        .into_iter()
        .map(|(path, body)| (path.to_owned(), body.as_bytes().to_vec()))
        .collect();
    Arc::new(move |target: &str| {
        map.get(target)
            .map(|body| ("application/vnd.apple.mpegurl", body.clone()))
    })
}

fn content_type_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("m3u8") => "application/vnd.apple.mpegurl",
        Some("ts") => "video/mp2t",
        Some("aac") => "audio/aac",
        Some("m4s" | "mp4") => "video/mp4",
        _ => "application/octet-stream",
    }
}

/// Serves files below `root` only: every path segment must be a plain name
/// (no `..`, no drive, no separators); the query is ignored.
fn directory_routes(root: PathBuf) -> Routes {
    let canonical_root = fs::canonicalize(&root).expect("canonical fixture dir");
    Arc::new(move |target: &str| {
        let path = target.split(['?', '#']).next()?.strip_prefix('/')?;
        let mut file = canonical_root.clone();
        for segment in path.split('/') {
            let ok = !segment.is_empty()
                && !segment.starts_with('.')
                && segment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
            if !ok {
                return None;
            }
            file.push(segment);
        }
        let resolved = fs::canonicalize(&file).ok()?;
        if !resolved.starts_with(&canonical_root) || !resolved.is_file() {
            return None;
        }
        Some((content_type_for(&resolved), fs::read(resolved).ok()?))
    })
}

// ---------------------------------------------------------------------------
// Service helpers
// ---------------------------------------------------------------------------

fn config(temp: &TempDir, tools: Option<&Path>) -> MediaConfig {
    let data = temp.sub("data");
    MediaConfig {
        dirs: ToolDirs {
            ytdlp_bundled: tools.map(Path::to_path_buf),
            ffmpeg_bundled: tools.map(Path::to_path_buf),
            managed: data.join("bin"),
        },
        data_dir: data,
        connect_timeout: Duration::from_secs(5),
        read_timeout: Duration::from_secs(10),
        manifest_timeout: Duration::from_secs(15),
        probe_timeout: Duration::from_secs(60),
        tool_timeout: Duration::from_secs(180),
    }
}

struct Run {
    progress: Arc<MediaProgress>,
    merging: Arc<AtomicBool>,
    phase: Arc<PhaseFn>,
    token: Arc<CancelToken>,
}

fn run_handles() -> Run {
    let merging = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&merging);
    let phase: Arc<PhaseFn> = Arc::new(move |phase: MediaPhase| {
        if phase == MediaPhase::Merging {
            flag.store(true, Ordering::SeqCst);
        }
    });
    Run {
        progress: Arc::new(MediaProgress::default()),
        merging,
        phase,
        token: Arc::new(CancelToken::new()),
    }
}

fn hls_job(id: &str, url: Url, format_id: &str, save_dir: &Path) -> MediaJob {
    MediaJob {
        id: id.to_owned(),
        url,
        engine: Engine::HlsDash,
        format_id: format_id.to_owned(),
        save_dir: save_dir.to_path_buf(),
    }
}

fn block_on<F: std::future::Future>(fut: F) -> F::Output {
    tauri::async_runtime::block_on(fut)
}

const VOD: &str = "#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:2.0,
seg0.ts
#EXTINF:2.0,
seg1.ts
#EXTINF:2.0,
seg2.ts
#EXT-X-ENDLIST
";

const DRM_VOD: &str = "#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://key\",KEYFORMAT=\"com.apple.streamingkeydelivery\"
#EXTINF:2.0,
seg0.ts
#EXT-X-ENDLIST
";

const MASTER_LIVE_VARIANT: &str = "#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS=\"avc1.4d401e,mp4a.40.2\"
v360/live.m3u8
";

const LIVE: &str = "#EXTM3U
#EXT-X-TARGETDURATION:2
#EXTINF:2.0,
seg9.ts
";

// ---------------------------------------------------------------------------
// Part 1: real handler, loopback input, no sidecar
// ---------------------------------------------------------------------------

#[test]
fn hls_handler_fetches_original_localhost_url_then_requires_verified_ffmpeg() {
    let server = LoopbackServer::start(static_routes(vec![("/vod/clip.m3u8?token=abc", VOD)]));
    let temp = TempDir::new("reg-original");
    let downloads = temp.sub("downloads");
    let service = MediaService::new(config(&temp, None));
    let source = server.url("vod/clip.m3u8?token=abc");
    assert_eq!(router::route(&source, None), Route::Stream(StreamKind::Hls));

    let run = run_handles();
    let result = block_on(service.run_download(
        hls_job("reg-original", source.clone(), SOURCE_ID, &downloads),
        Arc::clone(&run.progress),
        Arc::clone(&run.phase),
        Arc::clone(&run.token),
    ));
    assert_eq!(result.err(), Some(MediaError::FfmpegUnavailable));
    // Exactly the original target (path + query), once; no segment was
    // fetched by the app itself and nothing ran.
    assert_eq!(server.requests(), vec!["/vod/clip.m3u8?token=abc".to_owned()]);
    assert!(!run.merging.load(Ordering::SeqCst));
    stage::remove_stage(&downloads, "reg-original").unwrap();
}

#[test]
fn hls_probe_without_verified_ffmpeg_fails_before_any_request() {
    let server = LoopbackServer::start(static_routes(vec![("/vod/clip.m3u8", VOD)]));
    let temp = TempDir::new("reg-probe");
    let service = MediaService::new(config(&temp, None));
    let source = server.url("vod/clip.m3u8");
    let result = block_on(service.probe(&source, Route::Stream(StreamKind::Hls)));
    assert_eq!(result.err().map(MediaError::code), Some("FfmpegUnavailable"));
    assert!(server.requests().is_empty());
    // Nothing was offered, so nothing can be created.
    assert_eq!(
        service.check_offered(source.as_str(), Engine::HlsDash, SOURCE_ID),
        Err(MediaError::FormatNotOffered)
    );
    // The multipart route never reaches the media service.
    assert_eq!(
        block_on(service.probe(&source, Route::Multipart)).err().map(MediaError::code),
        Some("ProbeRejected")
    );
}

#[test]
fn hls_handler_refuses_drm_before_any_tool() {
    let server = LoopbackServer::start(static_routes(vec![("/drm/index.m3u8", DRM_VOD)]));
    let temp = TempDir::new("reg-drm");
    let downloads = temp.sub("downloads");
    let service = MediaService::new(config(&temp, None));
    let run = run_handles();
    let result = block_on(service.run_download(
        hls_job("reg-drm", server.url("drm/index.m3u8"), SOURCE_ID, &downloads),
        run.progress,
        run.phase,
        run.token,
    ));
    assert_eq!(result.err(), Some(MediaError::DrmNotSupported));
    assert_eq!(server.requests(), vec!["/drm/index.m3u8".to_owned()]);
    stage::remove_stage(&downloads, "reg-drm").unwrap();
}

#[test]
fn hls_handler_follows_selected_variant_and_refuses_live() {
    let server = LoopbackServer::start(static_routes(vec![
        ("/show/master.m3u8", MASTER_LIVE_VARIANT),
        ("/show/v360/live.m3u8", LIVE),
    ]));
    let temp = TempDir::new("reg-live");
    let downloads = temp.sub("downloads");
    let service = MediaService::new(config(&temp, None));
    let run = run_handles();
    let result = block_on(service.run_download(
        hls_job("reg-live", server.url("show/master.m3u8"), "hls-360p", &downloads),
        run.progress,
        run.phase,
        run.token,
    ));
    assert_eq!(result.err(), Some(MediaError::LiveNotSupported));
    assert_eq!(
        server.requests(),
        vec!["/show/master.m3u8".to_owned(), "/show/v360/live.m3u8".to_owned()]
    );
    stage::remove_stage(&downloads, "reg-live").unwrap();
}

#[test]
fn hls_handler_refuses_format_not_in_fresh_manifest() {
    let server = LoopbackServer::start(static_routes(vec![("/show/master.m3u8", MASTER_LIVE_VARIANT)]));
    let temp = TempDir::new("reg-format");
    let downloads = temp.sub("downloads");
    let service = MediaService::new(config(&temp, None));
    let run = run_handles();
    let result = block_on(service.run_download(
        hls_job("reg-format", server.url("show/master.m3u8"), "hls-1080p", &downloads),
        run.progress,
        run.phase,
        run.token,
    ));
    assert_eq!(result.err(), Some(MediaError::FormatUnavailable));
    assert_eq!(server.requests(), vec!["/show/master.m3u8".to_owned()]);
    stage::remove_stage(&downloads, "reg-format").unwrap();
}

#[test]
fn unsafe_format_id_is_refused_before_staging_or_network() {
    let server = LoopbackServer::start(static_routes(vec![("/vod/clip.m3u8", VOD)]));
    let temp = TempDir::new("reg-unsafe");
    let downloads = temp.sub("downloads");
    let service = MediaService::new(config(&temp, None));
    for bad in ["bv*+ba/b", "--exec", "1+2+3", ""] {
        let run = run_handles();
        let result = block_on(service.run_download(
            hls_job("reg-unsafe", server.url("vod/clip.m3u8"), bad, &downloads),
            run.progress,
            run.phase,
            run.token,
        ));
        assert_eq!(result.err(), Some(MediaError::FormatUnavailable), "{bad:?}");
        assert!(service.check_offered(server.url("vod/clip.m3u8").as_str(), Engine::HlsDash, bad).is_err());
    }
    assert!(server.requests().is_empty());
    assert_eq!(fs::read_dir(&downloads).unwrap().count(), 0, "no stage created");
}

#[test]
fn pre_cancelled_hls_run_never_touches_the_network() {
    let server = LoopbackServer::start(static_routes(vec![("/vod/clip.m3u8", VOD)]));
    let temp = TempDir::new("reg-cancel");
    let downloads = temp.sub("downloads");
    let service = MediaService::new(config(&temp, None));
    let run = run_handles();
    run.token.cancel(CancelReason::Pause);
    let result = block_on(service.run_download(
        hls_job("reg-cancel", server.url("vod/clip.m3u8"), SOURCE_ID, &downloads),
        run.progress,
        run.phase,
        run.token,
    ));
    assert_eq!(result.err(), Some(MediaError::Cancelled));
    assert!(server.requests().is_empty());
    stage::remove_stage(&downloads, "reg-cancel").unwrap();
}

#[test]
fn ytdlp_routes_fail_closed_without_verified_tools() {
    let temp = TempDir::new("reg-ytdlp");
    let service = MediaService::new(config(&temp, None));
    let social = Url::parse("https://www.youtube.com/watch?v=abc").unwrap();
    assert_eq!(
        block_on(service.probe(&social, router::route(&social, None))).err(),
        Some(MediaError::YtDlpUnavailable)
    );
    let (ytdlp, ffmpeg) = block_on(service.tools_status());
    assert_eq!((ytdlp.as_str(), ffmpeg.as_str()), ("", ""), "missing tools report empty versions");
}

// ---------------------------------------------------------------------------
// Part 2: controlled real sidecars (optional runtime fixture)
// ---------------------------------------------------------------------------

#[derive(Debug)]
pub(super) enum Fixture {
    Absent,
    Present { tools: PathBuf, hls: PathBuf },
}

fn absolute_dir(name: &str, value: &str) -> PathBuf {
    let path = PathBuf::from(value);
    assert!(
        path.is_absolute() && !path.components().any(|c| matches!(c, Component::ParentDir)),
        "{name} must be an absolute path without `..`"
    );
    assert!(path.is_dir(), "{name} must name an existing directory");
    path
}

/// Reads the runner-supplied fixture locations. Only the "both unset" case
/// is `Absent`; any partial or invalid configuration panics.
pub(super) fn qa_fixture() -> Fixture {
    let tools = std::env::var(TOOLS_ENV).ok().filter(|v| !v.trim().is_empty());
    let hls = std::env::var(HLS_ENV).ok().filter(|v| !v.trim().is_empty());
    match (tools, hls) {
        (None, None) => {
            let required = std::env::var(REQUIRE_ENV).is_ok_and(|v| v.trim() == "1");
            assert!(!required, "{REQUIRE_ENV}=1 but {TOOLS_ENV} / {HLS_ENV} are not set");
            Fixture::Absent
        }
        (Some(tools), Some(hls)) => Fixture::Present {
            tools: absolute_dir(TOOLS_ENV, &tools),
            hls: absolute_dir(HLS_ENV, &hls),
        },
        _ => panic!("{TOOLS_ENV} and {HLS_ENV} must be set together"),
    }
}

/// The playlist to serve: `master.m3u8`, else `index.m3u8`, else the only
/// top-level `*.m3u8`.
fn fixture_playlist(dir: &Path) -> String {
    for name in ["master.m3u8", "index.m3u8"] {
        if dir.join(name).is_file() {
            return name.to_owned();
        }
    }
    let candidates: Vec<String> = fs::read_dir(dir)
        .expect("read HLS fixture dir")
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.to_ascii_lowercase().ends_with(".m3u8"))
        .collect();
    assert_eq!(
        candidates.len(),
        1,
        "{HLS_ENV} must contain master.m3u8, index.m3u8 or exactly one *.m3u8 (found {candidates:?})"
    );
    candidates.into_iter().next().unwrap()
}

#[test]
fn qa_real_sidecars_hls_fixture_end_to_end() {
    let (tools, hls_dir) = match qa_fixture() {
        Fixture::Absent => {
            eprintln!(
                "VELOCITYDM-QA-FIXTURE-ABSENT: {TOOLS_ENV} / {HLS_ENV} not set; real-sidecar HLS \
                 check NOT executed (this is not a pass; set {REQUIRE_ENV}=1 to require it)"
            );
            return;
        }
        Fixture::Present { tools, hls } => (tools, hls),
    };

    // 1. The supplied FFmpeg passes the production sidecar policy.
    let ffmpeg_path = tools.join(Tool::Ffmpeg.file_name());
    let verified = sidecar::verify(&ffmpeg_path, None, &VerifyCache::default());
    assert!(
        verified.is_ok(),
        "{TOOLS_ENV}\\ffmpeg.exe failed sidecar verification: {:?} (must be a real PE outside temp roots)",
        verified.as_ref().err()
    );
    drop(verified);

    let temp = TempDir::new("qa-hls");
    let downloads = temp.sub("downloads");
    let service = MediaService::new(config(&temp, Some(&tools)));
    let (_, ffmpeg_version) = block_on(service.tools_status());
    assert!(!ffmpeg_version.is_empty(), "verified FFmpeg must report a version");

    // 2. Probe the original loopback URL through the production router.
    let playlist = fixture_playlist(&hls_dir);
    let server = LoopbackServer::start(directory_routes(hls_dir.clone()));
    let source = server.url(&playlist);
    let route = router::route(&source, None);
    assert_eq!(route, Route::Stream(StreamKind::Hls));
    let probe = block_on(service.probe(&source, route)).expect("fixture probes");
    assert_eq!(probe.engine, Engine::HlsDash);
    let duration = probe.duration_sec.expect("VOD duration");
    assert!((5.0..=7.5).contains(&duration), "six-second fixture, got {duration}");
    let ids: Vec<&str> = probe.formats.iter().map(|f| f.format_id.as_str()).collect();
    assert!(ids.iter().all(|id| is_safe_format_id(id)), "{ids:?}");
    assert!(ids.contains(&AUDIO_MP3_ID), "audio-only option offered: {ids:?}");
    let video = probe
        .formats
        .iter()
        .find(|f| !f.audio_only)
        .expect("a video option")
        .format_id
        .clone();
    let playlist_path = format!("/{playlist}");
    assert_eq!(
        server.requests().first().map(String::as_str),
        Some(playlist_path.as_str()),
        "the probe's first request is the original playlist"
    );

    // 3. The create gate accepts exactly what was offered for exactly this URL.
    service
        .check_offered(source.as_str(), Engine::HlsDash, &video)
        .expect("offered id accepted");
    service
        .check_offered(source.as_str(), Engine::HlsDash, AUDIO_MP3_ID)
        .expect("mp3 preset accepted");
    let other = server.url(&format!("{playlist}?other=1"));
    assert_eq!(
        service.check_offered(other.as_str(), Engine::HlsDash, &video),
        Err(MediaError::FormatNotOffered)
    );
    assert_eq!(
        service.check_offered(source.as_str(), Engine::YtDlp, &video),
        Err(MediaError::FormatNotOffered)
    );
    assert_eq!(
        service.check_offered(source.as_str(), Engine::HlsDash, "hls-9999p"),
        Err(MediaError::FormatNotOffered)
    );

    // 4. MP4 selection: download, merge, verify streams.
    let run = run_handles();
    let output = block_on(service.run_download(
        hls_job("qa-hls-video", source.clone(), &video, &downloads),
        Arc::clone(&run.progress),
        Arc::clone(&run.phase),
        Arc::clone(&run.token),
    ))
    .expect("MP4 download succeeds");
    let stage_dir = stage::stage_dir(&downloads, "qa-hls-video").unwrap();
    assert_eq!(output.path.parent(), Some(stage_dir.as_path()), "output stays in the stage");
    assert_eq!(output.path.extension().and_then(|e| e.to_str()), Some("mp4"));
    assert!(fs::metadata(&output.path).map(|m| m.len()).unwrap_or(0) > 0);
    assert!(!stage_dir.join("download.ts").exists(), "intermediate removed");
    assert!(run.merging.load(Ordering::SeqCst), "merging phase reported");
    assert!(run.progress.downloaded() > 0, "progress reported");
    let summary = block_on(service.verify_output("qa-hls-video", &output, Arc::new(CancelToken::new())))
        .expect("MP4 verifies");
    assert!(summary.video_codec.is_some(), "flash video stream present");
    assert!(summary.resolution.is_some());
    assert!(summary.audio_codec.is_some(), "test-tone audio stream present");
    let mp4_duration = summary.duration_sec.expect("duration");
    assert!((5.0..=7.5).contains(&mp4_duration), "MP4 duration {mp4_duration}");

    // 5. Audio-only MP3 preset.
    let run = run_handles();
    let audio = block_on(service.run_download(
        hls_job("qa-hls-audio", source.clone(), AUDIO_MP3_ID, &downloads),
        run.progress,
        run.phase,
        run.token,
    ))
    .expect("MP3 download succeeds");
    assert!(audio.audio_only && !audio.expects_video);
    assert_eq!(audio.path.extension().and_then(|e| e.to_str()), Some("mp3"));
    let summary = block_on(service.verify_output("qa-hls-audio", &audio, Arc::new(CancelToken::new())))
        .expect("MP3 verifies");
    assert_eq!(summary.audio_codec.as_deref(), Some("mp3"));
    assert_eq!(summary.video_codec, None, "audio-only output carries no video");

    // 6. FFmpeg only ever read from the served fixture over loopback.
    let requests = server.requests();
    assert!(requests.iter().all(|r| r.starts_with('/') && !r.contains("..")), "{requests:?}");
    assert!(
        requests.iter().filter(|r| r.split('?').next() == Some(playlist_path.as_str())).count() >= 3,
        "original playlist fetched by probe and by each run: {requests:?}"
    );

    stage::remove_stage(&downloads, "qa-hls-video").unwrap();
    stage::remove_stage(&downloads, "qa-hls-audio").unwrap();
}
