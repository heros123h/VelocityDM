//! Fixed FFmpeg argument builders and output parsers.
//!
//! Network inputs are restricted with `-protocol_whitelist
//! http,https,tls,tcp,crypto` (no `file:`, `data:`, `concat:`, `subfile:`
//! ...), so a playlist can never make FFmpeg read local files. Outputs are
//! always absolute paths inside the app's media stage, written without `-y`
//! (an existing file makes FFmpeg fail instead of overwriting it).

use std::ffi::OsString;
use std::path::Path;

use super::hls::HlsPlan;

pub const PROTOCOL_WHITELIST: &str = "http,https,tls,tcp,crypto";
/// Network read/write stall timeout (microseconds).
const RW_TIMEOUT_US: &str = "30000000";

fn os(values: &[&str]) -> Vec<OsString> {
    values.iter().map(OsString::from).collect()
}

fn base_args() -> Vec<OsString> {
    os(&[
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-nostats",
        "-progress",
        "pipe:1",
    ])
}

fn network_input(args: &mut Vec<OsString>, url: &str) {
    args.extend(os(&[
        "-protocol_whitelist",
        PROTOCOL_WHITELIST,
        "-rw_timeout",
        RW_TIMEOUT_US,
        "-i",
    ]));
    args.push(OsString::from(url));
}

/// Stage 1 ("downloading"): copy the selected HLS streams into an MPEG-TS
/// intermediate inside the stage.
pub fn hls_download_args(plan: &HlsPlan, out: &Path) -> Vec<OsString> {
    let mut args = base_args();
    network_input(&mut args, plan.primary.as_str());
    if let Some(audio) = &plan.audio {
        network_input(&mut args, audio.as_str());
    }
    if plan.audio_only {
        args.extend(os(&["-map", "0:a:0"]));
    } else if plan.audio.is_some() {
        args.extend(os(&["-map", "0:v:0", "-map", "1:a:0"]));
    } else if plan.expects_audio {
        args.extend(os(&["-map", "0:v:0", "-map", "0:a:0"]));
    } else {
        args.extend(os(&["-map", "0:v:0", "-map", "0:a:0?"]));
    }
    args.extend(os(&["-c", "copy", "-f", "mpegts"]));
    args.push(out.as_os_str().to_owned());
    args
}

/// Stage 2 ("merging"): remux to MP4 (stream copy, faststart) or encode
/// MP3 (LAME VBR ~190 kbps).
pub fn finalize_args(input: &Path, out: &Path, audio_only: bool) -> Vec<OsString> {
    let mut args = base_args();
    args.push(OsString::from("-i"));
    args.push(input.as_os_str().to_owned());
    if audio_only {
        args.extend(os(&["-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3"]));
    } else {
        args.extend(os(&[
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
        ]));
    }
    args.push(out.as_os_str().to_owned());
    args
}

/// Playability check: demux every packet of every stream (`-xerror` stops on
/// the first error) and print the input's stream list to stderr.
pub fn verify_args(input: &Path) -> Vec<OsString> {
    let mut args = os(&["-hide_banner", "-nostdin", "-nostats", "-xerror", "-i"]);
    args.push(input.as_os_str().to_owned());
    args.extend(os(&["-map", "0", "-c", "copy", "-f", "null", "-"]));
    args
}

pub fn version_args() -> Vec<OsString> {
    os(&["-hide_banner", "-version"])
}

/// `ffmpeg version <token> ...` -> `<token>` (printable ASCII only).
pub fn parse_version(stdout: &str) -> Option<String> {
    let line = stdout.lines().find(|l| l.starts_with("ffmpeg version "))?;
    let token = line["ffmpeg version ".len()..].split_whitespace().next()?;
    let ok = !token.is_empty()
        && token.len() <= 64
        && token.bytes().all(|b| b.is_ascii_graphic());
    ok.then(|| token.to_owned())
}

/// `-progress pipe:1` state.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Progress {
    pub total_size: Option<u64>,
    pub out_time_us: Option<u64>,
    pub ended: bool,
}

impl Progress {
    pub fn apply(&mut self, line: &str) {
        let Some((key, value)) = line.split_once('=') else {
            return;
        };
        let value = value.trim();
        match key.trim() {
            "total_size" => {
                if let Ok(n) = value.parse::<u64>() {
                    self.total_size = Some(n);
                }
            }
            // `out_time_ms` is also microseconds (historical FFmpeg naming).
            "out_time_us" | "out_time_ms" => {
                if let Ok(n) = value.parse::<u64>() {
                    self.out_time_us = Some(n);
                }
            }
            "progress" => self.ended = value == "end",
            _ => {}
        }
    }
}

/// Streams found in FFmpeg's input dump.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct StreamSummary {
    pub video_codec: Option<String>,
    pub resolution: Option<(u32, u32)>,
    pub audio_codec: Option<String>,
    pub duration_sec: Option<f64>,
}

fn codec_after(line: &str, marker: &str) -> Option<String> {
    let rest = &line[line.find(marker)? + marker.len()..];
    let codec: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    (!codec.is_empty()).then_some(codec)
}

fn resolution_in(text: &str) -> Option<(u32, u32)> {
    text.split(|c: char| c.is_whitespace() || c == ',' || c == '[' || c == ']')
        .find_map(|token| {
            let (w, h) = token.split_once('x')?;
            let digits = |s: &str| (2..=5).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit());
            if !digits(w) || !digits(h) {
                return None;
            }
            let (w, h) = (w.parse::<u32>().ok()?, h.parse::<u32>().ok()?);
            (w >= 16 && h >= 16).then_some((w, h))
        })
}

fn parse_clock(text: &str) -> Option<f64> {
    let mut parts = text.trim().split(':');
    let h: f64 = parts.next()?.parse().ok()?;
    let m: f64 = parts.next()?.parse().ok()?;
    let s: f64 = parts.next()?.parse().ok()?;
    let total = h * 3600.0 + m * 60.0 + s;
    total.is_finite().then_some(total)
}

/// Parses the first video and audio stream of input #0.
pub fn parse_streams(stderr: &str) -> StreamSummary {
    let mut summary = StreamSummary::default();
    let mut in_input = false;
    for line in stderr.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("Input #0") {
            in_input = true;
            continue;
        }
        if trimmed.starts_with("Output #") {
            in_input = false;
        }
        if !in_input {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("Duration:") {
            summary.duration_sec = rest.split(',').next().and_then(parse_clock);
        } else if trimmed.starts_with("Stream #0:") {
            if summary.video_codec.is_none() && trimmed.contains(": Video: ") {
                summary.video_codec = codec_after(trimmed, ": Video: ");
                let after = &trimmed[trimmed.find(": Video: ").map_or(0, |i| i + 9)..];
                summary.resolution = resolution_in(after);
            } else if summary.audio_codec.is_none() && trimmed.contains(": Audio: ") {
                summary.audio_codec = codec_after(trimmed, ": Audio: ");
            }
        }
    }
    summary
}
