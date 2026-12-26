//! HLS playlist parsing (RFC 8216 subset) for the stream engine (BR-05).
//!
//! Pure: no network. Bounded: at most [`MAX_LINES`] lines, [`MAX_VARIANTS`]
//! variants and [`MAX_RENDITIONS`] renditions are read; anything beyond is
//! `InvalidManifest`. Every URI is resolved against the playlist URL and must
//! stay HTTP(S) without userinfo.
//!
//! Refusals (never downloaded): `METHOD=SAMPLE-AES*` or any non-`identity`
//! `KEYFORMAT` (FairPlay/Widevine/PlayReady) in `EXT-X-KEY` or
//! `EXT-X-SESSION-KEY` -> `DrmNotSupported`; a media playlist without
//! `EXT-X-ENDLIST` (live / event) -> `LiveNotSupported`. Standard `AES-128`
//! with a public key URI is allowed (FFmpeg decrypts it).

use reqwest::Url;

use super::formats::{audio_mp3_option, video_label, MediaFormat, AUDIO_MP3_ID};
use super::MediaError;

pub const MAX_LINES: usize = 200_000;
pub const MAX_VARIANTS: usize = 64;
pub const MAX_RENDITIONS: usize = 64;
/// Upper bound for a fetched playlist body.
pub const MAX_PLAYLIST_BYTES: usize = 4 * 1024 * 1024;
/// Option id for a plain media playlist (no master).
pub const SOURCE_ID: &str = "hls-source";

#[derive(Debug, Clone, PartialEq)]
pub struct Variant {
    pub uri: Url,
    pub bandwidth: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub codecs: Option<String>,
    pub audio_group: Option<String>,
}

impl Variant {
    /// Codecs list mentions an audio codec.
    pub fn codecs_have_audio(&self) -> bool {
        self.codecs.as_deref().is_some_and(|codecs| {
            codecs.split(',').any(|codec| {
                let codec = codec.trim().to_ascii_lowercase();
                codec.starts_with("mp4a")
                    || codec.starts_with("ac-3")
                    || codec.starts_with("ec-3")
                    || codec.starts_with("opus")
                    || codec.starts_with("mp3")
                    || codec.starts_with("flac")
            })
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct AudioRendition {
    pub group: String,
    pub uri: Option<Url>,
    pub default: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Playlist {
    Master {
        variants: Vec<Variant>,
        audio: Vec<AudioRendition>,
    },
    Media {
        duration_sec: f64,
    },
}

/// What the stream engine hands to FFmpeg for one selection.
#[derive(Debug, Clone, PartialEq)]
pub struct HlsPlan {
    /// Playlist carrying the video (and possibly muxed audio).
    pub primary: Url,
    /// Separate audio rendition playlist, if the variant uses one.
    pub audio: Option<Url>,
    pub expects_video: bool,
    pub expects_audio: bool,
    pub audio_only: bool,
}

/// Splits an attribute list (`KEY=VALUE,KEY="quoted, value"`).
pub fn parse_attributes(list: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let bytes = list.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i] == b',' || bytes[i] == b' ') {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len() && bytes[i] != b'=' && bytes[i] != b',' {
            i += 1;
        }
        let key = list[key_start..i].trim().to_ascii_uppercase();
        if i >= bytes.len() || bytes[i] != b'=' {
            if !key.is_empty() {
                out.push((key, String::new()));
            }
            continue;
        }
        i += 1; // '='
        let value = if i < bytes.len() && bytes[i] == b'"' {
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
            let value = list[start..i].to_owned();
            i = (i + 1).min(bytes.len());
            value
        } else {
            let start = i;
            while i < bytes.len() && bytes[i] != b',' {
                i += 1;
            }
            list[start..i].trim().to_owned()
        };
        if !key.is_empty() {
            out.push((key, value));
        }
    }
    out
}

fn attr<'a>(attrs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn resolve(base: &Url, reference: &str) -> Result<Url, MediaError> {
    let reference = reference.trim();
    if reference.is_empty() || reference.len() > 4096 {
        return Err(MediaError::InvalidManifest);
    }
    let url = base.join(reference).map_err(|_| MediaError::InvalidManifest)?;
    let ok = matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|h| !h.is_empty())
        && url.username().is_empty()
        && url.password().is_none();
    if ok {
        Ok(url)
    } else {
        Err(MediaError::InvalidManifest)
    }
}

/// `true` for key tags that would need a DRM system.
fn is_drm_key(attrs: &[(String, String)]) -> bool {
    let method = attr(attrs, "METHOD").unwrap_or("NONE").to_ascii_uppercase();
    let keyformat = attr(attrs, "KEYFORMAT").map(str::to_ascii_lowercase);
    let protected_method = !matches!(method.as_str(), "NONE" | "AES-128");
    let foreign_keyformat = keyformat.is_some_and(|format| format != "identity");
    protected_method || foreign_keyformat
}

fn parse_resolution(value: &str) -> Option<(u32, u32)> {
    let (w, h) = value.split_once(['x', 'X'])?;
    let w = w.trim().parse::<u32>().ok()?;
    let h = h.trim().parse::<u32>().ok()?;
    (w > 0 && h > 0 && w <= 16384 && h <= 16384).then_some((w, h))
}

/// Parses a master or media playlist fetched from `base`.
pub fn parse(body: &str, base: &Url) -> Result<Playlist, MediaError> {
    let body = body.trim_start_matches('\u{feff}');
    let mut lines = body.lines().map(str::trim).filter(|l| !l.is_empty());
    if lines.next() != Some("#EXTM3U") {
        return Err(MediaError::ProbeRejected);
    }

    let mut variants = Vec::new();
    let mut audio = Vec::new();
    let mut pending: Option<Vec<(String, String)>> = None;
    let mut is_media = false;
    let mut ended = false;
    let mut duration = 0.0f64;

    for (count, line) in lines.enumerate() {
        if count >= MAX_LINES {
            return Err(MediaError::InvalidManifest);
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            pending = Some(parse_attributes(rest));
        } else if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA:") {
            let attrs = parse_attributes(rest);
            if attr(&attrs, "TYPE").is_some_and(|t| t.eq_ignore_ascii_case("AUDIO")) {
                if audio.len() >= MAX_RENDITIONS {
                    return Err(MediaError::InvalidManifest);
                }
                let uri = match attr(&attrs, "URI") {
                    Some(uri) => Some(resolve(base, uri)?),
                    None => None,
                };
                audio.push(AudioRendition {
                    group: attr(&attrs, "GROUP-ID").unwrap_or("").to_owned(),
                    uri,
                    default: attr(&attrs, "DEFAULT").is_some_and(|d| d.eq_ignore_ascii_case("YES")),
                });
            }
        } else if let Some(rest) = line
            .strip_prefix("#EXT-X-KEY:")
            .or_else(|| line.strip_prefix("#EXT-X-SESSION-KEY:"))
        {
            if is_drm_key(&parse_attributes(rest)) {
                return Err(MediaError::DrmNotSupported);
            }
        } else if let Some(rest) = line.strip_prefix("#EXTINF:") {
            is_media = true;
            let value = rest.split(',').next().unwrap_or("").trim();
            let seconds: f64 = value.parse().map_err(|_| MediaError::InvalidManifest)?;
            if !seconds.is_finite() || seconds < 0.0 || seconds > 86_400.0 {
                return Err(MediaError::InvalidManifest);
            }
            duration += seconds;
        } else if line == "#EXT-X-ENDLIST" {
            ended = true;
        } else if line.starts_with("#EXT-X-TARGETDURATION") || line.starts_with("#EXT-X-MEDIA-SEQUENCE") {
            is_media = true;
        } else if line.starts_with('#') {
            // Other tags and comments are not needed.
        } else if let Some(attrs) = pending.take() {
            if variants.len() >= MAX_VARIANTS {
                return Err(MediaError::InvalidManifest);
            }
            let bandwidth = attr(&attrs, "BANDWIDTH")
                .and_then(|b| b.parse::<u64>().ok())
                .ok_or(MediaError::InvalidManifest)?;
            let resolution = attr(&attrs, "RESOLUTION").and_then(parse_resolution);
            variants.push(Variant {
                uri: resolve(base, line)?,
                bandwidth,
                width: resolution.map(|(w, _)| w),
                height: resolution.map(|(_, h)| h),
                fps: attr(&attrs, "FRAME-RATE")
                    .and_then(|f| f.parse::<f64>().ok())
                    .filter(|f| f.is_finite() && *f > 0.0 && *f <= 1000.0),
                codecs: attr(&attrs, "CODECS").map(str::to_owned),
                audio_group: attr(&attrs, "AUDIO").map(str::to_owned),
            });
        } else if !is_media {
            // A URI without a preceding EXT-X-STREAM-INF in a master.
            return Err(MediaError::InvalidManifest);
        }
    }

    if !variants.is_empty() {
        return Ok(Playlist::Master { variants, audio });
    }
    if is_media {
        if !ended {
            return Err(MediaError::LiveNotSupported);
        }
        return Ok(Playlist::Media {
            duration_sec: duration,
        });
    }
    Err(MediaError::NoFormats)
}

fn variant_id(variant: &Variant) -> String {
    match variant.height {
        Some(height) => format!("hls-{height}p"),
        None => format!("hls-b{}k", variant.bandwidth / 1000),
    }
}

fn variant_has_audio(variant: &Variant, audio: &[AudioRendition]) -> bool {
    variant.codecs_have_audio()
        || variant
            .audio_group
            .as_deref()
            .is_some_and(|group| audio.iter().any(|r| r.group == group))
}

/// One option per distinct quality (highest bandwidth wins), highest first,
/// plus the MP3 preset. `duration_sec` feeds the size estimates.
pub fn master_formats(
    variants: &[Variant],
    audio: &[AudioRendition],
    duration_sec: Option<f64>,
) -> Vec<MediaFormat> {
    let mut best: Vec<&Variant> = Vec::new();
    for variant in variants {
        let id = variant_id(variant);
        match best.iter_mut().find(|v| variant_id(v) == id) {
            Some(current) => {
                if variant.bandwidth > current.bandwidth {
                    *current = variant;
                }
            }
            None => best.push(variant),
        }
    }
    best.sort_by(|a, b| b.height.cmp(&a.height).then(b.bandwidth.cmp(&a.bandwidth)));
    let estimate = |bandwidth: u64| {
        duration_sec
            .filter(|d| *d > 0.0)
            .map(|d| ((bandwidth as f64) * d / 8.0) as u64)
    };
    let mut out: Vec<MediaFormat> = best
        .iter()
        .take(super::formats::MAX_OPTIONS - 1)
        .map(|variant| {
            let with_audio = variant_has_audio(variant, audio);
            MediaFormat {
                format_id: variant_id(variant),
                label: video_label(variant.height, variant.fps, with_audio),
                ext: "mp4".to_owned(),
                resolution: match (variant.width, variant.height) {
                    (Some(w), Some(h)) => Some(format!("{w}x{h}")),
                    _ => None,
                },
                fps: variant.fps,
                estimated_bytes: estimate(variant.bandwidth),
                audio_only: false,
                expects_video: true,
                expects_audio: with_audio,
            }
        })
        .collect();
    let codecs_unknown = variants.iter().any(|v| v.codecs.is_none());
    let any_audio = variants.iter().any(|v| variant_has_audio(v, audio));
    if any_audio || codecs_unknown {
        out.push(audio_mp3_option(None));
    }
    out
}

/// Options for a plain media playlist.
pub fn media_formats() -> Vec<MediaFormat> {
    vec![
        MediaFormat {
            format_id: SOURCE_ID.to_owned(),
            label: video_label(None, None, true),
            ext: "mp4".to_owned(),
            resolution: None,
            fps: None,
            estimated_bytes: None,
            audio_only: false,
            expects_video: true,
            expects_audio: false,
        },
        audio_mp3_option(None),
    ]
}

/// Resolves `format_id` against a freshly fetched playlist (download time).
pub fn plan(playlist: &Playlist, source: &Url, format_id: &str) -> Result<HlsPlan, MediaError> {
    match playlist {
        Playlist::Media { .. } => match format_id {
            SOURCE_ID => Ok(HlsPlan {
                primary: source.clone(),
                audio: None,
                expects_video: true,
                expects_audio: false,
                audio_only: false,
            }),
            AUDIO_MP3_ID => Ok(HlsPlan {
                primary: source.clone(),
                audio: None,
                expects_video: false,
                expects_audio: true,
                audio_only: true,
            }),
            _ => Err(MediaError::FormatUnavailable),
        },
        Playlist::Master { variants, audio } => {
            let rendition_for = |group: Option<&str>| -> Option<Url> {
                let group = group?;
                let in_group: Vec<&AudioRendition> =
                    audio.iter().filter(|r| r.group == group && r.uri.is_some()).collect();
                in_group
                    .iter()
                    .find(|r| r.default)
                    .or_else(|| in_group.first())
                    .and_then(|r| r.uri.clone())
            };
            if format_id == AUDIO_MP3_ID {
                // A separate audio rendition if one exists, else the
                // lowest-bandwidth variant (muxed audio).
                let separate = variants
                    .iter()
                    .find_map(|v| rendition_for(v.audio_group.as_deref()));
                let primary = match separate {
                    Some(url) => url,
                    None => variants
                        .iter()
                        .min_by_key(|v| v.bandwidth)
                        .map(|v| v.uri.clone())
                        .ok_or(MediaError::FormatUnavailable)?,
                };
                return Ok(HlsPlan {
                    primary,
                    audio: None,
                    expects_video: false,
                    expects_audio: true,
                    audio_only: true,
                });
            }
            let variant = variants
                .iter()
                .filter(|v| variant_id(v) == format_id)
                .max_by_key(|v| v.bandwidth)
                .ok_or(MediaError::FormatUnavailable)?;
            let separate_audio = rendition_for(variant.audio_group.as_deref());
            Ok(HlsPlan {
                primary: variant.uri.clone(),
                expects_audio: variant_has_audio(variant, audio),
                audio: separate_audio,
                expects_video: true,
                audio_only: false,
            })
        }
    }
}
