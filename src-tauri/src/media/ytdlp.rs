//! Fixed `yt-dlp` argument builders and output parsers (`YtDlpController`).
//!
//! The only variable inputs are: the validated HTTP(S) URL (always after
//! `--`, so it can never be read as an option), a safe format id offered by
//! the app's own probe (one argv element after `-f`), and app-owned absolute
//! paths. Configuration files are ignored (`--ignore-config`), playlists are
//! not expanded, nothing is written outside the stage (`-o <stage>\media.*`,
//! `--cache-dir <app cache>`), FFmpeg is the verified sidecar
//! (`--ffmpeg-location`). No cookies, headers or extension-supplied options
//! are ever added.

use std::ffi::OsString;
use std::path::Path;

use reqwest::Url;

use super::formats::AUDIO_MP3_ID;

/// Prefix of the machine-readable progress line.
pub const PROGRESS_PREFIX: &str = "vdm-progress ";
const PROGRESS_TEMPLATE: &str = "download:vdm-progress %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.eta)s";
/// Output template stem inside the stage.
pub const OUTPUT_STEM: &str = "media";

fn os(values: &[&str]) -> Vec<OsString> {
    values.iter().map(OsString::from).collect()
}

fn common(ffmpeg: &Path, cache_dir: &Path, generic: bool) -> Vec<OsString> {
    let mut args = os(&[
        "--ignore-config",
        "--no-warnings",
        "--no-color",
        "--encoding",
        "utf-8",
        "--no-playlist",
        "--no-mtime",
        "--cache-dir",
    ]);
    args.push(cache_dir.as_os_str().to_owned());
    args.push(OsString::from("--ffmpeg-location"));
    args.push(ffmpeg.as_os_str().to_owned());
    if generic {
        // Direct DASH manifests: no site extractor, only the generic one.
        args.push(OsString::from("--force-generic-extractor"));
    }
    args
}

pub fn version_args() -> Vec<OsString> {
    os(&["--ignore-config", "--version"])
}

/// First line, digits and dots only (e.g. `2025.10.22`).
pub fn parse_version(stdout: &str) -> Option<String> {
    let line = stdout.lines().next()?.trim();
    let ok = !line.is_empty()
        && line.len() <= 32
        && line.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    ok.then(|| line.to_owned())
}

/// `-J`: metadata only, no download.
pub fn probe_args(url: &Url, ffmpeg: &Path, cache_dir: &Path, generic: bool) -> Vec<OsString> {
    let mut args = common(ffmpeg, cache_dir, generic);
    args.extend(os(&["--dump-single-json", "--skip-download", "--"]));
    args.push(OsString::from(url.as_str()));
    args
}

/// Download one selection into `stage_dir` as `media.mp4` / `media.mp3`.
pub fn download_args(
    url: &Url,
    format_id: &str,
    stage_dir: &Path,
    ffmpeg: &Path,
    cache_dir: &Path,
    generic: bool,
) -> Vec<OsString> {
    let mut args = common(ffmpeg, cache_dir, generic);
    args.extend(os(&["--newline", "--progress-template", PROGRESS_TEMPLATE, "-o"]));
    args.push(stage_dir.join(format!("{OUTPUT_STEM}.%(ext)s")).into_os_string());
    if format_id == AUDIO_MP3_ID {
        args.extend(os(&[
            "-f",
            "bestaudio/best",
            "-x",
            "--audio-format",
            "mp3",
            "--audio-quality",
            "0",
        ]));
    } else {
        args.push(OsString::from("-f"));
        args.push(OsString::from(format_id));
        args.extend(os(&["--merge-output-format", "mp4", "--remux-video", "mp4"]));
    }
    args.push(OsString::from("--"));
    args.push(OsString::from(url.as_str()));
    args
}

/// One parsed progress line.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ProgressLine {
    pub downloaded: Option<u64>,
    pub total: Option<u64>,
    pub eta_sec: Option<f64>,
}

fn number(token: Option<&str>) -> Option<f64> {
    let value: f64 = token?.parse().ok()?;
    (value.is_finite() && value >= 0.0).then_some(value)
}

pub fn parse_progress(line: &str) -> Option<ProgressLine> {
    let rest = line.trim().strip_prefix(PROGRESS_PREFIX)?;
    let mut tokens = rest.split_whitespace();
    let downloaded = number(tokens.next()).map(|v| v as u64);
    let total = number(tokens.next()).map(|v| v as u64);
    let estimate = number(tokens.next()).map(|v| v as u64);
    let eta_sec = number(tokens.next());
    Some(ProgressLine {
        downloaded,
        total: total.or(estimate),
        eta_sec,
    })
}

/// Post-processing lines that mean the download phase is over.
pub fn is_postprocess_line(line: &str) -> bool {
    let line = line.trim_start();
    ["[Merger]", "[ExtractAudio]", "[VideoRemuxer]", "[FixupM3u8]", "[FixupM4a]", "[FixupStretched]"]
        .iter()
        .any(|tag| line.starts_with(tag))
}

/// Aggregates per-file progress (video then audio) into one byte count.
#[derive(Debug, Default, Clone)]
pub struct ProgressTracker {
    base: u64,
    current: u64,
    current_total: Option<u64>,
}

impl ProgressTracker {
    /// Returns (downloaded so far, total of the current file if known, eta).
    pub fn apply(&mut self, line: ProgressLine) -> (u64, Option<u64>) {
        if let Some(downloaded) = line.downloaded {
            if downloaded < self.current {
                // A new file started.
                let finished = self.current_total.unwrap_or(self.current).max(self.current);
                self.base = self.base.saturating_add(finished);
                self.current_total = None;
            }
            self.current = downloaded;
        }
        if line.total.is_some() {
            self.current_total = line.total;
        }
        (
            self.base.saturating_add(self.current),
            self.current_total.map(|t| self.base.saturating_add(t)),
        )
    }
}
