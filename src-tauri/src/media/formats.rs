//! Typed media format options and the safe format-id policy.
//!
//! Format ids reach a subprocess only as a single argv element after `-f`
//! (yt-dlp) or are resolved to a variant URL inside Rust (HLS). They are never
//! interpolated into a shell or a command string. On top of that:
//!
//! - every id must match [`is_safe_format_id`]: one or two `+`-joined tokens of
//!   `[A-Za-z0-9][A-Za-z0-9._=-]{0,47}` — no format filters, fallbacks (`/`),
//!   brackets, wildcards, commas, spaces or leading dashes;
//! - `create_download` only accepts an id that the latest probe of the very
//!   same URL offered (see `service::ProbeCache`);
//! - [`AUDIO_MP3_ID`] is an app preset mapped to fixed arguments.

use serde_json::Value;

use crate::engine::finalize::validate_filename;

use super::MediaError;

/// App preset: best audio, converted to MP3 by FFmpeg.
pub const AUDIO_MP3_ID: &str = "audio-mp3";
/// Upper bound on offered options per probe.
pub const MAX_OPTIONS: usize = 12;
/// Upper bound on `formats` entries read from `yt-dlp -J`.
const MAX_YTDLP_FORMATS: usize = 4000;
const MAX_TOKEN_LEN: usize = 48;
const MAX_STEM_LEN: usize = 96;

/// One `MediaFormatOption` (frozen §4.2 shape, built only by the app).
#[derive(Debug, Clone, PartialEq)]
pub struct MediaFormat {
    pub format_id: String,
    pub label: String,
    pub ext: String,
    pub resolution: Option<String>,
    pub fps: Option<f64>,
    pub estimated_bytes: Option<u64>,
    pub audio_only: bool,
    /// The selection is expected to contain a video stream.
    pub expects_video: bool,
    /// The selection is expected to contain an audio stream.
    pub expects_audio: bool,
}

fn is_safe_token(token: &str) -> bool {
    let bytes = token.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_TOKEN_LEN
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'=' | b'-'))
}

/// One token, or two tokens joined by a single `+`.
pub fn is_safe_format_id(id: &str) -> bool {
    let mut parts = id.split('+');
    let first = parts.next().unwrap_or("");
    let second = parts.next();
    if parts.next().is_some() || !is_safe_token(first) {
        return false;
    }
    match second {
        None => true,
        Some(token) => is_safe_token(token),
    }
}

/// Output extension of a selection (the published file always uses it).
pub fn output_ext(format_id: &str) -> &'static str {
    if format_id == AUDIO_MP3_ID {
        "mp3"
    } else {
        "mp4"
    }
}

/// A `validate_filename`-compliant stem (no extension) derived from a title.
pub fn sanitize_stem(title: &str) -> String {
    let mut out = String::with_capacity(title.len().min(MAX_STEM_LEN));
    let mut last_sep = true;
    for ch in title.chars() {
        let keep = ch.is_ascii_alphanumeric() || ch == '-';
        if keep {
            out.push(ch);
            last_sep = false;
        } else if !last_sep {
            out.push('_');
            last_sep = true;
        }
        if out.len() >= MAX_STEM_LEN {
            break;
        }
    }
    let trimmed = out.trim_matches(|c: char| !c.is_ascii_alphanumeric()).to_owned();
    if trimmed.is_empty() {
        return "media".to_owned();
    }
    if validate_filename(&trimmed).is_ok() {
        trimmed
    } else {
        // Reserved device stem (CON, NUL, ...) or other refusal.
        let prefixed = format!("media_{trimmed}");
        if validate_filename(&prefixed).is_ok() {
            prefixed
        } else {
            "media".to_owned()
        }
    }
}

/// The published file name for `file_name` (as shown in the dialog) and the
/// chosen format: `<stem>.<ext>`. `None` when the result is not a valid name.
pub fn media_file_name(file_name: &str, format_id: &str) -> Option<String> {
    if !file_name.is_ascii() {
        return None;
    }
    let ext = output_ext(format_id);
    let suffix = format!(".{ext}");
    let split = file_name.len().checked_sub(suffix.len()).filter(|&at| at > 0);
    let name = match split {
        Some(at) if file_name[at..].eq_ignore_ascii_case(&suffix) => {
            format!("{}{}", &file_name[..at], suffix)
        }
        _ => format!("{file_name}{suffix}"),
    };
    validate_filename(&name).ok().map(|()| name)
}

fn height_label(height: u32, fps: Option<f64>) -> String {
    match fps {
        Some(fps) if fps > 30.5 => format!("{height}p{}", fps.round() as u32),
        _ => format!("{height}p"),
    }
}

/// The audio-only MP3 preset option.
pub fn audio_mp3_option(estimated_bytes: Option<u64>) -> MediaFormat {
    MediaFormat {
        format_id: AUDIO_MP3_ID.to_owned(),
        label: "MP3 (Audio only)".to_owned(),
        ext: "mp3".to_owned(),
        resolution: None,
        fps: None,
        estimated_bytes,
        audio_only: true,
        expects_video: false,
        expects_audio: true,
    }
}

/// A video option label, e.g. `1080p60 MP4 (Video + Audio)`.
pub fn video_label(height: Option<u32>, fps: Option<f64>, with_audio: bool) -> String {
    let quality = match height {
        Some(height) => height_label(height, fps),
        None => "Best".to_owned(),
    };
    if with_audio {
        format!("{quality} MP4 (Video + Audio)")
    } else {
        format!("{quality} MP4 (Video only)")
    }
}

// ---------------------------------------------------------------------------
// yt-dlp `-J` interpretation
// ---------------------------------------------------------------------------

/// What the app takes from `yt-dlp -J`.
#[derive(Debug, Clone, PartialEq)]
pub struct YtDlpInfo {
    pub title: Option<String>,
    pub duration_sec: Option<f64>,
    pub thumbnail_url: Option<String>,
    pub formats: Vec<MediaFormat>,
}

#[derive(Debug, Clone)]
struct RawFormat {
    id: String,
    ext: String,
    height: Option<u32>,
    width: Option<u32>,
    fps: Option<f64>,
    has_video: bool,
    has_audio: bool,
    audio_known: bool,
    tbr: f64,
    size: Option<u64>,
}

fn as_u32(value: &Value) -> Option<u32> {
    value
        .as_u64()
        .or_else(|| value.as_f64().filter(|v| v.is_finite() && *v >= 0.0).map(|v| v as u64))
        .and_then(|v| u32::try_from(v).ok())
}

fn as_f64(value: &Value) -> Option<f64> {
    value.as_f64().filter(|v| v.is_finite() && *v >= 0.0)
}

fn as_size(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_f64().filter(|v| v.is_finite() && *v >= 0.0).map(|v| v as u64))
}

fn bounded_text(value: &Value, max: usize) -> Option<String> {
    let text = value.as_str()?;
    let clean: String = text.chars().filter(|c| !c.is_control()).take(max).collect();
    let clean = clean.trim().to_owned();
    (!clean.is_empty()).then_some(clean)
}

fn https_url(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    if text.len() > 2048 {
        return None;
    }
    let url = reqwest::Url::parse(text).ok()?;
    (url.scheme() == "https" && url.username().is_empty() && url.password().is_none())
        .then(|| url.to_string())
}

fn read_format(entry: &Value) -> Option<RawFormat> {
    let id = entry.get("format_id")?.as_str()?;
    if !is_safe_token(id) {
        return None;
    }
    let ext = entry.get("ext").and_then(Value::as_str).unwrap_or("");
    let protocol = entry.get("protocol").and_then(Value::as_str).unwrap_or("");
    if ext == "mhtml" || protocol.contains("mhtml") {
        return None; // storyboards
    }
    let height = entry.get("height").and_then(as_u32);
    let width = entry.get("width").and_then(as_u32);
    let vcodec = entry.get("vcodec").and_then(Value::as_str);
    let acodec = entry.get("acodec").and_then(Value::as_str);
    let has_video = match vcodec {
        Some(codec) => codec != "none",
        None => height.is_some() || width.is_some(),
    };
    let (has_audio, audio_known) = match acodec {
        Some(codec) => (codec != "none", true),
        None => (true, false),
    };
    let tbr = entry.get("tbr").and_then(as_f64).unwrap_or(0.0);
    let size = entry
        .get("filesize")
        .and_then(as_size)
        .or_else(|| entry.get("filesize_approx").and_then(as_size));
    Some(RawFormat {
        id: id.to_owned(),
        ext: ext.to_owned(),
        height,
        width,
        fps: entry.get("fps").and_then(as_f64),
        has_video,
        has_audio,
        audio_known,
        tbr,
        size,
    })
}

/// Higher is better: MP4-family first (compatibility), then bitrate.
fn video_rank(format: &RawFormat) -> (u8, u64) {
    let family = u8::from(matches!(format.ext.as_str(), "mp4" | "m4v"));
    (family, (format.tbr * 1000.0) as u64)
}

fn audio_rank(format: &RawFormat) -> (u8, u64) {
    let family = u8::from(matches!(format.ext.as_str(), "m4a" | "mp4"));
    (family, (format.tbr * 1000.0) as u64)
}

/// Interprets a `yt-dlp -J` document. Errors are typed refusals:
/// playlists, live streams, DRM-only media and media without formats.
pub fn ytdlp_info(info: &Value) -> Result<YtDlpInfo, MediaError> {
    if !info.is_object() {
        return Err(MediaError::InvalidManifest);
    }
    match info.get("_type").and_then(Value::as_str) {
        None | Some("video") => {}
        Some("playlist" | "multi_video") => return Err(MediaError::PlaylistNotSupported),
        Some(_) => return Err(MediaError::ProbeRejected),
    }
    if info.get("is_live").and_then(Value::as_bool) == Some(true)
        || info.get("live_status").and_then(Value::as_str) == Some("is_live")
    {
        return Err(MediaError::LiveNotSupported);
    }

    let mut raw = Vec::new();
    let mut drm_seen = false;
    let entries: Vec<&Value> = match info.get("formats").and_then(Value::as_array) {
        Some(list) => list.iter().take(MAX_YTDLP_FORMATS).collect(),
        None => vec![info],
    };
    for entry in entries {
        if entry.get("has_drm").and_then(Value::as_bool) == Some(true) {
            drm_seen = true;
            continue;
        }
        if let Some(format) = read_format(entry) {
            raw.push(format);
        }
    }

    let best_audio = raw
        .iter()
        .filter(|f| !f.has_video && f.has_audio && f.audio_known)
        .max_by_key(|f| audio_rank(f))
        .cloned();
    let any_audio = raw.iter().any(|f| f.has_audio);

    // Best video per height (formats without a height only if nothing has one).
    let mut by_height: Vec<(Option<u32>, RawFormat)> = Vec::new();
    let any_height = raw.iter().any(|f| f.has_video && f.height.is_some());
    for format in raw.iter().filter(|f| f.has_video) {
        if any_height && format.height.is_none() {
            continue;
        }
        match by_height.iter_mut().find(|(h, _)| *h == format.height) {
            Some((_, current)) => {
                if video_rank(format) > video_rank(current) {
                    *current = format.clone();
                }
            }
            None => by_height.push((format.height, format.clone())),
        }
    }
    by_height.sort_by(|a, b| b.0.cmp(&a.0));

    let mut formats = Vec::new();
    for (height, video) in by_height.into_iter().take(MAX_OPTIONS - 1) {
        let (format_id, with_audio, audio_size) = if video.has_audio {
            (video.id.clone(), true, None)
        } else if let Some(audio) = &best_audio {
            (format!("{}+{}", video.id, audio.id), true, audio.size)
        } else {
            (video.id.clone(), false, None)
        };
        if !is_safe_format_id(&format_id) {
            continue;
        }
        let estimated_bytes = match (video.size, audio_size) {
            (Some(v), Some(a)) => Some(v.saturating_add(a)),
            (Some(v), None) if video.has_audio || best_audio.is_none() => Some(v),
            _ => None,
        };
        formats.push(MediaFormat {
            format_id,
            label: video_label(height, video.fps, with_audio),
            ext: "mp4".to_owned(),
            resolution: match (video.width, video.height) {
                (Some(w), Some(h)) => Some(format!("{w}x{h}")),
                _ => None,
            },
            fps: video.fps,
            estimated_bytes,
            audio_only: false,
            expects_video: true,
            expects_audio: with_audio && (video.audio_known || best_audio.is_some()),
        });
    }
    if any_audio {
        formats.push(audio_mp3_option(None));
    }
    if formats.is_empty() {
        return Err(if drm_seen {
            MediaError::DrmNotSupported
        } else {
            MediaError::NoFormats
        });
    }

    Ok(YtDlpInfo {
        title: info.get("title").and_then(|v| bounded_text(v, 200)),
        duration_sec: info.get("duration").and_then(as_f64),
        thumbnail_url: info.get("thumbnail").and_then(https_url),
        formats,
    })
}
