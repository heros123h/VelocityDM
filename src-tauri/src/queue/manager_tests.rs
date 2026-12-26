//! Download manager regression tests (Milestone A) against the synthetic
//! loopback server. Every test owns a fresh temp test-data directory
//! (`data/` for SQLite, `downloads/` for payloads) and removes it afterwards.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::Url;

use super::manager::{
    DownloadManager, DownloadSnapshot, EventSink, ManagerConfig, ManagerError, NewDownload,
};
use super::test_server::{expected_sha256, Request, TestServer};
use crate::db::{SegmentRow, Store};
use crate::engine::checksum::{hash_file, ChecksumAlgo, ExpectedChecksum};
use crate::engine::staging::StagedPart;

const MIB: u64 = 1024 * 1024;
const ETAG: &str = "\"vdm-a-1\"";

pub(crate) struct TestDir {
    pub root: PathBuf,
    pub data: PathBuf,
    pub downloads: PathBuf,
}

impl TestDir {
    pub(crate) fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!(
            "velocitydm-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        let data = root.join("data");
        let downloads = root.join("downloads");
        fs::create_dir_all(&data).expect("create test data dir");
        fs::create_dir_all(&downloads).expect("create test downloads dir");
        Self {
            root,
            data,
            downloads,
        }
    }

    pub(crate) fn db(&self) -> PathBuf {
        self.data.join("velocitydm.sqlite3")
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[derive(Default)]
struct RecordingSink {
    states: Mutex<Vec<(String, String)>>,
    ticks: AtomicUsize,
}

impl EventSink for RecordingSink {
    fn state_changed(&self, snapshot: DownloadSnapshot) {
        self.states
            .lock()
            .unwrap()
            .push((snapshot.row.id.clone(), snapshot.row.status.clone()));
    }

    fn tick(&self, snapshots: Vec<DownloadSnapshot>) {
        if !snapshots.is_empty() {
            self.ticks.fetch_add(1, Ordering::SeqCst);
        }
    }
}

fn config() -> ManagerConfig {
    ManagerConfig {
        tick_interval: Duration::from_millis(100),
        ..ManagerConfig::default()
    }
}

fn open(dir: &TestDir) -> (DownloadManager, Arc<RecordingSink>) {
    let sink = Arc::new(RecordingSink::default());
    let manager = DownloadManager::open(&dir.db(), sink.clone(), config()).expect("open manager");
    (manager, sink)
}

fn request(server: &TestServer, dir: &TestDir, name: &str, connections: u32) -> NewDownload {
    NewDownload {
        url: Url::parse(&server.url(&format!("/{name}"))).unwrap(),
        page_url: None,
        file_name: name.to_owned(),
        save_dir: dir.downloads.clone(),
        category: "general".to_owned(),
        max_connections: Some(connections),
        queue_id: None,
        expected_checksum: None,
        start_immediately: true,
    }
}

fn block<F: std::future::Future>(future: F) -> F::Output {
    tauri::async_runtime::block_on(future)
}

pub(crate) fn wait_until(timeout: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    done()
}

fn status(manager: &DownloadManager, id: &str) -> String {
    manager.get(id).map(|s| s.row.status).unwrap_or_default()
}

fn wait_status(manager: &DownloadManager, id: &str, wanted: &str, timeout: Duration) -> DownloadSnapshot {
    let ok = wait_until(timeout, || {
        let now = status(manager, id);
        now == wanted || (now == "failed" && wanted != "failed")
    });
    let snapshot = manager.get(id).expect("download exists");
    assert!(
        ok && snapshot.row.status == wanted,
        "expected {wanted}, got {} ({:?})",
        snapshot.row.status,
        snapshot.row.error_message
    );
    snapshot
}

fn sha256(path: &Path) -> String {
    hash_file(path, ChecksumAlgo::Sha256).expect("hash file")
}

/// Requests made after a restart/resume must never re-fetch bytes that were
/// durably recorded as done, and must all be `If-Match`-pinned.
pub(crate) fn assert_no_refetch(requests: &[Request], persisted: &[SegmentRow], etag: &str) {
    for req in requests {
        let (a, b) = req.range.expect("every engine request is ranged");
        if (a, b) == (0, 0) {
            continue; // identity probe
        }
        assert_eq!(req.if_match.as_deref(), Some(etag), "range {a}-{b} must use If-Match");
        for seg in persisted.iter().filter(|seg| seg.done_bytes() > 0) {
            // A split victim may record `current` a little past its lowered
            // end (benign overlap); only `start..=end` belongs to it.
            let (done_start, done_end) = (seg.start, seg.start + seg.done_bytes() - 1);
            assert!(
                b < done_start || a > done_end,
                "range {a}-{b} re-fetches persisted bytes {done_start}-{done_end}"
            );
        }
    }
}

#[test]
fn dl01_eight_stream_download_completes_with_exact_bytes() {
    let dir = TestDir::new("dl01");
    let total = 24 * MIB;
    let server = TestServer::start(total, ETAG);
    let (manager, sink) = open(&dir);

    let created = block(manager.create(request(&server, &dir, "dl01.bin", 8))).expect("create");
    assert!(created.row.resumable, "206 + strong ETag is resumable");
    assert_eq!(created.row.total_bytes, Some(total));
    let done = wait_status(&manager, &created.row.id, "completed", Duration::from_secs(120));

    let file = dir.downloads.join("dl01.bin");
    assert_eq!(fs::metadata(&file).unwrap().len(), total);
    assert_eq!(sha256(&file), expected_sha256(total));
    assert!(done.segments.len() >= 8);
    assert!(done.segments.iter().all(SegmentRow::is_complete));
    assert!(!StagedPart::directory(&dir.downloads, &created.row.id).unwrap().exists());

    let plan = crate::engine::multipart::plan_segments(total, 8, true);
    let requests = server.requests();
    for seg in &plan {
        assert!(
            requests.iter().any(|r| r.range.map(|(a, _)| a) == Some(seg.start)),
            "planned segment at {} was requested",
            seg.start
        );
    }
    let etag = server.etag();
    assert!(requests
        .iter()
        .filter(|r| r.range != Some((0, 0)))
        .all(|r| r.if_match.as_deref() == Some(etag.as_str())));
    let states = sink.states.lock().unwrap().clone();
    assert!(states.iter().any(|(_, s)| s == "downloading"));
    assert!(states.iter().any(|(_, s)| s == "completed"));
}

#[test]
fn dl06_expected_checksum_is_verified_and_recorded() {
    let dir = TestDir::new("dl06-ok");
    let total = 4 * MIB + 123;
    let server = TestServer::start(total, ETAG);
    let (manager, _) = open(&dir);
    let digest = expected_sha256(total);
    let mut new = request(&server, &dir, "sum.bin", 4);
    new.expected_checksum = ExpectedChecksum::parse(&format!("SHA256:{}", digest.to_uppercase()));
    assert!(new.expected_checksum.is_some());

    let created = block(manager.create(new)).expect("create");
    let done = wait_status(&manager, &created.row.id, "completed", Duration::from_secs(60));
    assert_eq!(done.row.computed_checksum.as_deref(), Some(format!("sha256:{digest}").as_str()));
    assert_eq!(sha256(&dir.downloads.join("sum.bin")), digest);
}

#[test]
fn dl06_checksum_mismatch_fails_and_publishes_nothing() {
    let dir = TestDir::new("dl06-bad");
    let total = 2 * MIB;
    let server = TestServer::start(total, ETAG);
    let (manager, _) = open(&dir);
    let mut new = request(&server, &dir, "bad.bin", 2);
    new.expected_checksum = ExpectedChecksum::parse(&format!("sha256:{}", "0".repeat(64)));

    let created = block(manager.create(new)).expect("create");
    let failed = wait_status(&manager, &created.row.id, "failed", Duration::from_secs(60));
    assert_eq!(failed.row.error_message.as_deref(), Some("ChecksumMismatch"));
    assert!(!dir.downloads.join("bad.bin").exists());
    assert!(!StagedPart::directory(&dir.downloads, &created.row.id).unwrap().exists());
}

#[test]
fn ui05_queue_runs_at_most_three_downloads_at_once() {
    let dir = TestDir::new("ui05");
    let total = 2 * MIB;
    let server = TestServer::start(total, ETAG);
    server.set_per_connection_rate(MIB);
    let (manager, _) = open(&dir);

    let mut ids = Vec::new();
    for n in 0..5 {
        let created = block(manager.create(request(&server, &dir, &format!("q{n}.bin"), 1)))
            .expect("create");
        ids.push(created.row.id);
    }
    let mut max_running = 0;
    let all_done = wait_until(Duration::from_secs(120), || {
        let rows = manager.list().unwrap();
        let running = rows.iter().filter(|s| s.row.status == "downloading").count();
        max_running = max_running.max(running);
        rows.iter().all(|s| s.row.status == "completed")
    });
    assert!(all_done, "all queued downloads complete");
    assert_eq!(max_running, 3, "main queue max_concurrent = 3");
    for n in 0..5 {
        assert_eq!(sha256(&dir.downloads.join(format!("q{n}.bin"))), expected_sha256(total));
    }
}

#[test]
fn dl05_global_limit_is_enforced_and_persisted() {
    let dir = TestDir::new("dl05-global");
    let total = 8 * MIB;
    let server = TestServer::start(total, ETAG);
    {
        let (manager, _) = open(&dir);
        manager.set_global_limit(4 * MIB).unwrap();
        let started = Instant::now();
        let created = block(manager.create(request(&server, &dir, "g.bin", 4))).expect("create");
        wait_status(&manager, &created.row.id, "completed", Duration::from_secs(60));
        let elapsed = started.elapsed();
        assert!(elapsed >= Duration::from_millis(1500), "8 MiB at 4 MiB/s took {elapsed:?}");
        assert_eq!(sha256(&dir.downloads.join("g.bin")), expected_sha256(total));
    }
    let (reopened, _) = open(&dir);
    assert_eq!(reopened.global_limit(), 4 * MIB);
    reopened.set_global_limit(0).unwrap();
    assert_eq!(reopened.global_limit(), 0);
}

#[test]
fn dl05_task_limit_is_enforced_live_and_persisted() {
    let dir = TestDir::new("dl05-task");
    let total = 6 * MIB;
    let server = TestServer::start(total, ETAG);
    let (manager, _) = open(&dir);
    let started = Instant::now();
    let created = block(manager.create(request(&server, &dir, "t.bin", 4))).expect("create");
    manager.set_task_limit(&created.row.id, 2 * MIB).unwrap();
    let done = wait_status(&manager, &created.row.id, "completed", Duration::from_secs(60));
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_secs(2), "6 MiB at 2 MiB/s took {elapsed:?}");
    assert_eq!(done.row.speed_limit_bps, 2 * MIB);
    assert_eq!(
        manager.set_task_limit("missing", 1).unwrap_err(),
        ManagerError::NotFound
    );
}

fn start_and_pause(
    tag: &str,
    total: u64,
) -> (TestDir, TestServer, DownloadManager, String, Vec<SegmentRow>, usize) {
    let dir = TestDir::new(tag);
    let server = TestServer::start(total, ETAG);
    server.set_per_connection_rate(2 * MIB);
    let (manager, _) = open(&dir);
    let created = block(manager.create(request(&server, &dir, "p.bin", 4))).expect("create");
    let id = created.row.id;
    assert!(wait_until(Duration::from_secs(60), || {
        manager.get(&id).map(|s| s.row.downloaded_bytes >= 4 * MIB).unwrap_or(false)
    }));
    block(manager.pause(&id)).expect("pause");
    assert_eq!(status(&manager, &id), "paused");

    let store = Store::open(&dir.db()).unwrap();
    let row = store.get_download(&id).unwrap().unwrap();
    let persisted = store.segments(&id).unwrap();
    let done: u64 = persisted.iter().map(SegmentRow::done_bytes).sum();
    assert_eq!(row.status, "paused");
    assert_eq!(row.downloaded_bytes, done, "aggregate matches the segment table");
    assert!(done >= 4 * MIB && done < total);
    assert!(persisted.iter().all(|s| s.state != crate::db::SegmentState::Active));
    assert!(StagedPart::directory(&dir.downloads, &id).unwrap().exists());
    let mark = server.request_count();
    (dir, server, manager, id, persisted, mark)
}

#[test]
fn dl04_pause_flushes_offsets_and_resume_continues_without_refetch() {
    let total = 32 * MIB;
    let (dir, server, manager, id, persisted, mark) = start_and_pause("dl04-pause", total);
    // Nothing moves while paused.
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(server.request_count(), mark);

    server.set_per_connection_rate(0);
    manager.resume(&id).expect("resume");
    wait_status(&manager, &id, "completed", Duration::from_secs(120));
    assert_eq!(sha256(&dir.downloads.join("p.bin")), expected_sha256(total));
    assert_no_refetch(&server.requests()[mark..], &persisted, &server.etag());
}

#[test]
fn dl04_changed_source_on_resume_fails_with_source_changed() {
    let total = 32 * MIB;
    let (dir, server, manager, id, _, _) = start_and_pause("dl04-etag", total);
    server.set_per_connection_rate(0);
    server.set_etag("\"vdm-a-2\"");
    manager.resume(&id).expect("resume");
    let failed = wait_status(&manager, &id, "failed", Duration::from_secs(60));
    assert_eq!(failed.row.error_message.as_deref(), Some("SourceChanged"));
    assert!(!dir.downloads.join("p.bin").exists(), "mixed versions are never published");
}

#[test]
fn publish_never_overwrites_an_existing_file() {
    let dir = TestDir::new("no-overwrite");
    let total = MIB + 7;
    let server = TestServer::start(total, ETAG);
    fs::write(dir.downloads.join("same.bin"), b"sentinel").unwrap();
    let (manager, _) = open(&dir);
    let created = block(manager.create(request(&server, &dir, "same.bin", 2))).expect("create");
    let done = wait_status(&manager, &created.row.id, "completed", Duration::from_secs(60));
    assert_eq!(done.row.file_name, "same (1).bin");
    assert_eq!(fs::read(dir.downloads.join("same.bin")).unwrap(), b"sentinel");
    assert_eq!(sha256(&dir.downloads.join("same (1).bin")), expected_sha256(total));
}

#[test]
fn delete_stops_a_running_download_and_removes_its_stage() {
    let dir = TestDir::new("delete");
    let total = 32 * MIB;
    let server = TestServer::start(total, ETAG);
    server.set_per_connection_rate(2 * MIB);
    let (manager, _) = open(&dir);
    let created = block(manager.create(request(&server, &dir, "d.bin", 4))).expect("create");
    let id = created.row.id;
    assert!(wait_until(Duration::from_secs(60), || {
        manager.get(&id).map(|s| s.row.downloaded_bytes > MIB).unwrap_or(false)
    }));
    block(manager.delete(&id, true)).expect("delete");
    assert_eq!(manager.get(&id).unwrap_err(), ManagerError::NotFound);
    assert!(!StagedPart::directory(&dir.downloads, &id).unwrap().exists());
    assert!(!dir.downloads.join("d.bin").exists());
    assert!(Store::open(&dir.db()).unwrap().segments(&id).unwrap().is_empty());
}

#[test]
fn create_rejects_invalid_input_before_any_request() {
    let dir = TestDir::new("create-invalid");
    let server = TestServer::start(MIB, ETAG);
    let (manager, _) = open(&dir);
    let base = request(&server, &dir, "ok.bin", 4);

    let mut relative = base.clone();
    relative.save_dir = PathBuf::from("relative");
    let mut missing = base.clone();
    missing.save_dir = dir.root.join("missing");
    let mut bad_name = base.clone();
    bad_name.file_name = "../evil.bin".to_owned();
    let mut zero = base.clone();
    zero.max_connections = Some(0);
    let mut too_many = base.clone();
    too_many.max_connections = Some(33);
    let mut queue = base.clone();
    queue.queue_id = Some("nope".to_owned());
    let mut ftp = base.clone();
    ftp.url = Url::parse("ftp://127.0.0.1/file.bin").unwrap();

    for (new, code) in [
        (relative, ManagerError::InvalidSaveDir),
        (missing, ManagerError::InvalidSaveDir),
        (bad_name, ManagerError::InvalidFileName),
        (zero, ManagerError::InvalidConnections),
        (too_many, ManagerError::InvalidConnections),
        (queue, ManagerError::InvalidQueue),
        (ftp, ManagerError::InvalidUrl),
    ] {
        assert_eq!(block(manager.create(new)).unwrap_err(), code);
    }
    assert_eq!(server.request_count(), 0, "validation happens before network");
    assert!(manager.list().unwrap().is_empty());
}
