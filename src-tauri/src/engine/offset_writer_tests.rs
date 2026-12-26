//! CORE-03A Wave 1 — `OffsetWriter` tests (TDD RED).
//!
//! Standalone harness, not wired into Cargo yet. From the repository root:
//!
//! ```text
//! rustc --edition 2021 --test src-tauri/src/engine/offset_writer_tests.rs -o <out-dir>/offset_writer_tests
//! <out-dir>/offset_writer_tests
//! ```
//!
//! RED expectation against the Wave 1 stub: everything compiles, the
//! `Send + Sync` check passes, and every behaviour test fails because the stub
//! returns `ErrorKind::Unsupported`.
//!
//! Fixtures: each test creates its own fresh, uniquely named directory under
//! the OS temp dir (`create_dir`, never reusing an existing one). Cleanup only
//! removes the files the test registered and then the directory if it is
//! empty; nothing else is deleted.

#[path = "offset_writer.rs"]
mod offset_writer;

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use offset_writer::OffsetWriter;

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

static FIXTURE_SEQ: AtomicU64 = AtomicU64::new(0);

/// A temp directory owned by one test.
struct Fixture {
    dir: PathBuf,
    owned: Vec<PathBuf>,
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
                "velocitydm-offset-writer-{test}-{}-{nanos}-{seq}",
                std::process::id()
            ));
            match fs::create_dir(&dir) {
                Ok(()) => {
                    return Fixture {
                        dir,
                        owned: Vec::new(),
                    }
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("cannot create fixture dir {}: {e}", dir.display()),
            }
        }
        panic!("could not create a unique fixture dir for {test}");
    }

    /// A path inside the fixture dir, registered for cleanup. Does not create
    /// the file.
    fn file(&mut self, name: &str) -> PathBuf {
        let path = self.dir.join(name);
        self.owned.push(path.clone());
        path
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for path in &self.owned {
            let _ = fs::remove_file(path);
        }
        // Non-recursive: leaves the dir in place if anything unexpected is in it.
        let _ = fs::remove_dir(&self.dir);
    }
}

fn create(path: &Path, total: u64) -> OffsetWriter {
    OffsetWriter::create_new(path, total).unwrap_or_else(|e| {
        panic!(
            "create_new({}, {total}) failed: {e} ({:?})",
            path.display(),
            e.kind()
        )
    })
}

fn read_all(path: &Path) -> Vec<u8> {
    fs::read(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

fn file_len(path: &Path) -> u64 {
    fs::metadata(path)
        .unwrap_or_else(|e| panic!("metadata {}: {e}", path.display()))
        .len()
}

fn expect_invalid_input(result: io::Result<()>, what: &str) {
    match result {
        Ok(()) => panic!("{what}: expected InvalidInput, got Ok"),
        Err(e) => assert_eq!(
            e.kind(),
            ErrorKind::InvalidInput,
            "{what}: wrong error kind ({e})"
        ),
    }
}

fn expect_already_exists(result: io::Result<OffsetWriter>, what: &str) {
    match result {
        Ok(_) => panic!("{what}: create_new succeeded on an existing path"),
        Err(e) => assert_eq!(
            e.kind(),
            ErrorKind::AlreadyExists,
            "{what}: wrong error kind ({e})"
        ),
    }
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

// ---------------------------------------------------------------------------
// Type-level contract
// ---------------------------------------------------------------------------

#[test]
fn offset_writer_is_send_and_sync() {
    fn assert_send_sync<T: Send + Sync + 'static>() {}
    assert_send_sync::<OffsetWriter>();
}

// ---------------------------------------------------------------------------
// create_new
// ---------------------------------------------------------------------------

#[test]
fn create_new_preallocates_logical_length_zero_filled() {
    let mut fx = Fixture::new("prealloc");
    let path = fx.file("download.part");

    let writer = create(&path, 4096);
    assert_eq!(file_len(&path), 4096, "logical length after create_new");
    writer.sync_data().expect("sync_data on fresh writer");
    assert_bytes_eq(&read_all(&path), &vec![0u8; 4096], "fresh contents");

    drop(writer);
    assert_eq!(file_len(&path), 4096, "logical length after drop");
}

#[test]
fn create_new_with_zero_total_creates_empty_file() {
    let mut fx = Fixture::new("zero-total");
    let path = fx.file("empty.part");

    let writer = create(&path, 0);
    assert_eq!(file_len(&path), 0);
    writer.write_at(0, &[]).expect("empty write at EOF of empty file");
    expect_invalid_input(writer.write_at(0, &[1]), "1 byte into empty file");
    writer.sync_data().expect("sync_data on empty file");
    assert_eq!(file_len(&path), 0, "empty file must stay empty");
}

#[test]
fn create_new_refuses_existing_file_and_leaves_it_untouched() {
    let mut fx = Fixture::new("refuse-existing");
    let path = fx.file("download.part");
    let original = b"pre-existing user data that must survive".to_vec();
    fs::write(&path, &original).expect("seed existing file");

    // Smaller, equal and larger totals: none may truncate, extend or rewrite.
    for total in [0u64, 4, original.len() as u64, 4096] {
        expect_already_exists(
            OffsetWriter::create_new(&path, total),
            &format!("existing file, total={total}"),
        );
        assert_bytes_eq(
            &read_all(&path),
            &original,
            &format!("existing file after refusal, total={total}"),
        );
    }
}

#[test]
fn create_new_refuses_existing_empty_file() {
    let mut fx = Fixture::new("refuse-empty");
    let path = fx.file("download.part");
    fs::write(&path, b"").expect("seed empty file");

    expect_already_exists(OffsetWriter::create_new(&path, 64), "existing empty file");
    assert_eq!(file_len(&path), 0, "existing empty file must not be extended");
}

#[test]
fn create_new_refuses_path_held_by_live_writer() {
    let mut fx = Fixture::new("refuse-live");
    let path = fx.file("download.part");

    let writer = create(&path, 32);
    writer.write_at(0, b"first").expect("write via first writer");

    expect_already_exists(OffsetWriter::create_new(&path, 64), "second create_new");

    writer.sync_data().expect("sync_data via first writer");
    let mut expected = vec![0u8; 32];
    expected[..5].copy_from_slice(b"first");
    assert_bytes_eq(&read_all(&path), &expected, "file after refused second create");
}

#[test]
fn create_new_does_not_create_missing_parent_dirs() {
    let fx = Fixture::new("missing-parent");
    let parent = fx.dir.join("not-there");
    let path = parent.join("download.part");

    let err = OffsetWriter::create_new(&path, 16)
        .err()
        .expect("create_new must fail when the parent dir is missing");
    assert_eq!(err.kind(), ErrorKind::NotFound, "wrong error kind ({err})");
    assert!(!parent.exists(), "create_new must not create parent dirs");
}

// ---------------------------------------------------------------------------
// write_at: placement and valid boundaries
// ---------------------------------------------------------------------------

#[test]
fn write_at_places_bytes_at_offset_only() {
    let mut fx = Fixture::new("offset");
    let path = fx.file("download.part");

    let writer = create(&path, 16);
    writer.write_at(5, &[1, 2, 3]).expect("write at 5");
    writer.sync_data().expect("sync_data");

    let mut expected = vec![0u8; 16];
    expected[5..8].copy_from_slice(&[1, 2, 3]);
    assert_bytes_eq(&read_all(&path), &expected, "single offset write");
}

#[test]
fn write_at_accepts_exact_boundaries() {
    let mut fx = Fixture::new("boundaries");
    let path = fx.file("download.part");

    let writer = create(&path, 64);
    writer.write_at(0, &[0x11]).expect("first byte");
    writer.write_at(63, &[0x22]).expect("last byte");
    writer.write_at(60, &[0x33; 4]).expect("range ending exactly at EOF");
    writer.sync_data().expect("sync_data");

    let mut expected = vec![0u8; 64];
    expected[0] = 0x11;
    expected[60..64].copy_from_slice(&[0x33; 4]);
    assert_bytes_eq(&read_all(&path), &expected, "boundary writes");
    assert_eq!(file_len(&path), 64, "writes must not change length");
}

#[test]
fn write_at_accepts_single_full_length_write() {
    let mut fx = Fixture::new("full-length");
    let path = fx.file("download.part");
    let data = pattern(1000, 7);

    let writer = create(&path, data.len() as u64);
    writer.write_at(0, &data).expect("full-length write");
    writer.sync_data().expect("sync_data");
    assert_bytes_eq(&read_all(&path), &data, "full-length write");
}

#[test]
fn write_at_accepts_empty_slice_at_any_valid_offset_including_eof() {
    let mut fx = Fixture::new("empty-valid");
    let path = fx.file("download.part");

    let writer = create(&path, 32);
    writer.write_at(0, &[0x5A; 32]).expect("baseline fill");
    for offset in [0u64, 1, 16, 31, 32] {
        writer
            .write_at(offset, &[])
            .unwrap_or_else(|e| panic!("empty write at {offset} rejected: {e}"));
    }
    writer.sync_data().expect("sync_data");
    assert_bytes_eq(&read_all(&path), &[0x5A; 32], "contents after empty writes");
}

#[test]
fn sequential_out_of_order_and_overlapping_writes_last_write_wins() {
    let mut fx = Fixture::new("sequential-order");
    let path = fx.file("download.part");

    let writer = create(&path, 12);
    writer.write_at(8, b"IJKL").expect("tail first");
    writer.write_at(0, b"ABCD").expect("head");
    writer.write_at(4, b"EFGH").expect("middle");
    writer.write_at(2, b"xy").expect("overlapping overwrite");
    writer.sync_data().expect("sync_data");
    assert_bytes_eq(&read_all(&path), b"ABxyEFGHIJKL", "sequential order");
}

#[test]
fn sync_data_is_repeatable() {
    let mut fx = Fixture::new("sync");
    let path = fx.file("download.part");

    let writer = create(&path, 128);
    writer.sync_data().expect("sync_data before writes");
    writer.write_at(64, &[0xC3; 64]).expect("write");
    writer.sync_data().expect("sync_data after write");
    writer.sync_data().expect("sync_data again");

    let mut expected = vec![0u8; 128];
    expected[64..].copy_from_slice(&[0xC3; 64]);
    assert_bytes_eq(&read_all(&path), &expected, "contents after sync");
}

// ---------------------------------------------------------------------------
// write_at: range rejection (InvalidInput, nothing written)
// ---------------------------------------------------------------------------

#[test]
fn write_at_rejects_empty_slice_past_eof() {
    let mut fx = Fixture::new("empty-past-eof");
    let path = fx.file("download.part");

    let writer = create(&path, 32);
    for offset in [33u64, 64, 1 << 63, u64::MAX] {
        expect_invalid_input(
            writer.write_at(offset, &[]),
            &format!("empty write at {offset} past EOF 32"),
        );
    }
    writer.sync_data().expect("sync_data");
    assert_eq!(file_len(&path), 32, "rejected writes must not extend");
    assert_bytes_eq(&read_all(&path), &[0u8; 32], "contents after rejections");
}

#[test]
fn write_at_rejects_out_of_bounds_before_writing_any_byte() {
    let mut fx = Fixture::new("out-of-bounds");
    let path = fx.file("download.part");

    let writer = create(&path, 16);
    writer.write_at(0, &[0x11; 16]).expect("baseline fill");

    // (offset, len): straddles EOF, starts at EOF, starts past EOF, longer
    // than the whole file, straddles from the middle.
    let cases: [(u64, usize); 6] = [(14, 4), (15, 2), (16, 1), (17, 1), (0, 17), (8, 9)];
    for (offset, len) in cases {
        expect_invalid_input(
            writer.write_at(offset, &vec![0xEEu8; len]),
            &format!("write of {len} at {offset} into 16"),
        );
        assert_bytes_eq(
            &read_all(&path),
            &[0x11; 16],
            &format!("no byte may be written for rejected ({offset}, {len})"),
        );
        assert_eq!(file_len(&path), 16, "rejected ({offset}, {len}) changed length");
    }
}

#[test]
fn write_at_rejects_offset_length_overflow_without_wrapping() {
    let mut fx = Fixture::new("overflow");
    let path = fx.file("download.part");

    let writer = create(&path, 16);
    writer.write_at(0, &[0x11; 16]).expect("baseline fill");

    // The last three wrap to an end of 2, 13 and 16 under wrapping arithmetic,
    // which would look in-bounds to a naive `offset + len <= total` check.
    let cases: [(u64, usize); 6] = [
        (1 << 63, 1),
        (u64::MAX, 1),
        (u64::MAX, 4),
        (u64::MAX - 1, 4),
        (u64::MAX - 2, 16),
        (u64::MAX - 15, 32),
    ];
    for (offset, len) in cases {
        expect_invalid_input(
            writer.write_at(offset, &vec![0xEEu8; len]),
            &format!("overflowing write of {len} at {offset}"),
        );
        assert_bytes_eq(
            &read_all(&path),
            &[0x11; 16],
            &format!("no byte may be written for overflowing ({offset}, {len})"),
        );
        assert_eq!(file_len(&path), 16, "overflowing ({offset}, {len}) changed length");
    }
}

#[test]
fn writer_remains_usable_after_rejected_write() {
    let mut fx = Fixture::new("usable-after-reject");
    let path = fx.file("download.part");

    let writer = create(&path, 8);
    expect_invalid_input(writer.write_at(6, &[9; 4]), "straddling write");
    expect_invalid_input(writer.write_at(u64::MAX, &[9]), "overflowing write");
    writer.write_at(4, &[1, 2, 3, 4]).expect("valid write after rejections");
    writer.sync_data().expect("sync_data");
    assert_bytes_eq(&read_all(&path), &[0, 0, 0, 0, 1, 2, 3, 4], "after rejections");
}

// ---------------------------------------------------------------------------
// Concurrency: Arc-shared writer, disjoint ranges
// ---------------------------------------------------------------------------

const THREADS: usize = 8;

fn join_all(handles: Vec<thread::JoinHandle<io::Result<()>>>) {
    for (t, handle) in handles.into_iter().enumerate() {
        handle
            .join()
            .unwrap_or_else(|_| panic!("writer thread {t} panicked"))
            .unwrap_or_else(|e| panic!("writer thread {t} failed: {e} ({:?})", e.kind()));
    }
}

#[test]
fn concurrent_disjoint_chunk_writes_produce_exact_bytes() {
    const CHUNK: usize = 16 * 1024;
    const PIECE: usize = 1024;
    let total = THREADS * CHUNK;

    let mut fx = Fixture::new("concurrent-chunks");
    let path = fx.file("download.part");

    let mut expected = vec![0u8; total];
    for t in 0..THREADS {
        expected[t * CHUNK..(t + 1) * CHUNK].copy_from_slice(&pattern(CHUNK, t as u8 + 1));
    }
    let expected = Arc::new(expected);

    let writer = Arc::new(create(&path, total as u64));
    let barrier = Arc::new(Barrier::new(THREADS));
    let mut handles = Vec::with_capacity(THREADS);
    for t in 0..THREADS {
        let writer = Arc::clone(&writer);
        let barrier = Arc::clone(&barrier);
        let expected = Arc::clone(&expected);
        handles.push(thread::spawn(move || -> io::Result<()> {
            barrier.wait();
            // Odd threads walk their chunk back to front so offsets from
            // different threads interleave in time in both directions.
            let pieces: Vec<usize> = if t % 2 == 0 {
                (0..CHUNK / PIECE).collect()
            } else {
                (0..CHUNK / PIECE).rev().collect()
            };
            for p in pieces {
                let start = t * CHUNK + p * PIECE;
                writer.write_at(start as u64, &expected[start..start + PIECE])?;
            }
            Ok(())
        }));
    }
    join_all(handles);

    writer.sync_data().expect("sync_data after concurrent writes");
    assert_eq!(file_len(&path), total as u64, "concurrent writes changed length");
    assert_bytes_eq(&read_all(&path), &expected, "concurrent disjoint chunks");
}

#[test]
fn concurrent_interleaved_stripes_with_rejections_produce_exact_bytes() {
    const STRIPE: usize = 512;
    const ROUNDS: usize = 32;
    let total = ROUNDS * THREADS * STRIPE;

    let mut fx = Fixture::new("concurrent-stripes");
    let path = fx.file("download.part");

    // Round r, thread t owns [(r * THREADS + t) * STRIPE, +STRIPE). Every
    // stripe's neighbours belong to other threads, so a write that lands at
    // another thread's cursor position corrupts an adjacent stripe.
    let stripe_start = |r: usize, t: usize| (r * THREADS + t) * STRIPE;
    let mut expected = vec![0u8; total];
    for r in 0..ROUNDS {
        for t in 0..THREADS {
            let seed = (t as u8 + 1).wrapping_mul(17).wrapping_add(r as u8);
            let start = stripe_start(r, t);
            expected[start..start + STRIPE].copy_from_slice(&pattern(STRIPE, seed));
        }
    }
    let expected = Arc::new(expected);

    let writer = Arc::new(create(&path, total as u64));
    let barrier = Arc::new(Barrier::new(THREADS));
    let mut handles = Vec::with_capacity(THREADS);
    for t in 0..THREADS {
        let writer = Arc::clone(&writer);
        let barrier = Arc::clone(&barrier);
        let expected = Arc::clone(&expected);
        handles.push(thread::spawn(move || -> io::Result<()> {
            barrier.wait();
            let rounds: Vec<usize> = if t % 2 == 0 {
                (0..ROUNDS).collect()
            } else {
                (0..ROUNDS).rev().collect()
            };
            for r in rounds {
                let start = stripe_start(r, t);
                writer.write_at(start as u64, &expected[start..start + STRIPE])?;

                // A straddling write over the last owned byte must be rejected
                // without touching it, even while other threads are writing.
                match writer.write_at(total as u64 - 1, &[0xEE; 2]) {
                    Err(e) if e.kind() == ErrorKind::InvalidInput => {}
                    Err(e) => return Err(e),
                    Ok(()) => {
                        return Err(io::Error::new(
                            ErrorKind::Other,
                            "straddling write past EOF was accepted",
                        ))
                    }
                }
                writer.write_at(total as u64, &[])?;
            }
            Ok(())
        }));
    }
    join_all(handles);

    writer.sync_data().expect("sync_data after concurrent writes");
    assert_eq!(file_len(&path), total as u64, "concurrent writes changed length");
    assert_bytes_eq(&read_all(&path), &expected, "concurrent interleaved stripes");
}
