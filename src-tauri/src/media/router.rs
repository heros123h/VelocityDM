//! `DownloadRouter` (SPEC §3.4 item 1).
//!
//! Pure classification of an already validated HTTP(S) URL:
//! 1. an explicit `forceEngine` wins;
//! 2. a host on (or under) the social extractor list goes to `yt-dlp`;
//! 3. a last path segment ending in `.m3u8` (HLS) or `.mpd` (DASH), ASCII
//!    case-insensitive, goes to the stream engine;
//! 4. everything else stays on the multipart engine.
//!
//! No network, no DNS, no allocation of request data.

use reqwest::Url;

/// Engine family, mirroring the frozen `EngineKind` wire values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Engine {
    Multipart,
    HlsDash,
    YtDlp,
}

impl Engine {
    /// Frozen `downloads.engine_kind` / `EngineKind` wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Multipart => "multipart",
            Self::HlsDash => "hls_dash",
            Self::YtDlp => "ytdlp",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "multipart" => Some(Self::Multipart),
            "hls_dash" => Some(Self::HlsDash),
            "ytdlp" => Some(Self::YtDlp),
            _ => None,
        }
    }
}

/// Manifest flavour for the stream engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamKind {
    Hls,
    Dash,
    /// Forced `hls_dash` without a recognisable extension: decided from the
    /// manifest body at probe time.
    Detect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Multipart,
    Stream(StreamKind),
    YtDlp,
}

impl Route {
    pub fn engine(self) -> Engine {
        match self {
            Self::Multipart => Engine::Multipart,
            Self::Stream(_) => Engine::HlsDash,
            Self::YtDlp => Engine::YtDlp,
        }
    }
}

/// SPEC §3.4 social extractor hosts (registrable domains; subdomains match).
pub const SOCIAL_HOSTS: &[&str] = &[
    "youtube.com",
    "youtu.be",
    "tiktok.com",
    "facebook.com",
    "fb.watch",
    "instagram.com",
    "x.com",
    "twitter.com",
    "vimeo.com",
    "bilibili.com",
    "soundcloud.com",
    "twitch.tv",
];

/// `true` when `host` equals a listed domain or is a subdomain of one.
pub fn is_social_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    SOCIAL_HOSTS.iter().any(|domain| {
        host == *domain
            || (host.len() > domain.len()
                && host.ends_with(domain)
                && host.as_bytes()[host.len() - domain.len() - 1] == b'.')
    })
}

/// Manifest kind from the last path segment, if any.
pub fn manifest_kind(url: &Url) -> Option<StreamKind> {
    let last = url.path_segments()?.next_back()?.to_ascii_lowercase();
    if last.ends_with(".m3u8") {
        Some(StreamKind::Hls)
    } else if last.ends_with(".mpd") {
        Some(StreamKind::Dash)
    } else {
        None
    }
}

/// Routes `url` (already validated as HTTP(S) with a host and no userinfo).
pub fn route(url: &Url, force: Option<Engine>) -> Route {
    match force {
        Some(Engine::Multipart) => return Route::Multipart,
        Some(Engine::YtDlp) => return Route::YtDlp,
        Some(Engine::HlsDash) => {
            return Route::Stream(manifest_kind(url).unwrap_or(StreamKind::Detect))
        }
        None => {}
    }
    if url.host_str().is_some_and(is_social_host) {
        return Route::YtDlp;
    }
    match manifest_kind(url) {
        Some(kind) => Route::Stream(kind),
        None => Route::Multipart,
    }
}
