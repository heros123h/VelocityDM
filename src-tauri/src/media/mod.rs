//! Media engines (Milestone B, SPEC §3.4 / PRD BR-04, BR-05, UI-07).
//!
//! - [`router`]: `DownloadRouter` — social hosts go to `yt-dlp`, `.m3u8` /
//!   `.mpd` manifests to the stream engine, everything else stays on the
//!   Milestone A multipart engine.
//! - [`hls`]: HLS master/media playlist parser (typed variants, DRM refusal).
//! - [`formats`]: typed `MediaFormatOption`s, the safe format-id grammar and
//!   `yt-dlp -J` interpretation. Format ids only ever come from a probe the
//!   app ran itself; they are passed as one argv element after `-f`, never
//!   through a shell.
//! - [`sidecar`]: app-owned executable resolution and verification (no
//!   `PATH`, nothing under `%TEMP%`, no reparse points, write-locked while
//!   running, optional compile-time SHA-256 pins).
//! - [`process`]: sandboxed child runner (cleared environment, app-owned
//!   working/temp directory, no console window, Job Object tree kill,
//!   bounded output, cooperative cancel).
//! - [`ffmpeg`] / [`ytdlp`]: fixed argument builders and output parsers.
//! - [`stage`]: per-download private media staging directories next to the
//!   destination (same volume, so publication is a no-replace hard link).
//! - [`updater`]: explicit, user-triggered `yt-dlp.exe` update from the
//!   canonical GitHub release with strict asset/URL/size checks and
//!   `SHA2-256SUMS` verification; atomic replacement of the app-owned copy.
//! - [`service`]: the managed [`service::MediaService`] tying it together
//!   for `probe_url`, the download manager and the media-tool commands.
//!
//! Not supported (explicit errors, never silent): DRM-protected streams
//! (Widevine/PlayReady/FairPlay/SAMPLE-AES), live streams, playlists,
//! subtitles, forwarded request headers and browser cookies.

pub mod ffmpeg;
pub mod formats;
pub mod hls;
pub mod process;
pub mod router;
pub mod service;
pub mod sidecar;
pub mod stage;
pub mod updater;
pub mod ytdlp;

#[cfg(test)]
mod media_regression_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod updater_tests;

/// Stable, non-echoing media error codes (wire strings). None of them
/// carries a URL, path, title or tool output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaError {
    /// The media service is not running (no app data directory).
    ToolsUnavailable,
    /// `yt-dlp.exe` is missing or failed verification.
    YtDlpUnavailable,
    /// `ffmpeg.exe` is missing or failed verification.
    FfmpegUnavailable,
    /// A verified tool is being replaced, or the update needs idle tools.
    ToolBusy,
    /// Manifest / metadata fetch failed (transport).
    ProbeFailed,
    /// The source answered with something that is not usable media.
    ProbeRejected,
    /// The manifest or metadata was malformed or over its bounds.
    InvalidManifest,
    /// DRM / access-control protected media: never downloaded.
    DrmNotSupported,
    LiveNotSupported,
    PlaylistNotSupported,
    NoFormats,
    /// `mediaFormatId` missing for a media engine.
    FormatRequired,
    /// `mediaFormatId` not offered by the latest probe of this URL.
    FormatNotOffered,
    /// `mediaFormatId` no longer available at download time.
    FormatUnavailable,
    /// The tool ran but failed.
    ToolFailed,
    TimedOut,
    /// The produced file is not a playable container with the expected
    /// streams.
    OutputInvalid,
    NoAudioStream,
    NoVideoStream,
    DiskError,
    PublishFailed,
    Cancelled,
}

impl MediaError {
    pub fn code(self) -> &'static str {
        match self {
            Self::ToolsUnavailable => "MediaToolsUnavailable",
            Self::YtDlpUnavailable => "YtDlpUnavailable",
            Self::FfmpegUnavailable => "FfmpegUnavailable",
            Self::ToolBusy => "MediaToolBusy",
            Self::ProbeFailed => "ProbeFailed",
            Self::ProbeRejected => "ProbeRejected",
            Self::InvalidManifest => "InvalidManifest",
            Self::DrmNotSupported => "DrmNotSupported",
            Self::LiveNotSupported => "LiveNotSupported",
            Self::PlaylistNotSupported => "PlaylistNotSupported",
            Self::NoFormats => "NoMediaFormats",
            Self::FormatRequired => "MediaFormatRequired",
            Self::FormatNotOffered => "MediaFormatNotOffered",
            Self::FormatUnavailable => "MediaFormatUnavailable",
            Self::ToolFailed => "MediaToolFailed",
            Self::TimedOut => "MediaTimedOut",
            Self::OutputInvalid => "MediaOutputInvalid",
            Self::NoAudioStream => "NoAudioStream",
            Self::NoVideoStream => "NoVideoStream",
            Self::DiskError => "DiskError",
            Self::PublishFailed => "PublishFailed",
            Self::Cancelled => "Cancelled",
        }
    }
}
