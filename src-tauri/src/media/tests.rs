//! Milestone B media unit tests: routing, format-id policy, `yt-dlp -J`
//! interpretation, HLS parsing/planning, fixed sidecar argument vectors,
//! output parsers, sidecar location policy and media staging.
//!
//! Pure and offline: no network, no sidecar process is started. Filesystem
//! tests use a fresh directory under the standard temp directory that is
//! removed on drop.

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::Url;
use serde_json::json;

use super::ffmpeg::{self, PROTOCOL_WHITELIST};
use super::formats::{
    self, is_safe_format_id, media_file_name, output_ext, sanitize_stem, video_label, ytdlp_info,
    AUDIO_MP3_ID, MAX_OPTIONS,
};
use super::hls::{self, HlsPlan, Playlist, SOURCE_ID};
use super::process::{self, Invocation};
use super::router::{self, is_social_host, manifest_kind, Engine, Route, StreamKind};
use super::sidecar::{self, ManagedRecord, SidecarError, Tool, ToolDirs, VerifyCache};
use super::stage;
use super::ytdlp;
use super::MediaError;

fn url(text: &str) -> Url {
    Url::parse(text).expect("test URL parses")
}

fn strings(args: &[OsString]) -> Vec<String> {
    args.iter().map(|a| a.to_string_lossy().into_owned()).collect()
}

/// Fresh directory under the standard temp directory, removed on drop.
pub(super) struct TempDir {
    pub(super) root: PathBuf,
}

impl TempDir {
    pub(super) fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!(
            "velocitydm-media-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp test dir");
        Self { root }
    }

    pub(super) fn sub(&self, name: &str) -> PathBuf {
        let path = self.root.join(name);
        fs::create_dir_all(&path).expect("create temp test subdir");
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

#[test]
fn social_hosts_match_domain_and_subdomains_only() {
    for host in [
        "youtube.com",
        "www.youtube.com",
        "M.YouTube.com.",
        "youtu.be",
        "vm.tiktok.com",
        "x.com",
        "player.vimeo.com",
        "soundcloud.com",
    ] {
        assert!(is_social_host(host), "{host} should be a social host");
    }
    for host in [
        "notyoutube.com",
        "youtube.com.evil.example",
        "xx.com",
        "vimeo.co",
        "cdn.example.com",
        "com",
        "",
    ] {
        assert!(!is_social_host(host), "{host} must not be a social host");
    }
}

#[test]
fn manifest_kind_uses_last_segment_case_insensitively() {
    assert_eq!(
        manifest_kind(&url("https://cdn.example.com/a/MASTER.M3U8?token=1#t")),
        Some(StreamKind::Hls)
    );
    assert_eq!(manifest_kind(&url("https://cdn.example.com/a/stream.mpd")), Some(StreamKind::Dash));
    assert_eq!(manifest_kind(&url("https://cdn.example.com/a.m3u8/file.zip")), None);
    assert_eq!(manifest_kind(&url("https://cdn.example.com/file.m3u8.zip")), None);
    assert_eq!(manifest_kind(&url("https://cdn.example.com/?u=x.m3u8")), None);
}

#[test]
fn route_prefers_force_then_social_then_manifest_then_multipart() {
    let cases: &[(&str, Option<Engine>, Route)] = &[
        ("https://www.youtube.com/watch?v=abc", None, Route::YtDlp),
        ("https://youtu.be/abc", None, Route::YtDlp),
        // A manifest on a social host still goes to the extractor.
        ("https://video.twitter.com/x/pl.m3u8", None, Route::YtDlp),
        ("https://cdn.example.com/v/master.m3u8", None, Route::Stream(StreamKind::Hls)),
        ("https://cdn.example.com/v/manifest.MPD", None, Route::Stream(StreamKind::Dash)),
        ("https://notyoutube.com/v/index.m3u8", None, Route::Stream(StreamKind::Hls)),
        ("https://youtube.com.evil.example/v.mp4", None, Route::Multipart),
        ("https://cdn.example.com/files/setup.exe", None, Route::Multipart),
        ("http://127.0.0.1:8080/big.iso", None, Route::Multipart),
        // Explicit force wins over every heuristic.
        ("https://www.youtube.com/watch?v=abc", Some(Engine::Multipart), Route::Multipart),
        ("https://cdn.example.com/files/a.zip", Some(Engine::YtDlp), Route::YtDlp),
        ("https://cdn.example.com/live/stream", Some(Engine::HlsDash), Route::Stream(StreamKind::Detect)),
        ("https://cdn.example.com/x.mpd", Some(Engine::HlsDash), Route::Stream(StreamKind::Dash)),
    ];
    for (text, force, expected) in cases {
        assert_eq!(router::route(&url(text), *force), *expected, "route of {text} / {force:?}");
    }
    assert_eq!(Route::Stream(StreamKind::Detect).engine(), Engine::HlsDash);
    assert_eq!(Route::YtDlp.engine(), Engine::YtDlp);
    assert_eq!(Route::Multipart.engine(), Engine::Multipart);
}

#[test]
fn engine_wire_values_round_trip_and_reject_unknown() {
    for engine in [Engine::Multipart, Engine::HlsDash, Engine::YtDlp] {
        assert_eq!(Engine::parse(engine.as_str()), Some(engine));
    }
    assert_eq!(Engine::HlsDash.as_str(), "hls_dash");
    assert_eq!(Engine::YtDlp.as_str(), "ytdlp");
    for bad in ["", "HLS_DASH", "yt-dlp", "hls", " multipart"] {
        assert_eq!(Engine::parse(bad), None, "{bad:?}");
    }
}

// ---------------------------------------------------------------------------
// Format ids, names and labels
// ---------------------------------------------------------------------------

#[test]
fn safe_format_id_grammar() {
    let long_ok = "a".repeat(48);
    let long_bad = "a".repeat(49);
    for ok in ["137", "137+140", "hls-1080p", "hls-b800k", "audio-mp3", "a.b_c=d-e", long_ok.as_str()] {
        assert!(is_safe_format_id(ok), "{ok:?} should be accepted");
    }
    for bad in [
        "",
        "+",
        "137+",
        "+140",
        "1+2+3",
        "-f",
        "--exec",
        "bv*",
        "best/worst",
        "bv*+ba/b",
        "137,140",
        "1 2",
        "[height<=720]",
        "a;b",
        "a|b",
        "..",
        ".hidden",
        "é",
        long_bad.as_str(),
    ] {
        assert!(!is_safe_format_id(bad), "{bad:?} must be refused");
    }
}

#[test]
fn output_names_follow_selected_format() {
    assert_eq!(output_ext(AUDIO_MP3_ID), "mp3");
    assert_eq!(output_ext("137+140"), "mp4");
    assert_eq!(output_ext("hls-720p"), "mp4");

    assert_eq!(media_file_name("clip", "137").as_deref(), Some("clip.mp4"));
    assert_eq!(media_file_name("clip.MP4", "137").as_deref(), Some("clip.mp4"));
    assert_eq!(media_file_name("clip", AUDIO_MP3_ID).as_deref(), Some("clip.mp3"));
    assert_eq!(media_file_name("clip.mp4", AUDIO_MP3_ID).as_deref(), Some("clip.mp4.mp3"));
    assert_eq!(media_file_name("vidéo", "137"), None);
    assert_eq!(media_file_name("CON", "137"), None);
    assert_eq!(media_file_name(".mp4", "137"), None);
    assert_eq!(media_file_name("a/b", "137"), None);
    assert_eq!(media_file_name("", "137"), None);
}

#[test]
fn sanitize_stem_is_always_a_valid_name() {
    assert_eq!(sanitize_stem("Demo Clip: Part 1/2"), "Demo_Clip_Part_1_2");
    assert_eq!(sanitize_stem("  --hello--  "), "hello");
    assert_eq!(sanitize_stem("CON"), "media_CON");
    assert_eq!(sanitize_stem("日本語"), "media");
    assert_eq!(sanitize_stem(""), "media");
    let long = sanitize_stem(&"x".repeat(500));
    assert!(long.len() <= 96 && !long.is_empty());
    for title in ["a<b>c", "..\\..\\evil", "nul.txt", "Video (Official) [4K]"] {
        let stem = sanitize_stem(title);
        assert!(
            crate::engine::finalize::validate_filename(&stem).is_ok(),
            "{title:?} -> {stem:?} must be a valid file name"
        );
    }
}

#[test]
fn labels_describe_quality_and_streams() {
    assert_eq!(video_label(Some(1080), Some(59.94), true), "1080p60 MP4 (Video + Audio)");
    assert_eq!(video_label(Some(720), Some(30.0), true), "720p MP4 (Video + Audio)");
    assert_eq!(video_label(Some(480), None, false), "480p MP4 (Video only)");
    assert_eq!(video_label(None, None, false), "Best MP4 (Video only)");
    let audio = formats::audio_mp3_option(Some(5));
    assert!(audio.audio_only && audio.expects_audio && !audio.expects_video);
    assert_eq!((audio.format_id.as_str(), audio.ext.as_str()), (AUDIO_MP3_ID, "mp3"));
}

// ---------------------------------------------------------------------------
// yt-dlp -J interpretation
// ---------------------------------------------------------------------------

fn sample_ytdlp_doc() -> serde_json::Value {
    json!({
        "title": "Demo Clip: Part 1/2",
        "duration": 6.0,
        "thumbnail": "https://i.example.com/t.jpg",
        "formats": [
            {"format_id": "sb0", "ext": "mhtml", "protocol": "mhtml", "vcodec": "none", "acodec": "none"},
            {"format_id": "140", "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.2", "tbr": 129.5, "filesize": 100000},
            {"format_id": "251", "ext": "webm", "vcodec": "none", "acodec": "opus", "tbr": 140.0, "filesize": 110000},
            {"format_id": "137", "ext": "mp4", "vcodec": "avc1.640028", "acodec": "none", "height": 1080, "width": 1920, "fps": 30, "tbr": 4000.0, "filesize": 3000000},
            {"format_id": "248", "ext": "webm", "vcodec": "vp9", "acodec": "none", "height": 1080, "width": 1920, "fps": 30, "tbr": 5000.0},
            {"format_id": "299", "ext": "mp4", "vcodec": "avc1.64002a", "acodec": "none", "height": 1080, "width": 1920, "fps": 60, "tbr": 6000.0},
            {"format_id": "18", "ext": "mp4", "vcodec": "avc1.42001E", "acodec": "mp4a.40.2", "height": 360, "width": 640, "fps": 30, "tbr": 500.0, "filesize": 400000},
            {"format_id": "bad id;rm", "ext": "mp4", "vcodec": "avc1", "acodec": "none", "height": 720, "width": 1280},
            {"format_id": "drm1", "ext": "mp4", "vcodec": "avc1", "acodec": "mp4a", "height": 2160, "has_drm": true}
        ]
    })
}

#[test]
fn ytdlp_info_selects_best_per_height_and_pairs_best_audio() {
    let info = ytdlp_info(&sample_ytdlp_doc()).expect("usable document");
    assert_eq!(info.title.as_deref(), Some("Demo Clip: Part 1/2"));
    assert_eq!(info.duration_sec, Some(6.0));
    assert_eq!(info.thumbnail_url.as_deref(), Some("https://i.example.com/t.jpg"));

    let ids: Vec<&str> = info.formats.iter().map(|f| f.format_id.as_str()).collect();
    // 1080: MP4 family beats WebM, then bitrate (299 > 137); video-only is
    // paired with the best M4A audio (140 beats higher-bitrate WebM 251).
    // 360: muxed 18 stays alone. Unsafe ids, storyboards and DRM are dropped.
    assert_eq!(ids, vec!["299+140", "18", AUDIO_MP3_ID]);
    for id in &ids {
        assert!(is_safe_format_id(id));
    }

    let top = &info.formats[0];
    assert_eq!(top.label, "1080p60 MP4 (Video + Audio)");
    assert_eq!(top.resolution.as_deref(), Some("1920x1080"));
    assert_eq!(top.fps, Some(60.0));
    assert_eq!(top.estimated_bytes, None, "video size unknown");
    assert!(top.expects_video && top.expects_audio && !top.audio_only);

    let muxed = &info.formats[1];
    assert_eq!(muxed.label, "360p MP4 (Video + Audio)");
    assert_eq!(muxed.estimated_bytes, Some(400000));

    let audio = &info.formats[2];
    assert!(audio.audio_only && !audio.expects_video);
    assert!(info.formats.len() <= MAX_OPTIONS);
}

#[test]
fn ytdlp_info_pairs_sizes_when_both_known() {
    let doc = json!({
        "formats": [
            {"format_id": "a1", "ext": "m4a", "vcodec": "none", "acodec": "mp4a", "tbr": 128.0, "filesize": 1000},
            {"format_id": "v1", "ext": "mp4", "vcodec": "avc1", "acodec": "none", "height": 720, "width": 1280, "filesize": 9000}
        ]
    });
    let info = ytdlp_info(&doc).expect("usable");
    assert_eq!(info.formats[0].format_id, "v1+a1");
    assert_eq!(info.formats[0].estimated_bytes, Some(10000));
}

#[test]
fn ytdlp_info_single_format_document() {
    let doc = json!({"format_id": "0", "ext": "mp4", "vcodec": "h264", "acodec": "aac", "height": 720, "width": 1280, "title": "x"});
    let info = ytdlp_info(&doc).expect("usable");
    let ids: Vec<&str> = info.formats.iter().map(|f| f.format_id.as_str()).collect();
    assert_eq!(ids, vec!["0", AUDIO_MP3_ID]);
}

#[test]
fn ytdlp_info_typed_refusals() {
    assert_eq!(ytdlp_info(&json!([])), Err(MediaError::InvalidManifest));
    assert_eq!(
        ytdlp_info(&json!({"_type": "playlist", "entries": []})),
        Err(MediaError::PlaylistNotSupported)
    );
    assert_eq!(ytdlp_info(&json!({"_type": "multi_video"})), Err(MediaError::PlaylistNotSupported));
    assert_eq!(ytdlp_info(&json!({"_type": "url", "url": "x"})), Err(MediaError::ProbeRejected));
    assert_eq!(
        ytdlp_info(&json!({"is_live": true, "formats": [{"format_id": "1", "height": 720}]})),
        Err(MediaError::LiveNotSupported)
    );
    assert_eq!(
        ytdlp_info(&json!({"live_status": "is_live", "formats": []})),
        Err(MediaError::LiveNotSupported)
    );
    assert_eq!(
        ytdlp_info(&json!({"formats": [{"format_id": "1", "height": 720, "has_drm": true}]})),
        Err(MediaError::DrmNotSupported)
    );
    assert_eq!(ytdlp_info(&json!({"formats": []})), Err(MediaError::NoFormats));
    assert_eq!(
        ytdlp_info(&json!({"formats": [{"format_id": "--exec", "height": 720}]})),
        Err(MediaError::NoFormats)
    );
}

#[test]
fn ytdlp_info_rejects_non_https_thumbnails_and_controls_in_title() {
    let doc = json!({
        "title": "a\u{0007}b\nc",
        "thumbnail": "http://i.example.com/t.jpg",
        "formats": [{"format_id": "18", "ext": "mp4", "vcodec": "avc1", "acodec": "mp4a", "height": 360}]
    });
    let info = ytdlp_info(&doc).expect("usable");
    assert_eq!(info.title.as_deref(), Some("abc"));
    assert_eq!(info.thumbnail_url, None);
}

// ---------------------------------------------------------------------------
// HLS parsing and planning
// ---------------------------------------------------------------------------

const MASTER: &str = "\u{feff}#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"English\",DEFAULT=YES,URI=\"audio/en.m3u8\"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"Commentary\",DEFAULT=NO,URI=\"audio/cm.m3u8\"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"English\",URI=\"subs/en.m3u8\"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS=\"avc1.4d401e\",AUDIO=\"aud\"
v360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,FRAME-RATE=59.940,CODECS=\"avc1.640028,mp4a.40.2\"
v1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,FRAME-RATE=59.940,CODECS=\"avc1.640028,mp4a.40.2\"
https://cdn2.example.com/v1080lo/index.m3u8
";

const MEDIA: &str = "#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-KEY:METHOD=AES-128,URI=\"https://keys.example.com/k1\",KEYFORMAT=\"identity\"
#EXTINF:2.0,
seg0.ts
#EXTINF:2.0,
seg1.ts
#EXTINF:2.002,title
seg2.ts
#EXT-X-ENDLIST
";

fn master_base() -> Url {
    url("https://cdn.example.com/show/master.m3u8?sig=1")
}

#[test]
fn attribute_lists_keep_quoted_commas() {
    let attrs = hls::parse_attributes("BANDWIDTH=1,CODECS=\"a, b\",RESOLUTION=2x3,FLAG");
    assert_eq!(
        attrs,
        vec![
            ("BANDWIDTH".to_owned(), "1".to_owned()),
            ("CODECS".to_owned(), "a, b".to_owned()),
            ("RESOLUTION".to_owned(), "2x3".to_owned()),
            ("FLAG".to_owned(), String::new()),
        ]
    );
}

#[test]
fn master_playlist_variants_and_renditions_resolve_against_base() {
    let Playlist::Master { variants, audio } = hls::parse(MASTER, &master_base()).expect("master") else {
        panic!("expected a master playlist");
    };
    assert_eq!(variants.len(), 3);
    assert_eq!(variants[0].uri.as_str(), "https://cdn.example.com/show/v360/index.m3u8");
    assert_eq!(variants[0].height, Some(360));
    assert_eq!(variants[0].audio_group.as_deref(), Some("aud"));
    assert!(!variants[0].codecs_have_audio());
    assert!(variants[1].codecs_have_audio());
    assert_eq!(variants[1].fps, Some(59.94));
    assert_eq!(variants[2].uri.as_str(), "https://cdn2.example.com/v1080lo/index.m3u8");
    // Subtitles are not audio renditions.
    assert_eq!(audio.len(), 2);
    assert!(audio[0].default && !audio[1].default);
    assert_eq!(
        audio[0].uri.as_ref().map(Url::as_str),
        Some("https://cdn.example.com/show/audio/en.m3u8")
    );
}

#[test]
fn master_formats_dedupe_by_quality_and_estimate_sizes() {
    let Playlist::Master { variants, audio } = hls::parse(MASTER, &master_base()).unwrap() else {
        panic!("master");
    };
    let options = hls::master_formats(&variants, &audio, Some(10.0));
    let ids: Vec<&str> = options.iter().map(|f| f.format_id.as_str()).collect();
    assert_eq!(ids, vec!["hls-1080p", "hls-360p", AUDIO_MP3_ID]);
    assert_eq!(options[0].label, "1080p60 MP4 (Video + Audio)");
    assert_eq!(options[0].estimated_bytes, Some(6_250_000), "highest-bandwidth duplicate wins");
    assert_eq!(options[1].label, "360p MP4 (Video + Audio)", "audio via rendition group");
    assert_eq!(options[1].estimated_bytes, Some(1_000_000));
    assert!(options[2].audio_only);
    for option in &options {
        assert!(is_safe_format_id(&option.format_id));
    }
    let no_duration = hls::master_formats(&variants, &audio, None);
    assert!(no_duration.iter().all(|f| f.estimated_bytes.is_none()));
}

#[test]
fn master_plan_resolves_variant_and_separate_audio() {
    let base = master_base();
    let playlist = hls::parse(MASTER, &base).unwrap();

    let low = hls::plan(&playlist, &base, "hls-360p").expect("360p offered");
    assert_eq!(low.primary.as_str(), "https://cdn.example.com/show/v360/index.m3u8");
    assert_eq!(
        low.audio.as_ref().map(Url::as_str),
        Some("https://cdn.example.com/show/audio/en.m3u8"),
        "DEFAULT=YES rendition"
    );
    assert!(low.expects_video && low.expects_audio && !low.audio_only);

    let high = hls::plan(&playlist, &base, "hls-1080p").expect("1080p offered");
    assert_eq!(high.primary.as_str(), "https://cdn.example.com/show/v1080/index.m3u8");
    assert_eq!(high.audio, None);
    assert!(high.expects_audio);

    let mp3 = hls::plan(&playlist, &base, AUDIO_MP3_ID).expect("mp3 offered");
    assert_eq!(mp3.primary.as_str(), "https://cdn.example.com/show/audio/en.m3u8");
    assert!(mp3.audio_only && !mp3.expects_video && mp3.audio.is_none());

    for missing in ["hls-720p", SOURCE_ID, "137"] {
        assert_eq!(hls::plan(&playlist, &base, missing), Err(MediaError::FormatUnavailable));
    }
}

#[test]
fn media_playlist_duration_formats_and_plan() {
    let base = url("https://cdn.example.com/show/clip.m3u8");
    let playlist = hls::parse(MEDIA, &base).expect("media playlist");
    let Playlist::Media { duration_sec } = playlist else {
        panic!("expected media playlist");
    };
    assert!((duration_sec - 6.002).abs() < 1e-9);

    let ids: Vec<String> = hls::media_formats().into_iter().map(|f| f.format_id).collect();
    assert_eq!(ids, vec![SOURCE_ID.to_owned(), AUDIO_MP3_ID.to_owned()]);

    let source = hls::plan(&playlist, &base, SOURCE_ID).unwrap();
    assert_eq!(
        source,
        HlsPlan {
            primary: base.clone(),
            audio: None,
            expects_video: true,
            expects_audio: false,
            audio_only: false,
        }
    );
    let mp3 = hls::plan(&playlist, &base, AUDIO_MP3_ID).unwrap();
    assert!(mp3.audio_only && mp3.primary == base);
    assert_eq!(hls::plan(&playlist, &base, "hls-720p"), Err(MediaError::FormatUnavailable));
}

#[test]
fn hls_drm_and_live_are_refused() {
    let base = url("https://cdn.example.com/a/index.m3u8");
    let with_key = |key: &str| format!("#EXTM3U\n#EXT-X-TARGETDURATION:2\n{key}\n#EXTINF:2,\ns.ts\n#EXT-X-ENDLIST\n");
    for key in [
        "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://k\"",
        "#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI=\"https://k\"",
        "#EXT-X-KEY:METHOD=AES-128,URI=\"https://k\",KEYFORMAT=\"com.apple.streamingkeydelivery\"",
        "#EXT-X-KEY:METHOD=AES-128,URI=\"https://k\",KEYFORMAT=\"urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed\"",
        "#EXT-X-KEY:METHOD=ISO-23001-7,URI=\"https://k\"",
    ] {
        assert_eq!(hls::parse(&with_key(key), &base), Err(MediaError::DrmNotSupported), "{key}");
    }
    for key in ["#EXT-X-KEY:METHOD=NONE", "#EXT-X-KEY:METHOD=AES-128,URI=\"k.bin\""] {
        assert!(hls::parse(&with_key(key), &base).is_ok(), "{key} is standard, not DRM");
    }
    let session = "#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI=\"skd://k\"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n";
    assert_eq!(hls::parse(session, &base), Err(MediaError::DrmNotSupported));

    let live = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\ns.ts\n";
    assert_eq!(hls::parse(live, &base), Err(MediaError::LiveNotSupported));
}

#[test]
fn hls_malformed_or_unsafe_manifests_are_refused() {
    let base = url("https://cdn.example.com/a/index.m3u8");
    assert_eq!(hls::parse("<html>", &base), Err(MediaError::ProbeRejected));
    assert_eq!(hls::parse("", &base), Err(MediaError::ProbeRejected));
    assert_eq!(hls::parse("#EXTM3U\n", &base), Err(MediaError::NoFormats));
    assert_eq!(hls::parse("#EXTM3U\nv.m3u8\n", &base), Err(MediaError::InvalidManifest));
    for uri in [
        "file:///C:/Windows/win.ini",
        "https://user:pw@evil.example/v.m3u8",
        "data:application/vnd.apple.mpegurl,#EXTM3U",
        "ftp://cdn.example.com/v.m3u8",
    ] {
        let doc = format!("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n{uri}\n");
        assert_eq!(hls::parse(&doc, &base), Err(MediaError::InvalidManifest), "{uri}");
    }
    let no_bandwidth = "#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1x1\nv.m3u8\n";
    assert_eq!(hls::parse(no_bandwidth, &base), Err(MediaError::InvalidManifest));
    let bad_duration = "#EXTM3U\n#EXTINF:abc,\ns.ts\n#EXT-X-ENDLIST\n";
    assert_eq!(hls::parse(bad_duration, &base), Err(MediaError::InvalidManifest));
    let negative = "#EXTM3U\n#EXTINF:-1,\ns.ts\n#EXT-X-ENDLIST\n";
    assert_eq!(hls::parse(negative, &base), Err(MediaError::InvalidManifest));

    let mut many = String::from("#EXTM3U\n");
    for i in 0..=hls::MAX_VARIANTS {
        many.push_str(&format!("#EXT-X-STREAM-INF:BANDWIDTH={}\nv{i}.m3u8\n", 1000 + i));
    }
    assert_eq!(hls::parse(&many, &base), Err(MediaError::InvalidManifest));
}

// ---------------------------------------------------------------------------
// FFmpeg argument vectors and parsers
// ---------------------------------------------------------------------------

fn plan_with_audio() -> HlsPlan {
    HlsPlan {
        primary: url("https://cdn.example.com/v/index.m3u8"),
        audio: Some(url("https://cdn.example.com/a/index.m3u8")),
        expects_video: true,
        expects_audio: true,
        audio_only: false,
    }
}

#[test]
fn ffmpeg_download_args_whitelist_every_network_input() {
    let out = Path::new(r"C:\stage\download.ts");
    let args = strings(&ffmpeg::hls_download_args(&plan_with_audio(), out));
    let inputs: Vec<usize> = args.iter().enumerate().filter(|(_, a)| *a == "-i").map(|(i, _)| i).collect();
    assert_eq!(inputs.len(), 2);
    for &i in &inputs {
        // `-protocol_whitelist <list> -rw_timeout <us> -i <url>`
        assert_eq!(args[i - 4], "-protocol_whitelist");
        assert_eq!(args[i - 3], PROTOCOL_WHITELIST);
        assert!(args[i + 1].starts_with("https://"));
    }
    assert!(!PROTOCOL_WHITELIST.split(',').any(|p| matches!(p, "file" | "data" | "concat" | "subfile" | "pipe")));
    let joined = args.join(" ");
    assert!(joined.contains("-map 0:v:0 -map 1:a:0"));
    assert!(joined.contains("-c copy -f mpegts"));
    assert!(!args.iter().any(|a| a == "-y"), "never overwrite");
    assert_eq!(args.last().map(String::as_str), Some(r"C:\stage\download.ts"));
    assert_eq!(args[0], "-hide_banner");
    assert!(args.iter().any(|a| a == "-nostdin"));
}

#[test]
fn ffmpeg_download_args_stream_maps_by_plan() {
    let out = Path::new("out.ts");
    let mut plan = plan_with_audio();
    plan.audio = None;
    assert!(strings(&ffmpeg::hls_download_args(&plan, out)).join(" ").contains("-map 0:v:0 -map 0:a:0 "));
    plan.expects_audio = false;
    assert!(strings(&ffmpeg::hls_download_args(&plan, out)).join(" ").contains("-map 0:v:0 -map 0:a:0? "));
    plan.audio_only = true;
    let audio = strings(&ffmpeg::hls_download_args(&plan, out)).join(" ");
    assert!(audio.contains("-map 0:a:0 ") && !audio.contains("0:v:0"));
}

#[test]
fn ffmpeg_finalize_and_verify_args() {
    let input = Path::new(r"C:\stage\download.ts");
    let out = Path::new(r"C:\stage\media.mp4");
    let mp4 = strings(&ffmpeg::finalize_args(input, out, false)).join(" ");
    assert!(mp4.contains("-c copy -movflags +faststart -f mp4"));
    let mp3 = strings(&ffmpeg::finalize_args(input, Path::new("m.mp3"), true)).join(" ");
    assert!(mp3.contains("-vn -c:a libmp3lame -q:a 2 -f mp3"));
    assert!(!mp3.contains(" -y"));
    let verify = strings(&ffmpeg::verify_args(out));
    assert!(verify.iter().any(|a| a == "-xerror"));
    assert_eq!(verify[verify.len() - 3..].to_vec(), vec!["-f", "null", "-"]);
    assert_eq!(verify.iter().filter(|a| a.as_str() == "-i").count(), 1);
}

#[test]
fn ffmpeg_version_progress_and_stream_parsers() {
    assert_eq!(
        ffmpeg::parse_version("ffmpeg version 7.1-full_build-www.gyan.dev Copyright (c) 2000\n").as_deref(),
        Some("7.1-full_build-www.gyan.dev")
    );
    assert_eq!(ffmpeg::parse_version("not ffmpeg"), None);

    let mut progress = ffmpeg::Progress::default();
    for line in ["total_size=1024", "out_time_us=2000000", "bogus", "progress=continue"] {
        progress.apply(line);
    }
    assert_eq!(progress.total_size, Some(1024));
    assert_eq!(progress.out_time_us, Some(2_000_000));
    assert!(!progress.ended);
    progress.apply("out_time_ms=3000000");
    progress.apply("progress=end");
    assert_eq!(progress.out_time_us, Some(3_000_000));
    assert!(progress.ended);

    let stderr = "Input #0, mpegts, from 'C:\\x\\download.ts':
  Duration: 00:00:06.02, start: 1.400000, bitrate: 600 kb/s
  Program 1
    Stream #0:0[0x100]: Video: h264 (High) ([27][0][0][0] / 0x001B), yuv420p(progressive), 1280x720 [SAR 1:1 DAR 16:9], 30 fps, 30 tbr, 90k tbn
    Stream #0:1[0x101](und): Audio: aac (LC) ([15][0][0][0] / 0x000F), 48000 Hz, stereo, fltp, 130 kb/s
Output #0, null, to 'pipe:':
    Stream #0:0: Video: mpeg4, yuv420p, 320x240
";
    let summary = ffmpeg::parse_streams(stderr);
    assert_eq!(summary.video_codec.as_deref(), Some("h264"));
    assert_eq!(summary.resolution, Some((1280, 720)));
    assert_eq!(summary.audio_codec.as_deref(), Some("aac"));
    assert!((summary.duration_sec.unwrap() - 6.02).abs() < 1e-9);

    let audio_only = "Input #0, mp3, from 'm.mp3':\n  Duration: 00:00:06.00, bitrate: 192 kb/s\n  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 190 kb/s\n";
    let summary = ffmpeg::parse_streams(audio_only);
    assert_eq!(summary.video_codec, None);
    assert_eq!(summary.audio_codec.as_deref(), Some("mp3"));
}

// ---------------------------------------------------------------------------
// yt-dlp argument vectors and parsers
// ---------------------------------------------------------------------------

#[test]
fn ytdlp_download_args_are_fixed_and_url_is_last_after_double_dash() {
    let target = url("https://www.youtube.com/watch?v=abc&list=PL1");
    let stage_dir = Path::new(r"C:\dl\.velocitydm-m-x");
    let ffmpeg_path = Path::new(r"C:\app\bin\ffmpeg.exe");
    let cache = Path::new(r"C:\data\cache\yt-dlp");
    let args = strings(&ytdlp::download_args(&target, "299+140", stage_dir, ffmpeg_path, cache, false));

    let n = args.len();
    assert_eq!(args[n - 2], "--");
    assert_eq!(args[n - 1], target.as_str());
    let f = args.iter().position(|a| a == "-f").expect("-f present");
    assert_eq!(args[f + 1], "299+140");
    assert_eq!(args.iter().filter(|a| a.as_str() == "299+140").count(), 1);
    for required in ["--ignore-config", "--no-playlist", "--newline", "--remux-video", "--ffmpeg-location"] {
        assert!(args.iter().any(|a| a == required), "{required}");
    }
    for forbidden in ["--cookies", "--cookies-from-browser", "--add-header", "--exec", "--referer", "-y", "--force-generic-extractor"] {
        assert!(!args.iter().any(|a| a == forbidden), "{forbidden}");
    }
    let o = args.iter().position(|a| a == "-o").unwrap();
    assert_eq!(
        args[o + 1],
        stage_dir.join("media.%(ext)s").to_string_lossy(),
        "output stays inside the stage"
    );
}

#[test]
fn ytdlp_audio_preset_and_generic_dash() {
    let target = url("https://cdn.example.com/v/manifest.mpd");
    let args = strings(&ytdlp::download_args(
        &target,
        AUDIO_MP3_ID,
        Path::new("s"),
        Path::new("f.exe"),
        Path::new("c"),
        true,
    ));
    let joined = args.join(" ");
    assert!(joined.contains("-f bestaudio/best -x --audio-format mp3 --audio-quality 0"));
    assert!(!args.iter().any(|a| a == AUDIO_MP3_ID), "preset id never reaches yt-dlp");
    assert!(args.iter().any(|a| a == "--force-generic-extractor"));

    let probe = strings(&ytdlp::probe_args(&target, Path::new("f.exe"), Path::new("c"), false));
    let n = probe.len();
    assert_eq!((probe[n - 2].as_str(), probe[n - 1].as_str()), ("--", target.as_str()));
    assert!(probe.iter().any(|a| a == "--dump-single-json"));
    assert!(probe.iter().any(|a| a == "--skip-download"));
}

#[test]
fn ytdlp_version_and_progress_parsers() {
    assert_eq!(ytdlp::parse_version("2025.10.22\n").as_deref(), Some("2025.10.22"));
    assert_eq!(ytdlp::parse_version("Python 3.12\n"), None);
    assert_eq!(ytdlp::parse_version(""), None);

    let line = ytdlp::parse_progress("vdm-progress 1024 2048 NA 3.5").expect("progress line");
    assert_eq!((line.downloaded, line.total, line.eta_sec), (Some(1024), Some(2048), Some(3.5)));
    let estimate = ytdlp::parse_progress("  vdm-progress 10 NA 5000 NA").unwrap();
    assert_eq!((estimate.total, estimate.eta_sec), (Some(5000), None));
    assert_eq!(ytdlp::parse_progress("[download] 10%"), None);

    assert!(ytdlp::is_postprocess_line("[Merger] Merging formats into \"x.mp4\""));
    assert!(ytdlp::is_postprocess_line("  [ExtractAudio] Destination: x.mp3"));
    assert!(!ytdlp::is_postprocess_line("[download] Destination: x"));
}

#[test]
fn ytdlp_progress_tracker_sums_video_then_audio() {
    let mut tracker = ytdlp::ProgressTracker::default();
    let p = |d: u64, t: Option<u64>| ytdlp::ProgressLine {
        downloaded: Some(d),
        total: t,
        eta_sec: None,
    };
    assert_eq!(tracker.apply(p(100, Some(1000))), (100, Some(1000)));
    assert_eq!(tracker.apply(p(1000, Some(1000))), (1000, Some(1000)));
    // Second file (audio) restarts at a lower count.
    assert_eq!(tracker.apply(p(10, Some(200))), (1010, Some(1200)));
    assert_eq!(tracker.apply(p(200, None)), (1200, Some(1200)));
}

// ---------------------------------------------------------------------------
// Process runner (no spawn)
// ---------------------------------------------------------------------------

#[test]
fn process_lines_split_on_any_newline_across_chunks() {
    let lines = process::split_lines_for_test(&[b"ab", b"c\r\nde", b"\n", b"\r\rf"]);
    assert_eq!(lines, vec!["abc", "de", "f"]);
}

#[test]
fn process_command_has_cleared_environment_and_app_owned_dirs() {
    let work = PathBuf::from(r"C:\VelocityDMData\run\x");
    let inv = Invocation {
        program: PathBuf::from(r"C:\Program Files\VelocityDM\bin\ffmpeg.exe"),
        args: vec![OsString::from("-version")],
        work_dir: work.clone(),
    };
    let cmd = process::command(&inv);
    assert_eq!(cmd.get_program(), inv.program.as_os_str());
    assert_eq!(cmd.get_current_dir(), Some(work.as_path()));
    let envs: Vec<(String, Option<String>)> = cmd
        .get_envs()
        .map(|(k, v)| (k.to_string_lossy().to_ascii_uppercase(), v.map(|v| v.to_string_lossy().into_owned())))
        .collect();
    let get = |key: &str| envs.iter().find(|(k, _)| k == key).and_then(|(_, v)| v.clone());
    assert_eq!(get("TEMP").as_deref(), Some(work.to_string_lossy().as_ref()));
    assert_eq!(get("TMP").as_deref(), Some(work.to_string_lossy().as_ref()));
    for leaked in ["PATH", "APPDATA", "USERPROFILE", "LOCALAPPDATA", "HOME"] {
        assert!(get(leaked).is_none(), "{leaked} must not reach a sidecar");
    }
}

// ---------------------------------------------------------------------------
// Sidecar policy
// ---------------------------------------------------------------------------

#[test]
fn managed_record_round_trip_and_rejects_malformed() {
    let record = ManagedRecord {
        sha256: "ab".repeat(32),
        version: "2025.10.22".to_owned(),
    };
    assert_eq!(sidecar::parse_record(&sidecar::format_record(&record)), Some(record));
    assert_eq!(
        sidecar::parse_record(&format!("sha256:{}\n2025.01.01\n", "AB".repeat(32))).map(|r| r.sha256),
        Some("ab".repeat(32))
    );
    for bad in [
        String::new(),
        format!("{}\n2025.01.01\n", "ab".repeat(32)),
        format!("sha256:{}\n2025.01.01\n", "ab".repeat(31)),
        format!("sha256:{}\n2025.01.01\n", "zz".repeat(32)),
        format!("sha256:{}\n\n", "ab".repeat(32)),
        format!("sha256:{}\nv1; rm\n", "ab".repeat(32)),
    ] {
        assert_eq!(sidecar::parse_record(&bad), None, "{bad:?}");
    }
}

#[test]
fn sidecar_location_policy_refuses_relative_parent_missing_and_temp() {
    let temp = TempDir::new("sidecar");
    assert_eq!(sidecar::check_location(Path::new(r"bin\ffmpeg.exe")), Err(SidecarError::NotAbsolute));
    let dotted = temp.root.join("..").join("ffmpeg.exe");
    assert_eq!(sidecar::check_location(&dotted), Err(SidecarError::NotAbsolute));
    assert_eq!(sidecar::check_location(&temp.root.join("absent.exe")), Err(SidecarError::Missing));
    assert_eq!(sidecar::check_location(&temp.sub("dir.exe")), Err(SidecarError::NotRegularFile));

    // A well-formed PE-looking file is still refused inside %TEMP%.
    let exe = temp.root.join("ffmpeg.exe");
    let mut bytes = vec![0u8; 70 * 1024];
    bytes[..2].copy_from_slice(b"MZ");
    fs::write(&exe, &bytes).unwrap();
    assert!(sidecar::is_under_temp(&exe));
    assert_eq!(sidecar::check_location(&exe), Err(SidecarError::UnderTemp));
    assert_eq!(sidecar::verify(&exe, None, &VerifyCache::default()).err(), Some(SidecarError::UnderTemp));
}

#[test]
fn sidecar_resolve_never_uses_unverifiable_managed_copy_or_path() {
    let temp = TempDir::new("resolve");
    let managed = temp.sub("bin");
    // A managed copy with a matching record, but under %TEMP%: refused, and
    // with no bundled directory there is nothing else to run.
    let mut bytes = vec![0u8; 70 * 1024];
    bytes[..2].copy_from_slice(b"MZ");
    fs::write(managed.join(Tool::YtDlp.file_name()), &bytes).unwrap();
    let record = ManagedRecord {
        sha256: super::updater::sha256_hex(&bytes),
        version: "2025.01.01".to_owned(),
    };
    fs::write(sidecar::record_path(&managed), sidecar::format_record(&record)).unwrap();
    assert_eq!(sidecar::read_record(&managed), Some(record));

    let dirs = ToolDirs {
        ytdlp_bundled: None,
        ffmpeg_bundled: None,
        managed,
    };
    let cache = VerifyCache::default();
    assert_eq!(sidecar::resolve(Tool::YtDlp, &dirs, &cache).err(), Some(SidecarError::Missing));
    assert_eq!(sidecar::resolve(Tool::Ffmpeg, &dirs, &cache).err(), Some(SidecarError::Missing));
    assert_eq!(Tool::YtDlp.file_name(), "yt-dlp.exe");
    assert_eq!(Tool::Ffmpeg.file_name(), "ffmpeg.exe");
}

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

#[test]
fn media_stage_is_private_sibling_and_removed_cleanly() {
    let temp = TempDir::new("stage");
    let save = temp.sub("downloads");
    let dir = stage::create_stage(&save, "qa1").expect("stage");
    assert_eq!(dir.parent(), Some(save.as_path()));
    assert_eq!(dir.file_name().and_then(|n| n.to_str()), Some(".velocitydm-m-qa1"));
    fs::write(dir.join("download.ts"), b"x").unwrap();
    fs::write(dir.join("media.mp4"), b"y").unwrap();

    // Re-creating starts from an empty stage.
    let again = stage::create_stage(&save, "qa1").unwrap();
    assert_eq!(fs::read_dir(&again).unwrap().count(), 0);
    fs::write(again.join("media.mp4"), b"y").unwrap();
    stage::remove_stage(&save, "qa1").unwrap();
    assert!(!again.exists());
    stage::remove_stage(&save, "qa1").expect("missing stage is fine");

    // (`stage_dir` prefixes `m-`, so a leading dash in `id` is still valid.)
    for bad in ["", "../x", "A", "a.b", "a-", "a\\b", "a b"] {
        assert!(stage::stage_dir(&save, bad).is_err(), "{bad:?}");
    }

    let runs = temp.root.join("run");
    let work = stage::create_work_dir(&runs, "probe-1").unwrap();
    fs::create_dir_all(work.join("_MEI1")).unwrap();
    fs::write(work.join("_MEI1").join("python.dll"), b"z").unwrap();
    stage::remove_work_dir(&work);
    assert!(!work.exists());
    assert!(stage::create_work_dir(&runs, "../escape").is_err());
}

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------

#[test]
fn media_error_codes_are_unique_fixed_identifiers() {
    let all = [
        MediaError::ToolsUnavailable,
        MediaError::YtDlpUnavailable,
        MediaError::FfmpegUnavailable,
        MediaError::ToolBusy,
        MediaError::ProbeFailed,
        MediaError::ProbeRejected,
        MediaError::InvalidManifest,
        MediaError::DrmNotSupported,
        MediaError::LiveNotSupported,
        MediaError::PlaylistNotSupported,
        MediaError::NoFormats,
        MediaError::FormatRequired,
        MediaError::FormatNotOffered,
        MediaError::FormatUnavailable,
        MediaError::ToolFailed,
        MediaError::TimedOut,
        MediaError::OutputInvalid,
        MediaError::NoAudioStream,
        MediaError::NoVideoStream,
        MediaError::DiskError,
        MediaError::PublishFailed,
        MediaError::Cancelled,
    ];
    let mut codes: Vec<&str> = all.iter().map(|e| e.code()).collect();
    for code in &codes {
        assert!(!code.is_empty() && code.bytes().all(|b| b.is_ascii_alphanumeric()), "{code}");
    }
    codes.sort_unstable();
    codes.dedup();
    assert_eq!(codes.len(), all.len(), "codes must be unique");
}
