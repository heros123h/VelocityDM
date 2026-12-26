use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub type Headers = BTreeMap<String, String>;

// The specification names these DTOs without defining their fields.
pub type QueueConfigDto = Map<String, Value>;
pub type AppSettingsDto = Map<String, Value>;

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum DownloadCategory {
    Video,
    Music,
    Compressed,
    Programs,
    Documents,
    General,
}

impl DownloadCategory {
    /// Frozen wire / `downloads.category` value.
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Video => "video",
            Self::Music => "music",
            Self::Compressed => "compressed",
            Self::Programs => "programs",
            Self::Documents => "documents",
            Self::General => "general",
        }
    }

    pub(super) fn parse(value: &str) -> Self {
        match value {
            "video" => Self::Video,
            "music" => Self::Music,
            "compressed" => Self::Compressed,
            "programs" => Self::Programs,
            "documents" => Self::Documents,
            _ => Self::General,
        }
    }
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum EngineKind {
    Multipart,
    HlsDash,
    Ytdlp,
}

impl EngineKind {
    pub(super) fn parse(value: &str) -> Self {
        match value {
            "hls_dash" => Self::HlsDash,
            "ytdlp" => Self::Ytdlp,
            _ => Self::Multipart,
        }
    }
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum DownloadStatus {
    Probing,
    AwaitingConfirmation,
    Queued,
    Downloading,
    Paused,
    ExpiredLink,
    Merging,
    Verifying,
    Completed,
    Failed,
}

impl DownloadStatus {
    fn parse(value: &str) -> Self {
        match value {
            "probing" => Self::Probing,
            "awaiting_confirmation" => Self::AwaitingConfirmation,
            "queued" => Self::Queued,
            "downloading" => Self::Downloading,
            "paused" => Self::Paused,
            "expired_link" => Self::ExpiredLink,
            "merging" => Self::Merging,
            "verifying" => Self::Verifying,
            "completed" => Self::Completed,
            _ => Self::Failed,
        }
    }
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum SegmentState {
    Idle,
    Active,
    Completed,
    Error,
}

impl From<crate::db::SegmentState> for SegmentState {
    fn from(state: crate::db::SegmentState) -> Self {
        match state {
            crate::db::SegmentState::Idle => Self::Idle,
            crate::db::SegmentState::Active => Self::Active,
            crate::db::SegmentState::Completed => Self::Completed,
            crate::db::SegmentState::Error => Self::Error,
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SegmentSnapshot {
    segment_index: u32,
    start_byte: u64,
    current_byte: u64,
    end_byte: u64,
    state: SegmentState,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MediaFormatOption {
    format_id: String,
    label: String,
    ext: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    estimated_bytes: Option<u64>,
    audio_only: bool,
}

impl MediaFormatOption {
    /// Frozen §4.1 shape of a typed probe format (Milestone B).
    pub(super) fn from_format(format: &crate::media::formats::MediaFormat) -> Self {
        Self {
            format_id: format.format_id.clone(),
            label: format.label.clone(),
            ext: format.ext.clone(),
            resolution: format.resolution.clone(),
            fps: format.fps.filter(|fps| fps.is_finite() && *fps > 0.0),
            estimated_bytes: format.estimated_bytes,
            audio_only: format.audio_only,
        }
    }
}

#[derive(Deserialize, Serialize)]
#[cfg_attr(test, derive(Clone))]
pub(super) struct CookieDto {
    name: String,
    value: String,
    domain: String,
    path: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeRequest {
    pub(super) url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) page_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) suggested_file_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) headers: Option<Headers>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) cookies: Option<Vec<CookieDto>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) force_engine: Option<EngineKind>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PlaylistItem {
    id: String,
    title: String,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_sec: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub(super) url: String,
    pub(super) final_url: String,
    pub(super) engine_kind: EngineKind,
    pub(super) suggested_file_name: String,
    pub(super) suggested_save_dir: String,
    pub(super) category: DownloadCategory,
    pub(super) total_bytes: Option<u64>,
    pub(super) resumable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) thumbnail_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) duration_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) formats: Option<Vec<MediaFormatOption>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) playlist_items: Option<Vec<PlaylistItem>>,
}

#[derive(Deserialize, Serialize)]
#[cfg_attr(test, derive(Clone))]
#[serde(rename_all = "camelCase")]
pub struct CreateDownloadInput {
    pub(super) url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) page_url: Option<String>,
    pub(super) file_name: String,
    pub(super) save_dir: String,
    pub(super) category: DownloadCategory,
    pub(super) engine_kind: EngineKind,
    pub(super) start_immediately: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) queue_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) max_connections: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) media_format_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) subtitle_langs: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) expected_checksum: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) headers: Option<Headers>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) cookies: Option<Vec<CookieDto>>,
}

#[cfg(test)]
impl CreateDownloadInput {
    pub(super) fn url(&self) -> &str {
        &self.url
    }

    pub(super) fn save_dir(&self) -> &str {
        &self.save_dir
    }

    pub(super) fn file_name(&self) -> &str {
        &self.file_name
    }

    pub(super) fn engine_kind(&self) -> &EngineKind {
        &self.engine_kind
    }

    pub(super) fn start_immediately(&self) -> bool {
        self.start_immediately
    }

    pub(super) fn has_optional_fields(&self) -> bool {
        self.page_url.is_some()
            || self.queue_id.is_some()
            || self.max_connections.is_some()
            || self.media_format_id.is_some()
            || self.subtitle_langs.is_some()
            || self.expected_checksum.is_some()
            || self.headers.is_some()
            || self.cookies.is_some()
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DownloadItemDto {
    id: String,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_url: Option<String>,
    file_name: String,
    save_dir: String,
    category: DownloadCategory,
    engine_kind: EngineKind,
    status: DownloadStatus,
    total_bytes: Option<u64>,
    downloaded_bytes: u64,
    speed_bps: f64,
    eta_seconds: Option<f64>,
    resumable: bool,
    max_connections: u32,
    queue_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_checksum: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    computed_checksum: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_message: Option<String>,
    created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed_at: Option<i64>,
    segments: Vec<SegmentSnapshot>,
}

impl DownloadItemDto {
    /// Frozen §4.1 shape of a manager snapshot. The URL is reported as stored
    /// (userinfo is rejected at creation, so it never carries credentials).
    pub(super) fn from_snapshot(snapshot: &crate::queue::manager::DownloadSnapshot) -> Self {
        let row = &snapshot.row;
        let finite = |value: f64| if value.is_finite() && value >= 0.0 { value } else { 0.0 };
        Self {
            id: row.id.clone(),
            url: row.url.clone(),
            page_url: row.page_url.clone(),
            file_name: row.file_name.clone(),
            save_dir: row.save_dir.clone(),
            category: DownloadCategory::parse(&row.category),
            engine_kind: EngineKind::parse(&row.engine_kind),
            status: DownloadStatus::parse(&row.status),
            total_bytes: row.total_bytes,
            downloaded_bytes: row.downloaded_bytes,
            speed_bps: finite(snapshot.speed_bps),
            eta_seconds: snapshot.eta_seconds.map(finite),
            resumable: row.resumable,
            max_connections: row.max_connections,
            queue_id: row.queue_id.clone(),
            expected_checksum: row.expected_checksum.clone(),
            computed_checksum: row.computed_checksum.clone(),
            error_message: row.error_message.clone(),
            created_at: row.created_at,
            completed_at: row.completed_at,
            segments: snapshot
                .segments
                .iter()
                .map(|seg| SegmentSnapshot {
                    segment_index: seg.index,
                    start_byte: seg.start,
                    current_byte: seg.current,
                    end_byte: seg.end,
                    state: seg.state.into(),
                })
                .collect(),
        }
    }

    #[cfg(test)]
    pub(super) fn id(&self) -> &str {
        &self.id
    }
}

#[cfg(test)]
impl DownloadItemDto {
    pub(super) fn from_published_fixture(
        input: CreateDownloadInput,
        path: &std::path::Path,
        published_bytes: u64,
        created_at: std::time::SystemTime,
        max_connections: u32,
    ) -> Option<Self> {
        use std::time::{SystemTime, UNIX_EPOCH};

        let epoch_millis = |time: SystemTime| -> Option<i64> {
            time.duration_since(UNIX_EPOCH)
                .ok()?
                .as_millis()
                .try_into()
                .ok()
        };

        Some(Self {
            id: super::mvp_create_publish::STAGE_ID.to_owned(),
            url: input.url,
            page_url: input.page_url,
            file_name: path.file_name()?.to_str()?.to_owned(),
            save_dir: path.parent()?.to_str()?.to_owned(),
            category: input.category,
            engine_kind: input.engine_kind,
            status: DownloadStatus::Completed,
            total_bytes: Some(published_bytes),
            downloaded_bytes: published_bytes,
            speed_bps: 0.0,
            eta_seconds: None,
            resumable: false,
            max_connections,
            queue_id: "main".to_owned(),
            expected_checksum: input.expected_checksum,
            computed_checksum: None,
            error_message: None,
            created_at: epoch_millis(created_at)?,
            completed_at: Some(epoch_millis(SystemTime::now())?),
            segments: Vec::new(),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueAction {
    Start,
    Stop,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaToolsStatus {
    ytdlp_version: String,
    ffmpeg_version: String,
}

impl MediaToolsStatus {
    /// An empty version string means the tool is missing or failed
    /// verification.
    pub(super) fn new(ytdlp_version: String, ffmpeg_version: String) -> Self {
        Self {
            ytdlp_version,
            ffmpeg_version,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpUpdateResult {
    old_version: String,
    new_version: String,
}

impl YtdlpUpdateResult {
    pub(super) fn new(old_version: String, new_version: String) -> Self {
        Self {
            old_version,
            new_version,
        }
    }
}

/// `media://ytdlp-update-progress` payload (SPEC §4.2).
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(super) struct YtdlpUpdateProgress {
    pub(super) stage: &'static str,
    pub(super) percent: u8,
    pub(super) message: String,
}
