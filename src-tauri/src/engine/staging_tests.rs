//! CORE-03B Wave 1 — `StagedPart` tests (TDD RED).
//!
//! Standalone harness, not wired into Cargo yet. From the repository root:
//!
//! ```text
//! rustc --edition 2021 --test src-tauri/src/engine/staging_tests.rs -o <out-dir>/staging_tests
//! <out-dir>/staging_tests
//! ```
//!
//! RED expectation against the Wave 1 stub: everything compiles and every
//! test fails because `StagedPart::create` returns `ErrorKind::Unsupported`.
//!
//! Fixtures: each test creates its own fresh, uniquely named directory under
//! the OS temp dir (`create_dir`, never reusing an existing one) and a `root`
//! subdirectory inside it that is passed to `StagedPart::create`. The outer
//! directory is a guard: anything an incorrect implementation creates outside
//! `root` still lands inside the test's own fixture. Payloads are small,
//! synthetic and bounded. No permissions are changed and no symlinks are
//! created. Cleanup removes only registered paths, one at a time and
//! non-recursively (`remove_file` / `remove_dir`), then `root` and the fixture
//! dir if they are empty; anything unexpected is left in place.

#[path = "offset_writer.rs"]
mod offset_writer;
#[path = "staging.rs"]
mod staging;

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use staging::StagedPart;

const PAYLOAD: &str = "payload.vdmpart";
const MARKER: &[u8] = b"synthetic marker: must survive byte-for-byte";

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

static FIXTURE_SEQ: AtomicU64 = AtomicU64::new(0);

/// A temp directory owned by one test, with a `root` subdirectory.
struct Fixture {
    dir: PathBuf,
    root: PathBuf,
    cleanup: Vec<PathBuf>,
}

impl Fixture {
    fn new(test: &str) -> Fixture {
        let base = std::env::temp_dir();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for _ in 0..16 {
            let seq = FIXTURE_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = base.join(format!(
                "velocitydm-staging-{test}-{}-{nanos}-{seq}",
                std::process::id()
            ));
            match fs::create_dir(&dir) {
                Ok(()) => {
                    let root = dir.join("root");
                    fs::create_dir(&root).unwrap_or_else(|e| {
                        panic!("cannot create fixture root {}: {e}", root.display())
                    });
                    return Fixture {
                        dir,
                        root,
                        cleanup: Vec::new(),
                    };
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("cannot create fixture dir {}: {e}", dir.display()),
            }
        }
        panic!("could not create a unique fixture dir for {test}");
    }

    /// Registers `path` for cleanup. Paths are removed in reverse order of
    /// registration, so register a directory before anything inside it.
    fn track(&mut self, path: PathBuf) -> PathBuf {
        self.cleanup.push(path.clone());
        path
    }

    /// Registers the staging dir and payload path `id` would get under `root`.
    /// Creates nothing. Returns `(staging_dir, payload_path)`.
    fn track_staged(&mut self, root: &Path, id: &str) -> (PathBuf, PathBuf) {
        let dir = self.track(staging_dir(root, id));
        let payload = self.track(dir.join(PAYLOAD));
        (dir, payload)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for path in self.cleanup.iter().rev() {
            // At most one of these applies; both are non-recursive.
            let _ = fs::remove_file(path);
            let _ = fs::remove_dir(path);
        }
        let _ = fs::remove_dir(&self.root);
        let _ = fs::remove_dir(&self.dir);
    }
}

fn staging_dir(root: &Path, id: &str) -> PathBuf {
    root.join(format!(".velocitydm-{id}"))
}

fn staging_name(id: &str) -> String {
    format!(".velocitydm-{id}")
}

fn create(root: &Path, id: &str, total: u64) -> StagedPart {
    StagedPart::create(root, id, total).unwrap_or_else(|e| {
        panic!(
            "create({}, {id:?}, {total}) failed: {e} ({:?})",
            root.display(),
            e.kind()
        )
    })
}

fn expect_err(result: io::Result<StagedPart>, kind: ErrorKind, what: &str) -> io::Error {
    match result {
        Ok(part) => panic!(
            "{what}: expected {kind:?}, got Ok (payload {})",
            part.path().display()
        ),
        Err(e) => {
            assert_eq!(e.kind(), kind, "{what}: wrong error kind ({e})");
            e
        }
    }
}

/// Sorted entry names of `dir`.
fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("read_dir {}: {e}", dir.display()))
        .map(|entry| {
            entry
                .unwrap_or_else(|e| panic!("read_dir entry in {}: {e}", dir.display()))
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

fn names(list: &[&str]) -> Vec<String> {
    let mut v: Vec<String> = list.iter().map(|s| s.to_string()).collect();
    v.sort();
    v
}

fn read_all(path: &Path) -> Vec<u8> {
    fs::read(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

fn file_len(path: &Path) -> u64 {
    fs::metadata(path)
        .unwrap_or_else(|e| panic!("metadata {}: {e}", path.display()))
        .len()
}

/// Compares byte buffers and reports the first mismatch instead of dumping
/// whole buffers.
fn assert_bytes_eq(actual: &[u8], expected: &[u8], ctx: &str) {
    assert_eq!(actual.len(), expected.len(), "{ctx}: length mismatch");
    if let Some(i) = actual.iter().zip(expected).position(|(a, e)| a != e) {
        let end = (i + 16).min(actual.len());
        panic!(
            "{ctx}: first mismatch at byte {i}: actual {:02x?} expected {:02x?}",
            &actual[i..end],
            &expected[i..end]
        );
    }
}

/// Deterministic, seed-dependent byte pattern.
fn pattern(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| seed.wrapping_mul(37).wrapping_add((i % 251) as u8) ^ 0x5C)
        .collect()
}

/// IDs the contract accepts: 1..=64 bytes of `[a-z0-9-]`, first and last
/// byte a letter or digit.
fn valid_ids() -> Vec<String> {
    let mut ids: Vec<String> = [
        "a",
        "z",
        "0",
        "9",
        "ab",
        "a1",
        "1a",
        "a-b",
        "a--b",
        "0-9",
        "dl-0001",
        "abcdefghijklmnopqrstuvwxyz0123456789",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    ids.push("a".repeat(64));
    ids.push(format!("0{}9", "-".repeat(62)));
    ids.push(format!("{}z", "9".repeat(63)));
    ids
}

/// IDs the contract rejects. Path-like entries reach at most one level above
/// `root`, i.e. into the test's own guard directory (`esc`).
fn invalid_ids() -> Vec<String> {
    let mut ids: Vec<String> = [
        // Empty and hyphen placement.
        "",
        "-",
        "--",
        "-abc",
        "abc-",
        "-abc-",
        // Uppercase.
        "A",
        "ABC",
        "Abc",
        "abC",
        // Other ASCII punctuation and whitespace.
        "abc_def",
        "abc.def",
        "abc+def",
        "abc%2f",
        "abc*",
        "abc?",
        "abc:def",
        "abc def",
        " abc",
        "abc ",
        "abc\t",
        "abc\n",
        "abc\r",
        "abc\0",
        "\0",
        // Separators and traversal.
        ".",
        "..",
        "abc/def",
        "abc\\def",
        "/abc",
        "\\abc",
        "../esc",
        "..\\esc",
        "x/../../esc",
        "x\\..\\..\\esc",
        // Non-ASCII, including lookalikes and invisible characters.
        "\u{e9}",
        "abc\u{e9}",
        "\u{430}bc",
        "abc\u{200b}",
        "\u{ff41}\u{ff42}\u{ff43}",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    // Length and boundary bytes at the 64-byte limit.
    ids.push("a".repeat(65));
    ids.push("a".repeat(300));
    ids.push(format!("{}-", "a".repeat(63)));
    ids.push(format!("-{}", "a".repeat(63)));
    ids
}

// ---------------------------------------------------------------------------
// ID validation: InvalidInput before any filesystem access
// ---------------------------------------------------------------------------

#[test]
fn rejects_invalid_ids_without_creating_any_path() {
    let mut fx = Fixture::new("invalid-ids");
    let root = fx.root.clone();
    let esc = fx.dir.join("esc");
    fx.track(esc.clone());
    fx.track(esc.join(PAYLOAD));

    for id in invalid_ids() {
        fx.track_staged(&root, &id);
        expect_err(
            StagedPart::create(&root, &id, 64),
            ErrorKind::InvalidInput,
            &format!("id {id:?}"),
        );
        assert_eq!(
            entries(&root),
            Vec::<String>::new(),
            "id {id:?}: root must stay empty"
        );
        assert_eq!(
            entries(&fx.dir),
            names(&["root"]),
            "id {id:?}: nothing may appear beside root"
        );
    }
}

#[test]
fn rejects_invalid_ids_before_looking_at_the_root() {
    let mut fx = Fixture::new("invalid-ids-missing-root");
    let missing = fx.dir.join("missing-root");
    fx.track(missing.clone());
    let esc = fx.dir.join("esc");
    fx.track(esc.clone());
    fx.track(esc.join(PAYLOAD));

    // A missing root would give NotFound; InvalidInput proves the ID is
    // checked first.
    for id in invalid_ids() {
        fx.track_staged(&missing, &id);
        expect_err(
            StagedPart::create(&missing, &id, 64),
            ErrorKind::InvalidInput,
            &format!("id {id:?} with missing root"),
        );
        assert!(!missing.exists(), "id {id:?}: missing root was created");
    }
    assert_eq!(entries(&fx.dir), names(&["root"]), "fixture dir after rejections");
}

#[test]
fn accepts_every_id_shape_the_contract_allows() {
    let mut fx = Fixture::new("valid-ids");
    let root = fx.root.clone();
    let ids = valid_ids();

    let mut parts = Vec::with_capacity(ids.len());
    for (i, id) in ids.iter().enumerate() {
        let (dir, payload) = fx.track_staged(&root, id);
        let total = i as u64; // includes a zero-length payload
        let part = create(&root, id, total);
        assert_eq!(part.path(), payload.as_path(), "id {id:?}: payload path");
        assert!(dir.is_dir(), "id {id:?}: staging dir missing");
        assert_eq!(file_len(&payload), total, "id {id:?}: payload length");
        parts.push(part);
    }

    let mut expected: Vec<String> = ids.iter().map(|id| staging_name(id)).collect();
    expected.sort();
    assert_eq!(entries(&root), expected, "root entries after valid creates");
}

// ---------------------------------------------------------------------------
// Layout and root handling
// ---------------------------------------------------------------------------

#[test]
fn create_claims_private_dir_with_preallocated_payload() {
    let mut fx = Fixture::new("layout");
    let root = fx.root.clone();
    let (dir, payload) = fx.track_staged(&root, "dl-1");

    let part = create(&root, "dl-1", 4096);
    assert_eq!(part.path(), payload.as_path(), "payload path");
    assert_eq!(part.path().parent(), Some(dir.as_path()), "payload parent");
    assert!(dir.is_dir(), "staging path must be a directory");
    assert_eq!(entries(&root), names(&[".velocitydm-dl-1"]), "root entries");
    assert_eq!(entries(&dir), names(&[PAYLOAD]), "staging dir entries");
    assert_eq!(file_len(&payload), 4096, "preallocated length");

    part.writer().sync_data().expect("sync_data on fresh part");
    assert_bytes_eq(&read_all(&payload), &vec![0u8; 4096], "fresh payload contents");
}

#[test]
fn missing_root_is_not_created() {
    let mut fx = Fixture::new("missing-root");
    let missing = fx.dir.join("absent");
    fx.track(missing.clone());
    fx.track_staged(&missing, "dl-1");

    expect_err(
        StagedPart::create(&missing, "dl-1", 64),
        ErrorKind::NotFound,
        "missing root",
    );
    assert!(!missing.exists(), "create must not create the root");
    assert_eq!(entries(&fx.dir), names(&["root"]), "fixture dir entries");
}

// ---------------------------------------------------------------------------
// Collisions: never reuse or touch an existing path
// ---------------------------------------------------------------------------

#[test]
fn refuses_existing_empty_dir_and_writes_nothing_inside() {
    let mut fx = Fixture::new("empty-dir-collision");
    let root = fx.root.clone();
    let (dir, payload) = fx.track_staged(&root, "taken");
    fs::create_dir(&dir).expect("seed empty staging dir");

    for total in [0u64, 64] {
        expect_err(
            StagedPart::create(&root, "taken", total),
            ErrorKind::AlreadyExists,
            &format!("existing empty dir, total={total}"),
        );
        assert!(dir.is_dir(), "existing dir must remain a dir");
        assert_eq!(entries(&dir), Vec::<String>::new(), "existing empty dir must stay empty");
        assert!(!payload.exists(), "payload must not be created in an existing dir");
    }
    assert_eq!(entries(&root), names(&[".velocitydm-taken"]), "root entries");
}

#[test]
fn refuses_existing_dir_with_marker_and_writes_nothing_inside() {
    let mut fx = Fixture::new("marker-dir-collision");
    let root = fx.root.clone();
    let (dir, payload) = fx.track_staged(&root, "claimed");
    fs::create_dir(&dir).expect("seed staging dir");
    let marker = fx.track(dir.join("keep.marker"));
    fs::write(&marker, MARKER).expect("seed marker");

    for total in [0u64, 64] {
        expect_err(
            StagedPart::create(&root, "claimed", total),
            ErrorKind::AlreadyExists,
            &format!("existing dir with marker, total={total}"),
        );
        assert_eq!(entries(&dir), names(&["keep.marker"]), "existing dir entries");
        assert!(!payload.exists(), "payload must not be created in an existing dir");
        assert_bytes_eq(&read_all(&marker), MARKER, "marker after refusal");
    }
}

#[test]
fn refuses_existing_dir_holding_stale_payload_and_leaves_it_untouched() {
    let mut fx = Fixture::new("stale-payload-collision");
    let root = fx.root.clone();
    let (dir, payload) = fx.track_staged(&root, "stale");
    fs::create_dir(&dir).expect("seed staging dir");
    let marker = fx.track(dir.join("keep.marker"));
    fs::write(&marker, MARKER).expect("seed marker");
    let stale = b"stale synthetic payload bytes".to_vec();
    fs::write(&payload, &stale).expect("seed stale payload");

    // Smaller, equal and larger totals: none may truncate, extend or rewrite.
    for total in [0u64, 4, stale.len() as u64, 4096] {
        expect_err(
            StagedPart::create(&root, "stale", total),
            ErrorKind::AlreadyExists,
            &format!("existing dir with stale payload, total={total}"),
        );
        assert_eq!(
            entries(&dir),
            names(&["keep.marker", PAYLOAD]),
            "existing dir entries"
        );
        assert_bytes_eq(&read_all(&payload), &stale, &format!("stale payload, total={total}"));
        assert_bytes_eq(&read_all(&marker), MARKER, &format!("marker, total={total}"));
    }
}

#[test]
fn refuses_regular_file_at_staging_path_and_leaves_it_untouched() {
    let mut fx = Fixture::new("file-collision");
    let root = fx.root.clone();
    let cases: [(&str, &[u8]); 2] = [
        ("file-full", &b"a regular file squatting on the staging name"[..]),
        ("file-empty", &b""[..]),
    ];

    for (id, content) in cases {
        let (dir, _payload) = fx.track_staged(&root, id);
        fs::write(&dir, content).expect("seed regular file at staging path");
        for total in [0u64, 64] {
            expect_err(
                StagedPart::create(&root, id, total),
                ErrorKind::AlreadyExists,
                &format!("regular file at staging path, id {id:?}, total={total}"),
            );
            let meta = fs::metadata(&dir).expect("metadata of squatting file");
            assert!(meta.is_file(), "id {id:?}: squatting file must remain a file");
            assert_bytes_eq(&read_all(&dir), content, &format!("squatting file {id:?}"));
        }
    }
    assert_eq!(
        entries(&root),
        names(&[".velocitydm-file-full", ".velocitydm-file-empty"]),
        "root entries"
    );
}

#[test]
fn same_id_is_refused_while_owner_is_live_and_after_drop() {
    let mut fx = Fixture::new("same-id-sequential");
    let root = fx.root.clone();
    let (dir, payload) = fx.track_staged(&root, "once");

    let part = create(&root, "once", 32);
    part.writer().write_at(0, b"owner").expect("owner write");

    for total in [0u64, 32, 64] {
        expect_err(
            StagedPart::create(&root, "once", total),
            ErrorKind::AlreadyExists,
            &format!("second create while owner is live, total={total}"),
        );
    }

    part.writer()
        .write_at(27, b"still")
        .expect("owner writer must stay usable after refused collisions");
    part.writer().sync_data().expect("owner sync_data");
    let mut expected = vec![0u8; 32];
    expected[..5].copy_from_slice(b"owner");
    expected[27..].copy_from_slice(b"still");
    assert_bytes_eq(&read_all(&payload), &expected, "owner payload while live");

    // Dropping performs no automatic delete, and the leftover is never reused.
    drop(part);
    assert_bytes_eq(&read_all(&payload), &expected, "payload after drop");
    expect_err(
        StagedPart::create(&root, "once", 32),
        ErrorKind::AlreadyExists,
        "create over own leftover artifact",
    );
    assert_bytes_eq(&read_all(&payload), &expected, "payload after refused reuse");
    assert_eq!(entries(&dir), names(&[PAYLOAD]), "staging dir entries");
    assert_eq!(entries(&root), names(&[".velocitydm-once"]), "root entries");
}

#[test]
fn concurrent_same_id_yields_exactly_one_owner() {
    const RACERS: usize = 8;
    let mut fx = Fixture::new("same-id-race");
    let root = fx.root.clone();
    let (dir, payload) = fx.track_staged(&root, "race-1");

    let barrier = Arc::new(Barrier::new(RACERS));
    let mut handles = Vec::with_capacity(RACERS);
    for _ in 0..RACERS {
        let root = root.clone();
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || -> io::Result<PathBuf> {
            barrier.wait();
            StagedPart::create(&root, "race-1", 64).map(|part| part.path().to_path_buf())
        }));
    }

    let mut winners = Vec::new();
    for (t, handle) in handles.into_iter().enumerate() {
        match handle
            .join()
            .unwrap_or_else(|_| panic!("racer {t} panicked"))
        {
            Ok(path) => winners.push(path),
            Err(e) => assert_eq!(
                e.kind(),
                ErrorKind::AlreadyExists,
                "racer {t}: losers must see AlreadyExists ({e})"
            ),
        }
    }
    assert_eq!(winners.len(), 1, "exactly one racer must own the staging dir");
    assert_eq!(winners[0], payload, "winner payload path");
    assert_eq!(entries(&root), names(&[".velocitydm-race-1"]), "root entries");
    assert_eq!(entries(&dir), names(&[PAYLOAD]), "staging dir entries");
    assert_eq!(file_len(&payload), 64, "winner payload length");
}

// ---------------------------------------------------------------------------
// Isolation and payload writes
// ---------------------------------------------------------------------------

#[test]
fn distinct_ids_are_isolated_and_leave_siblings_untouched() {
    let mut fx = Fixture::new("distinct-ids");
    let root = fx.root.clone();
    let marker = fx.track(root.join("user-marker.txt"));
    fs::write(&marker, MARKER).expect("seed sibling marker");

    // "alpha" is a prefix of "alpha-2": the derived paths must still differ.
    let cases: [(&str, usize, u8); 3] = [("alpha", 100, 1), ("alpha-2", 200, 2), ("beta", 300, 3)];
    let mut parts = Vec::new();
    for (id, total, _) in cases {
        let (_dir, payload) = fx.track_staged(&root, id);
        let part = create(&root, id, total as u64);
        assert_eq!(part.path(), payload.as_path(), "id {id:?}: payload path");
        parts.push(part);
    }
    for (part, (id, total, seed)) in parts.iter().zip(cases) {
        part.writer()
            .write_at(0, &pattern(total, seed))
            .unwrap_or_else(|e| panic!("id {id:?}: write failed: {e}"));
        part.writer()
            .sync_data()
            .unwrap_or_else(|e| panic!("id {id:?}: sync_data failed: {e}"));
    }
    for (part, (id, total, seed)) in parts.iter().zip(cases) {
        assert_eq!(file_len(part.path()), total as u64, "id {id:?}: length");
        assert_bytes_eq(
            &read_all(part.path()),
            &pattern(total, seed),
            &format!("id {id:?}: payload"),
        );
        let dir = part.path().parent().expect("payload has a parent");
        assert_eq!(entries(dir), names(&[PAYLOAD]), "id {id:?}: staging dir entries");
    }

    assert_eq!(
        entries(&root),
        names(&[
            ".velocitydm-alpha",
            ".velocitydm-alpha-2",
            ".velocitydm-beta",
            "user-marker.txt",
        ]),
        "root entries"
    );
    assert_bytes_eq(&read_all(&marker), MARKER, "sibling marker");
}

#[test]
fn concurrent_distinct_ids_are_isolated() {
    const WORKERS: usize = 8;
    const TOTAL: usize = 4096;
    const PIECE: usize = 256;
    let mut fx = Fixture::new("distinct-race");
    let root = fx.root.clone();
    let ids: Vec<String> = (0..WORKERS).map(|t| format!("worker-{t}")).collect();
    let expected_paths: Vec<PathBuf> = ids.iter().map(|id| fx.track_staged(&root, id).1).collect();

    let barrier = Arc::new(Barrier::new(WORKERS));
    let mut handles = Vec::with_capacity(WORKERS);
    for (t, id) in ids.iter().enumerate() {
        let root = root.clone();
        let id = id.clone();
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || -> io::Result<PathBuf> {
            barrier.wait();
            let part = StagedPart::create(&root, &id, TOTAL as u64)?;
            let data = pattern(TOTAL, t as u8 + 1);
            for p in (0..TOTAL / PIECE).rev() {
                let start = p * PIECE;
                part.writer()
                    .write_at(start as u64, &data[start..start + PIECE])?;
            }
            part.writer().sync_data()?;
            Ok(part.path().to_path_buf())
        }));
    }

    for (t, handle) in handles.into_iter().enumerate() {
        let path = handle
            .join()
            .unwrap_or_else(|_| panic!("worker {t} panicked"))
            .unwrap_or_else(|e| panic!("worker {t} failed: {e} ({:?})", e.kind()));
        assert_eq!(path, expected_paths[t], "worker {t}: payload path");
        assert_eq!(file_len(&path), TOTAL as u64, "worker {t}: length");
        assert_bytes_eq(
            &read_all(&path),
            &pattern(TOTAL, t as u8 + 1),
            &format!("worker {t}: payload"),
        );
        let dir = path.parent().expect("payload has a parent");
        assert_eq!(entries(dir), names(&[PAYLOAD]), "worker {t}: staging dir entries");
    }

    let mut expected: Vec<String> = ids.iter().map(|id| staging_name(id)).collect();
    expected.sort();
    assert_eq!(entries(&root), expected, "root entries");
}

#[test]
fn writes_small_bounded_payload_through_staged_writer() {
    const TOTAL: usize = 1024;
    const PIECE: usize = 128;
    let mut fx = Fixture::new("payload");
    let root = fx.root.clone();
    let (_dir, payload) = fx.track_staged(&root, "payload-1");
    let data = pattern(TOTAL, 42);

    let part = create(&root, "payload-1", TOTAL as u64);
    assert_eq!(part.path(), payload.as_path(), "payload path");
    for p in [5usize, 0, 7, 2, 4, 1, 6, 3] {
        let start = p * PIECE;
        part.writer()
            .write_at(start as u64, &data[start..start + PIECE])
            .unwrap_or_else(|e| panic!("write of piece {p} failed: {e}"));
    }
    match part.writer().write_at(TOTAL as u64 - 4, &[0xEE; 8]) {
        Err(e) if e.kind() == ErrorKind::InvalidInput => {}
        other => panic!("straddling write past the payload end: expected InvalidInput, got {other:?}"),
    }
    part.writer().sync_data().expect("sync_data");

    assert_eq!(file_len(part.path()), TOTAL as u64, "payload length");
    assert_bytes_eq(&read_all(part.path()), &data, "payload contents");
}

// ---------------------------------------------------------------------------
// Failure after claiming the directory
// ---------------------------------------------------------------------------

#[test]
fn allocation_failure_after_claim_leaves_only_the_owned_artifact() {
    let mut fx = Fixture::new("alloc-failure");
    let root = fx.root.clone();
    let (dir, payload) = fx.track_staged(&root, "huge");

    // u64::MAX exceeds i64::MAX, so no supported OS can set this file length:
    // preallocation fails after the directory is claimed, without allocating.
    let err = match StagedPart::create(&root, "huge", u64::MAX) {
        Ok(part) => panic!(
            "create with total=u64::MAX unexpectedly succeeded ({})",
            part.path().display()
        ),
        Err(e) => e,
    };
    assert!(
        dir.is_dir(),
        "claimed staging dir must be left in place after a post-claim failure ({err}, {:?})",
        err.kind()
    );
    assert_eq!(entries(&root), names(&[".velocitydm-huge"]), "root entries");
    let inside = entries(&dir);
    assert!(
        inside.is_empty() || inside == names(&[PAYLOAD]),
        "only the owned payload may exist inside the failed artifact, found {inside:?}"
    );
    if payload.exists() {
        assert_eq!(file_len(&payload), 0, "failed payload must not be extended");
    }

    // The failed artifact is never reused.
    expect_err(
        StagedPart::create(&root, "huge", 64),
        ErrorKind::AlreadyExists,
        "retry over failed artifact",
    );
    assert_eq!(entries(&root), names(&[".velocitydm-huge"]), "root entries after retry");
    assert_eq!(entries(&dir), inside, "failed artifact contents after retry");
}
