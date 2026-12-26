//! DB-01 store tests against a fresh temporary database file per test.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use super::{DownloadRow, SegmentRow, SegmentState, Store};

static SEQ: AtomicU64 = AtomicU64::new(0);

struct TempDb {
    dir: PathBuf,
}

impl TempDb {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "velocitydm-db-test-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("create temp db dir");
        Self { dir }
    }

    fn open(&self) -> Store {
        Store::open(&self.dir.join("test.sqlite3")).expect("open store")
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn row(id: &str, status: &str, resumable: bool) -> DownloadRow {
    DownloadRow {
        id: id.to_owned(),
        url: "http://127.0.0.1:9/file.bin".to_owned(),
        page_url: None,
        file_name: "file.bin".to_owned(),
        save_dir: "C:\\synthetic".to_owned(),
        category: "general".to_owned(),
        engine_kind: "multipart".to_owned(),
        status: status.to_owned(),
        total_bytes: Some(4 << 20),
        downloaded_bytes: 0,
        resumable,
        max_connections: 8,
        speed_limit_bps: 0,
        queue_id: "main".to_owned(),
        expected_checksum: None,
        computed_checksum: None,
        etag: Some("\"v1\"".to_owned()),
        error_message: None,
        created_at: 1_700_000_000_000,
        completed_at: None,
    }
}

fn two_segments() -> Vec<SegmentRow> {
    vec![
        SegmentRow::fresh(0, 0, (2 << 20) - 1),
        SegmentRow::fresh(1, 2 << 20, (4 << 20) - 1),
    ]
}

#[test]
fn db01_store_applies_frozen_schema_with_main_queue() {
    let tmp = TempDb::new();
    let store = tmp.open();
    assert_eq!(store.queue_max_concurrent("main").unwrap(), Some(3));
    assert_eq!(store.queue_max_concurrent("missing").unwrap(), None);
    // Re-opening is idempotent (CREATE IF NOT EXISTS / INSERT OR IGNORE).
    drop(store);
    let again = tmp.open();
    assert_eq!(again.queue_max_concurrent("main").unwrap(), Some(3));
}

#[test]
fn db01_insert_roundtrip_and_progress_upsert() {
    let tmp = TempDb::new();
    let store = tmp.open();
    store.insert_download(&row("a", "queued", true), &two_segments()).unwrap();
    let got = store.get_download("a").unwrap().expect("row");
    assert_eq!(got, row("a", "queued", true));
    assert_eq!(store.segments("a").unwrap(), two_segments());

    // A split: segment 1 shrinks, segment 2 appears, both in one transaction.
    let progressed = vec![
        SegmentRow { current: 1 << 20, state: SegmentState::Active, ..two_segments()[0] },
        SegmentRow { current: 3 << 20, end: (3 << 20) + 5, ..two_segments()[1] },
        SegmentRow::fresh(2, (3 << 20) + 6, (4 << 20) - 1),
    ];
    store.save_progress("a", &progressed, 12345).unwrap();
    assert_eq!(store.segments("a").unwrap(), progressed);
    assert_eq!(store.get_download("a").unwrap().unwrap().downloaded_bytes, 12345);
}

#[test]
fn db01_pause_and_resume_use_reviewed_statements() {
    let tmp = TempDb::new();
    let store = tmp.open();
    store.insert_download(&row("p", "downloading", true), &two_segments()).unwrap();
    store.insert_download(&row("n", "paused", false), &two_segments()).unwrap();

    assert!(store.pause_transition("p").unwrap());
    assert!(!store.pause_transition("p").unwrap(), "compare-and-set");
    assert_eq!(store.get_download("p").unwrap().unwrap().status, "paused");
    assert!(store.resume_transition("p").unwrap());
    assert_eq!(store.get_download("p").unwrap().unwrap().status, "queued");
    assert!(!store.resume_transition("n").unwrap(), "non-resumable stays paused");
    // Offsets untouched by both transitions.
    assert_eq!(store.segments("p").unwrap(), two_segments());
}

#[test]
fn db01_recovery_pauses_resumable_and_fails_the_rest() {
    let tmp = TempDb::new();
    let store = tmp.open();
    let mut active = two_segments();
    active[0].state = SegmentState::Active;
    store.insert_download(&row("r", "downloading", true), &active).unwrap();
    store.insert_download(&row("v", "verifying", true), &two_segments()).unwrap();
    store.insert_download(&row("s", "downloading", false), &two_segments()).unwrap();
    store.insert_download(&row("q", "queued", true), &two_segments()).unwrap();
    store.recover_interrupted().unwrap();
    let status = |id: &str| store.get_download(id).unwrap().unwrap().status;
    assert_eq!(status("r"), "paused");
    assert_eq!(status("v"), "paused");
    assert_eq!(status("s"), "failed");
    assert_eq!(status("q"), "queued");
    assert!(store.segments("r").unwrap().iter().all(|s| s.state == SegmentState::Idle));
}

#[test]
fn db01_delete_cascades_segments_and_settings_roundtrip() {
    let tmp = TempDb::new();
    let store = tmp.open();
    store.insert_download(&row("d", "paused", true), &two_segments()).unwrap();
    assert!(store.delete_download("d").unwrap());
    assert!(store.get_download("d").unwrap().is_none());
    assert!(store.segments("d").unwrap().is_empty());
    assert_eq!(store.setting("k").unwrap(), None);
    store.set_setting("k", "1").unwrap();
    store.set_setting("k", "2").unwrap();
    assert_eq!(store.setting("k").unwrap().as_deref(), Some("2"));
}
