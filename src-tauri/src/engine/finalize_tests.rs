//! CORE-08A Wave 1 — synced-artifact publication tests (TDD RED).
//!
//! Standalone harness, not wired into Cargo yet. From the repository root:
//!
//! ```text
//! rustc --edition 2021 --test src-tauri/src/engine/finalize_tests.rs -o <out-dir>/finalize_tests
//! <out-dir>/finalize_tests
//! ```
//!
//! RED expectation against the Wave 1 stub: everything compiles and every
//! test fails because `validate_filename` and `publish_synced_artifact` return
//! `ErrorKind::Unsupported`. Tests whose main assertion is only "some error"
//! also include a positive control publish, so none of them pass vacuously.
//!
//! Fixtures: each test creates its own fresh, uniquely named directory under
//! the OS temp dir (`create_dir`, never reusing an existing one) holding a
//! `stage` subdirectory (synthetic, already-synced source files) and a `root`
//! subdirectory (the destination root). Both live in the same directory, so
//! they are on the same volume. The outer directory is a guard: anything an
//! incorrect implementation creates via a relative traversal such as `../esc`
//! still lands inside the test's own fixture. Names that would resolve
//! outside the fixture when joined (absolute paths, drive or UNC prefixes) are
//! only ever passed to the pure `validate_filename`, never to the publisher.
//! Payloads are small, synthetic and bounded. No permissions are changed and
//! no symlinks are created. Cleanup removes only registered paths, one at a
//! time and non-recursively (`remove_file` / `remove_dir`), then `stage`,
//! `root` and the fixture dir if they are empty; anything unexpected is left
//! in place.
//!
//! Not tested (explicit non-guarantees of the module): crash durability of
//! the directory entry, and behaviour in an attacker-writable root.

#[path = "finalize.rs"]
mod finalize;

use std::fmt::Debug;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use finalize::{publish_synced_artifact, validate_filename};

const STAGE_FILE: &str = "payload.vdmpart";
const MARKER: &[u8] = b"synthetic marker: pre-existing bytes must survive";
const SIZE: usize = 4096;
const MAX_NAME: usize = 128;

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

static FIXTURE_SEQ: AtomicU64 = AtomicU64::new(0);

/// A temp directory owned by one test, with `stage` and `root` subdirectories.
struct Fixture {
    dir: PathBuf,
    stage: PathBuf,
    root: PathBuf,
    cleanup: Vec<PathBuf>,
}

impl Fixture {
    /// `tag` is kept short so that fixture path + 128-byte name stays well
    /// within classic Windows path limits.
    fn new(tag: &str) -> Fixture {
        let base = std::env::temp_dir();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for _ in 0..16 {
            let seq = FIXTURE_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = base.join(format!(
                "vdm-fin-{tag}-{}-{nanos}-{seq}",
                std::process::id()
            ));
            match fs::create_dir(&dir) {
                Ok(()) => {
                    let stage = dir.join("stage");
                    let root = dir.join("root");
                    for sub in [&stage, &root] {
                        fs::create_dir(sub).unwrap_or_else(|e| {
                            panic!("cannot create fixture subdir {}: {e}", sub.display())
                        });
                    }
                    return Fixture {
                        dir,
                        stage,
                        root,
                        cleanup: Vec::new(),
                    };
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("cannot create fixture dir {}: {e}", dir.display()),
            }
        }
        panic!("could not create a unique fixture dir for {tag}");
    }

    /// Registers `path` for cleanup. Paths are removed in reverse order of
    /// registration, so register a directory before anything inside it.
    fn track(&mut self, path: PathBuf) -> PathBuf {
        self.cleanup.push(path.clone());
        path
    }

    /// Creates a new synthetic stage file inside `stage` with `create_new`,
    /// writes `bytes` and syncs it, mirroring an already-synced staged part.
    fn stage_file(&mut self, file: &str, bytes: &[u8]) -> PathBuf {
        let path = self.stage.join(file);
        let path = self.track(path);
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap_or_else(|e| panic!("cannot create stage file {}: {e}", path.display()));
        f.write_all(bytes)
            .unwrap_or_else(|e| panic!("cannot write stage file {}: {e}", path.display()));
        f.sync_all()
            .unwrap_or_else(|e| panic!("cannot sync stage file {}: {e}", path.display()));
        path
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for path in self.cleanup.iter().rev() {
            // At most one of these applies; both are non-recursive. Removing a
            // published link removes only that directory entry.
            let _ = fs::remove_file(path);
            let _ = fs::remove_dir(path);
        }
        let _ = fs::remove_dir(&self.stage);
        let _ = fs::remove_dir(&self.root);
        let _ = fs::remove_dir(&self.dir);
    }
}

fn publish_ok(source: &Path, root: &Path, name: &str) -> PathBuf {
    publish_synced_artifact(source, root, name).unwrap_or_else(|e| {
        panic!(
            "publish({}, {}, {name:?}) failed: {e} ({:?})",
            source.display(),
            root.display(),
            e.kind()
        )
    })
}

fn expect_err<T: Debug>(result: io::Result<T>, kind: ErrorKind, what: &str) -> io::Error {
    match result {
        Ok(v) => panic!("{what}: expected {kind:?}, got Ok({v:?})"),
        Err(e) => {
            assert_eq!(e.kind(), kind, "{what}: wrong error kind ({e})");
            e
        }
    }
}

fn expect_any_err<T: Debug>(result: io::Result<T>, what: &str) -> io::Error {
    match result {
        Ok(v) => panic!("{what}: expected an error, got Ok({v:?})"),
        Err(e) => e,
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

fn names<S: AsRef<str>>(list: &[S]) -> Vec<String> {
    let mut v: Vec<String> = list.iter().map(|s| s.as_ref().to_string()).collect();
    v.sort();
    v
}

fn read_all(path: &Path) -> Vec<u8> {
    fs::read(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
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

/// Pairs a stage file with the bytes it must still hold.
fn staged<'a>(path: &'a Path, bytes: &'a [u8]) -> Option<(&'a Path, &'a [u8])> {
    Some((path, bytes))
}

/// Asserts that the fixture still has only `root` and `stage`, that `root`
/// holds exactly `root_names`, that `stage` holds exactly `stage_names`, and
/// that `source` (if given) still exists with the given bytes.
fn assert_layout(
    fx: &Fixture,
    root_names: &[&str],
    stage_names: &[&str],
    source: Option<(&Path, &[u8])>,
    ctx: &str,
) {
    assert_eq!(
        entries(&fx.dir),
        names(&["root", "stage"]),
        "{ctx}: nothing may appear beside root and stage"
    );
    assert_eq!(entries(&fx.root), names(root_names), "{ctx}: root entries");
    assert_eq!(entries(&fx.stage), names(stage_names), "{ctx}: stage entries");
    if let Some((path, bytes)) = source {
        assert!(path.is_file(), "{ctx}: stage file must still exist");
        assert_bytes_eq(&read_all(path), bytes, &format!("{ctx}: stage bytes"));
    }
}

// ---------------------------------------------------------------------------
// Name sets
// ---------------------------------------------------------------------------

/// DOS reserved device stems named by the contract.
fn reserved_stems() -> Vec<String> {
    let mut stems: Vec<String> = ["CON", "PRN", "AUX", "NUL"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    for d in 1..=9 {
        stems.push(format!("COM{d}"));
        stems.push(format!("LPT{d}"));
    }
    stems
}

fn alternate_case(s: &str, upper_first: bool) -> String {
    s.chars()
        .enumerate()
        .map(|(i, c)| {
            if (i % 2 == 0) == upper_first {
                c.to_ascii_uppercase()
            } else {
                c.to_ascii_lowercase()
            }
        })
        .collect()
}

/// Reserved stems in several cases, bare and with extensions.
fn reserved_names() -> Vec<String> {
    let mut out = Vec::new();
    for stem in reserved_stems() {
        let lower = stem.to_ascii_lowercase();
        let mixed = alternate_case(&stem, true);
        let mixed2 = alternate_case(&stem, false);
        out.push(stem.clone());
        out.push(lower.clone());
        out.push(mixed.clone());
        out.push(mixed2.clone());
        out.push(format!("{stem}.txt"));
        out.push(format!("{lower}.tar.gz"));
        out.push(format!("{mixed}.a"));
        out.push(format!("{mixed2}.{stem}"));
        out.push(format!("{lower}.0"));
    }
    out
}

/// Names that resemble reserved devices but whose stem is not reserved.
/// No two differ only by case (Windows filesystems are case-insensitive).
fn reserved_lookalikes() -> Vec<String> {
    [
        "CONSOLE",
        "CONSOLE.txt",
        "CON1",
        "CON_1.txt",
        "xCON",
        "x.CON",
        "x.nul",
        "data.aux.txt",
        "COM",
        "COM10",
        "COM10.txt",
        "COMA",
        "LPT",
        "LPT10.log",
        "LPTX.bin",
        "NULL",
        "NUL1",
        "AUXX.txt",
        "aux_.txt",
        "PRNT",
        "PRN-1",
        "nul-device.txt",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// Names the contract accepts. No two differ only by case.
fn valid_names() -> Vec<String> {
    let mut v: Vec<String> = [
        "a",
        "Z",
        "0",
        "9",
        "ab",
        "a1",
        "Z9",
        "a.b",
        "a_b",
        "a-b",
        "a..b",
        "a._-b",
        "A_b-C.9",
        "file.txt",
        "archive.tar.gz",
        "README",
        "v1.2.3",
        "Report_2026-12-24.pdf",
        "0.0",
        "q.r.s.t",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    v.extend(reserved_lookalikes());
    // Length boundary: exactly 128 bytes.
    v.push("m".repeat(MAX_NAME));
    v.push(format!("b{}.txt", "c".repeat(MAX_NAME - 5)));
    v.push(format!("0{}9", "_".repeat(MAX_NAME - 2)));
    v.push(format!("k{}y", ".".repeat(MAX_NAME - 2)));
    v
}

/// Names the contract rejects that are still safe to pass to the publisher:
/// joined onto `root` they resolve inside `root` or, via one `..`, into the
/// test's guard directory (`esc`).
fn invalid_names() -> Vec<String> {
    let mut v: Vec<String> = [
        // Empty, dots, and boundary bytes.
        "",
        ".",
        "..",
        "...",
        ".a",
        "a.",
        ".hidden",
        "a.txt.",
        "a..",
        "_a",
        "a_",
        "-a",
        "a-",
        "_",
        "-",
        // Whitespace and control bytes.
        " ",
        " a",
        "a ",
        "a b",
        "a.txt ",
        "a\t",
        "a\tb",
        "a\nb",
        "a\r",
        "\0",
        "a\0",
        "a\0b",
        "a\u{7f}b",
        // Separators and relative traversal.
        "a/b",
        "a\\b",
        "a/",
        "a\\",
        "../esc",
        "..\\esc",
        "sub/../../esc",
        "sub\\..\\..\\esc",
        // Colons (streams), kept away from single-letter drive prefixes.
        "ab:c",
        "name:stream",
        "abc:",
        "file.txt::$DATA",
        // Windows-forbidden punctuation.
        "a<b",
        "a>b",
        "a\"b",
        "a|b",
        "a?b",
        "a*b",
        "a*",
        "?",
        // Other ASCII punctuation outside the allowed set.
        "a+b",
        "a,b",
        "a;b",
        "a=b",
        "a[b]",
        "a{b}",
        "a(b)",
        "a'b",
        "a`b",
        "a~1",
        "a!b",
        "a@b",
        "a#b",
        "a$b",
        "a%b",
        "a^b",
        "a&b",
        "%2e%2e",
        // Non-ASCII: accents, lookalikes, invisible and separator-like chars.
        "\u{e9}",
        "caf\u{e9}.txt",
        "\u{430}bc",
        "abc\u{200b}",
        "\u{ff41}bc",
        "COM\u{b9}",
        "LPT\u{b2}.txt",
        "a\u{2024}b",
        "a\u{ff0e}b",
        "a\u{2215}b",
        "a\u{ff0f}b",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    v.extend(reserved_names());
    // Length boundary: 129+ bytes.
    v.push("m".repeat(MAX_NAME + 1));
    v.push(format!("b{}.txt", "c".repeat(MAX_NAME - 4)));
    v.push("m".repeat(300));
    v
}

/// Invalid names that, joined onto a root, could resolve outside the test
/// fixture. Passed only to the pure `validate_filename`.
fn validate_only_invalid_names() -> Vec<String> {
    [
        "/",
        "\\",
        "/abs",
        "\\abs",
        "/..",
        "\\..",
        "C:",
        "c:",
        "C:x",
        "a:b",
        "C:\\x",
        "C:/x",
        "\\\\?\\C:\\x",
        "\\\\.\\NUL",
        "\\\\server\\share",
        "//server/share",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

// ---------------------------------------------------------------------------
// validate_filename: pure checks
// ---------------------------------------------------------------------------

#[test]
fn validate_accepts_every_name_shape_the_contract_allows() {
    for name in valid_names() {
        if let Err(e) = validate_filename(&name) {
            panic!("name {name:?} must be accepted, got {e} ({:?})", e.kind());
        }
    }
}

#[test]
fn validate_rejects_names_outside_the_contract() {
    for name in invalid_names()
        .into_iter()
        .chain(validate_only_invalid_names())
    {
        expect_err(
            validate_filename(&name),
            ErrorKind::InvalidInput,
            &format!("name {name:?}"),
        );
    }
}

#[test]
fn validate_rejects_reserved_device_stems_case_insensitively_even_with_extension() {
    for name in reserved_names() {
        expect_err(
            validate_filename(&name),
            ErrorKind::InvalidInput,
            &format!("reserved name {name:?}"),
        );
    }
    for name in reserved_lookalikes() {
        if let Err(e) = validate_filename(&name) {
            panic!("lookalike {name:?} is not reserved and must be accepted, got {e} ({:?})", e.kind());
        }
    }
}

#[test]
fn validate_enforces_the_128_byte_limit() {
    let at_limit = [
        "m".repeat(MAX_NAME),
        format!("b{}.txt", "c".repeat(MAX_NAME - 5)),
        format!("0{}9", "-".repeat(MAX_NAME - 2)),
    ];
    for name in &at_limit {
        assert_eq!(name.len(), MAX_NAME);
        if let Err(e) = validate_filename(name) {
            panic!("{}-byte name must be accepted, got {e} ({:?})", name.len(), e.kind());
        }
    }
    let over_limit = [
        "m".repeat(MAX_NAME + 1),
        format!("b{}.txt", "c".repeat(MAX_NAME - 4)),
        format!("0{}9", "-".repeat(MAX_NAME - 1)),
        "m".repeat(4096),
    ];
    for name in &over_limit {
        assert!(name.len() > MAX_NAME);
        expect_err(
            validate_filename(name),
            ErrorKind::InvalidInput,
            &format!("{}-byte name", name.len()),
        );
    }
}

// ---------------------------------------------------------------------------
// publish_synced_artifact: invalid names never touch the filesystem
// ---------------------------------------------------------------------------

#[test]
fn publish_rejects_invalid_names_without_touching_anything() {
    let mut fx = Fixture::new("inv");
    let root = fx.root.clone();
    let esc = fx.dir.join("esc");
    fx.track(esc);
    let bytes = pattern(SIZE, 1);
    let src = fx.stage_file(STAGE_FILE, &bytes);

    for name in invalid_names() {
        expect_err(
            publish_synced_artifact(&src, &root, &name),
            ErrorKind::InvalidInput,
            &format!("name {name:?}"),
        );
        assert_layout(
            &fx,
            &[],
            &[STAGE_FILE],
            staged(&src, &bytes),
            &format!("after rejecting {name:?}"),
        );
    }
}

#[test]
fn publish_checks_the_name_before_the_root_or_the_source() {
    let mut fx = Fixture::new("inv-miss");
    let missing_root = fx.dir.join("absent-root");
    fx.track(missing_root.clone());
    let esc = fx.dir.join("esc");
    fx.track(esc);
    let missing_src = fx.stage.join("absent.vdmpart");
    fx.track(missing_src.clone());
    let bytes = pattern(SIZE, 2);
    let src = fx.stage_file(STAGE_FILE, &bytes);
    let root = fx.root.clone();

    // A missing root or source would give NotFound from the OS; InvalidInput
    // proves the name is checked first.
    let cases: [(&str, &Path, &Path); 3] = [
        ("missing root", &src, &missing_root),
        ("missing source", &missing_src, &root),
        ("missing root and source", &missing_src, &missing_root),
    ];
    for (label, source, dest_root) in cases {
        for name in invalid_names() {
            expect_err(
                publish_synced_artifact(source, dest_root, &name),
                ErrorKind::InvalidInput,
                &format!("{label}, name {name:?}"),
            );
        }
        assert!(!missing_root.exists(), "{label}: missing root was created");
        assert!(!missing_src.exists(), "{label}: missing source was created");
        assert_layout(&fx, &[], &[STAGE_FILE], staged(&src, &bytes), label);
    }
}

// ---------------------------------------------------------------------------
// Successful publication
// ---------------------------------------------------------------------------

#[test]
fn publish_creates_named_link_and_keeps_the_stage() {
    let mut fx = Fixture::new("ok");
    let root = fx.root.clone();
    let bytes = pattern(SIZE, 3);
    let src = fx.stage_file(STAGE_FILE, &bytes);
    let sibling = fx.track(root.join("user-marker.txt"));
    fs::write(&sibling, MARKER).expect("seed sibling marker");
    let expected = fx.track(root.join("movie.part1.bin"));

    let published = publish_ok(&src, &root, "movie.part1.bin");
    assert_eq!(published, expected, "returned path must be root.join(name)");
    assert!(published.is_file(), "published entry must be a regular file");
    assert_bytes_eq(&read_all(&published), &bytes, "published bytes");
    assert_layout(
        &fx,
        &["movie.part1.bin", "user-marker.txt"],
        &[STAGE_FILE],
        staged(&src, &bytes),
        "after publish",
    );
    assert_bytes_eq(&read_all(&sibling), MARKER, "sibling marker");
}

#[test]
fn published_entry_is_a_hard_link_not_a_copy() {
    let mut fx = Fixture::new("link");
    let root = fx.root.clone();
    let original = pattern(SIZE, 4);
    let src = fx.stage_file(STAGE_FILE, &original);
    fx.track(root.join("shared.bin"));

    let published = publish_ok(&src, &root, "shared.bin");
    assert_bytes_eq(&read_all(&published), &original, "published bytes");

    // Test-only probe: production callers must not touch the stage after
    // publication. A copy (or rename + copy-back) would not observe this.
    let update = b"rewritten through the stage path";
    {
        let mut f = OpenOptions::new()
            .write(true)
            .open(&src)
            .expect("reopen stage for the link probe");
        f.write_all(update).expect("write link probe");
        f.sync_all().expect("sync link probe");
    }
    let mut expected = original.clone();
    expected[..update.len()].copy_from_slice(update);
    assert_bytes_eq(
        &read_all(&published),
        &expected,
        "published entry must share content with the stage",
    );
    assert_layout(&fx, &["shared.bin"], &[STAGE_FILE], staged(&src, &expected), "after probe");
}

#[test]
fn publish_accepts_every_valid_name_and_creates_only_those_entries() {
    let mut fx = Fixture::new("valid");
    let root = fx.root.clone();
    let bytes = pattern(512, 5);
    let src = fx.stage_file(STAGE_FILE, &bytes);
    let valid = valid_names();

    for name in &valid {
        let expected = fx.track(root.join(name));
        let published = publish_ok(&src, &root, name);
        assert_eq!(published, expected, "name {name:?}: returned path");
        assert_bytes_eq(&read_all(&published), &bytes, &format!("name {name:?}: bytes"));
    }
    let valid_refs: Vec<&str> = valid.iter().map(String::as_str).collect();
    assert_layout(&fx, &valid_refs, &[STAGE_FILE], staged(&src, &bytes), "after all publishes");
}

#[test]
fn publish_of_zero_length_stage_succeeds() {
    let mut fx = Fixture::new("empty");
    let root = fx.root.clone();
    let src = fx.stage_file(STAGE_FILE, b"");
    fx.track(root.join("empty.bin"));

    let published = publish_ok(&src, &root, "empty.bin");
    assert_bytes_eq(&read_all(&published), b"", "published empty bytes");
    assert_layout(&fx, &["empty.bin"], &[STAGE_FILE], staged(&src, b""), "after publish");
}

#[test]
fn same_stage_can_be_published_under_distinct_names() {
    let mut fx = Fixture::new("multi");
    let root = fx.root.clone();
    let bytes = pattern(SIZE, 6);
    let src = fx.stage_file(STAGE_FILE, &bytes);
    // "out" is a prefix of "out.bin" and "out.bin.1": the entries must differ.
    let list = ["out", "out.bin", "out.bin.1"];
    for name in list {
        fx.track(root.join(name));
        let published = publish_ok(&src, &root, name);
        assert_bytes_eq(&read_all(&published), &bytes, &format!("name {name:?}: bytes"));
        assert!(src.is_file(), "name {name:?}: stage must remain after publish");
    }
    assert_layout(&fx, &list, &[STAGE_FILE], staged(&src, &bytes), "after publishes");
}

// ---------------------------------------------------------------------------
// No replace: existing destinations are never touched
// ---------------------------------------------------------------------------

#[test]
fn refuses_existing_regular_file_and_leaves_it_untouched() {
    let mut fx = Fixture::new("exist");
    let root = fx.root.clone();
    let bytes = pattern(SIZE, 7);
    let src = fx.stage_file(STAGE_FILE, &bytes);

    // Includes a pre-existing file whose bytes equal the stage: still refused.
    let cases: [(&str, &[u8]); 3] = [
        ("taken-marker.bin", MARKER),
        ("taken-empty.bin", b""),
        ("taken-same.bin", &bytes),
    ];
    for (name, content) in cases {
        let dest = fx.track(root.join(name));
        fs::write(&dest, content).expect("seed pre-existing destination");
        expect_err(
            publish_synced_artifact(&src, &root, name),
            ErrorKind::AlreadyExists,
            &format!("existing file {name:?}"),
        );
        assert!(dest.is_file(), "{name:?}: existing file must remain a file");
        assert_bytes_eq(&read_all(&dest), content, &format!("existing file {name:?}"));
    }

    // The probe below rewrites the stage; a pre-existing file that had been
    // silently replaced by a link would change with it.
    {
        let mut f = OpenOptions::new()
            .write(true)
            .open(&src)
            .expect("reopen stage for the replace probe");
        f.write_all(b"probe").expect("write replace probe");
    }
    for (name, content) in cases {
        assert_bytes_eq(
            &read_all(&root.join(name)),
            content,
            &format!("existing file {name:?} after stage rewrite"),
        );
    }
    let mut stage_now = bytes.clone();
    stage_now[..5].copy_from_slice(b"probe");
    assert_layout(
        &fx,
        &["taken-empty.bin", "taken-marker.bin", "taken-same.bin"],
        &[STAGE_FILE],
        staged(&src, &stage_now),
        "after refusals",
    );
}

#[test]
fn refuses_republishing_over_its_own_earlier_link() {
    let mut fx = Fixture::new("again");
    let root = fx.root.clone();
    let first = pattern(SIZE, 8);
    let other = pattern(SIZE, 9);
    let src = fx.stage_file(STAGE_FILE, &first);
    let src2 = fx.stage_file("second.vdmpart", &other);
    fx.track(root.join("once.bin"));

    let published = publish_ok(&src, &root, "once.bin");
    expect_err(
        publish_synced_artifact(&src, &root, "once.bin"),
        ErrorKind::AlreadyExists,
        "same stage, same name",
    );
    expect_err(
        publish_synced_artifact(&src2, &root, "once.bin"),
        ErrorKind::AlreadyExists,
        "other stage, same name",
    );
    assert_bytes_eq(&read_all(&published), &first, "first publication bytes");
    assert_bytes_eq(&read_all(&src2), &other, "second stage bytes");
    assert_layout(
        &fx,
        &["once.bin"],
        &[STAGE_FILE, "second.vdmpart"],
        staged(&src, &first),
        "after refusals",
    );
}

#[test]
fn refuses_existing_directory_at_destination() {
    let mut fx = Fixture::new("dircol");
    let root = fx.root.clone();
    let bytes = pattern(SIZE, 10);
    let src = fx.stage_file(STAGE_FILE, &bytes);

    // Positive control, so this test cannot pass against a stub.
    fx.track(root.join("control.bin"));
    publish_ok(&src, &root, "control.bin");

    let dir = fx.track(root.join("occupied"));
    fs::create_dir(&dir).expect("seed directory at destination");
    let marker = fx.track(dir.join("keep.marker"));
    fs::write(&marker, MARKER).expect("seed marker inside directory");

    // The OS decides the exact kind for a directory collision.
    expect_any_err(
        publish_synced_artifact(&src, &root, "occupied"),
        "directory at destination",
    );
    assert!(dir.is_dir(), "existing directory must remain a directory");
    assert_eq!(entries(&dir), names(&["keep.marker"]), "directory entries");
    assert_bytes_eq(&read_all(&marker), MARKER, "marker inside directory");
    assert_layout(
        &fx,
        &["control.bin", "occupied"],
        &[STAGE_FILE],
        staged(&src, &bytes),
        "after refusal",
    );
}

fn publish_numbered_for_test(source: &Path, root: &Path, name: &str) -> io::Result<PathBuf> {
    finalize::publish_numbered_synced_artifact(source, root, name)
}

#[test]
fn finalize_numbered_publish_preserves_existing_and_uses_next_suffix() {
    let mut fx = Fixture::new("num");
    let staged_bytes = pattern(SIZE, 13);
    let source = fx.stage_file("archive.vdmpart", &staged_bytes);
    let first = fx.track(fx.root.join("archive.bin"));
    let second = fx.track(fx.root.join("archive (1).bin"));
    let expected = fx.track(fx.root.join("archive (2).bin"));
    let second_marker = b"synthetic marker: first numbered file must survive";
    fs::write(&first, MARKER).expect("write archive.bin sentinel");
    fs::write(&second, second_marker).expect("write archive (1).bin sentinel");

    let published = publish_numbered_for_test(&source, &fx.root, "archive.bin")
        .expect("CORE10_NUMBERED_PUBLISH_RED");

    assert_eq!(published, expected);
    assert_bytes_eq(&read_all(&published), &staged_bytes, "numbered publish bytes");
    assert_bytes_eq(&read_all(&first), MARKER, "archive.bin sentinel");
    assert_bytes_eq(&read_all(&second), second_marker, "archive (1).bin sentinel");
}

#[test]
fn simultaneous_publishes_of_one_name_have_exactly_one_winner() {
    const ROUNDS: usize = 16;
    let mut fx = Fixture::new("race");
    let root = fx.root.clone();
    let bytes_a = pattern(SIZE, 11);
    let bytes_b = pattern(SIZE, 12);
    let src_a = fx.stage_file("racer-a.vdmpart", &bytes_a);
    let src_b = fx.stage_file("racer-b.vdmpart", &bytes_b);
    let mut published_names = Vec::with_capacity(ROUNDS);

    for round in 0..ROUNDS {
        let name = format!("race-{round}.bin");
        let dest = fx.track(root.join(&name));
        let barrier = Arc::new(Barrier::new(2));
        let mut handles = Vec::with_capacity(2);
        for src in [src_a.clone(), src_b.clone()] {
            let root = root.clone();
            let name = name.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || -> io::Result<PathBuf> {
                barrier.wait();
                publish_synced_artifact(&src, &root, &name)
            }));
        }

        let mut winners = Vec::new();
        for (t, handle) in handles.into_iter().enumerate() {
            match handle
                .join()
                .unwrap_or_else(|_| panic!("round {round}: racer {t} panicked"))
            {
                Ok(path) => winners.push((t, path)),
                Err(e) => assert_eq!(
                    e.kind(),
                    ErrorKind::AlreadyExists,
                    "round {round}: racer {t}: loser must see AlreadyExists ({e})"
                ),
            }
        }
        assert_eq!(winners.len(), 1, "round {round}: exactly one racer must win");
        let (winner, path) = &winners[0];
        assert_eq!(path, &dest, "round {round}: winner path");
        let expected = if *winner == 0 { &bytes_a } else { &bytes_b };
        assert_bytes_eq(
            &read_all(&dest),
            expected,
            &format!("round {round}: destination must hold the winner's bytes"),
        );
        published_names.push(name);
    }

    assert_bytes_eq(&read_all(&src_a), &bytes_a, "racer-a stage after races");
    assert_bytes_eq(&read_all(&src_b), &bytes_b, "racer-b stage after races");
    let refs: Vec<&str> = published_names.iter().map(String::as_str).collect();
    assert_layout(
        &fx,
        &refs,
        &["racer-a.vdmpart", "racer-b.vdmpart"],
        None,
        "after races",
    );
}

// ---------------------------------------------------------------------------
// Root and source failures: errors only, nothing created or removed
// ---------------------------------------------------------------------------

#[test]
fn missing_root_is_not_created() {
    let mut fx = Fixture::new("noroot");
    let missing = fx.dir.join("absent-root");
    fx.track(missing.clone());
    fx.track(missing.join("out.bin"));
    let bytes = pattern(SIZE, 13);
    let src = fx.stage_file(STAGE_FILE, &bytes);

    expect_err(
        publish_synced_artifact(&src, &missing, "out.bin"),
        ErrorKind::NotFound,
        "missing root",
    );
    assert!(!missing.exists(), "publish must not create the root");
    assert_layout(&fx, &[], &[STAGE_FILE], staged(&src, &bytes), "after missing root");
}

#[test]
fn root_that_is_a_regular_file_is_refused() {
    let mut fx = Fixture::new("fileroot");
    let root = fx.root.clone();
    let bytes = pattern(SIZE, 14);
    let src = fx.stage_file(STAGE_FILE, &bytes);

    // Positive control, so this test cannot pass against a stub.
    fx.track(root.join("control.bin"));
    publish_ok(&src, &root, "control.bin");

    let file_root = fx.track(root.join("not-a-dir.txt"));
    fs::write(&file_root, MARKER).expect("seed regular file used as root");
    fx.track(file_root.join("out.bin"));

    expect_any_err(
        publish_synced_artifact(&src, &file_root, "out.bin"),
        "regular file as destination root",
    );
    assert!(file_root.is_file(), "file used as root must remain a file");
    assert_bytes_eq(&read_all(&file_root), MARKER, "file used as root");
    assert_layout(
        &fx,
        &["control.bin", "not-a-dir.txt"],
        &[STAGE_FILE],
        staged(&src, &bytes),
        "after refusal",
    );
}

#[test]
fn missing_source_creates_nothing() {
    let mut fx = Fixture::new("nosrc");
    let root = fx.root.clone();
    let missing = fx.stage.join("absent.vdmpart");
    fx.track(missing.clone());
    fx.track(root.join("out.bin"));

    expect_err(
        publish_synced_artifact(&missing, &root, "out.bin"),
        ErrorKind::NotFound,
        "missing source",
    );
    assert!(!missing.exists(), "missing source must not be created");
    assert_layout(&fx, &[], &[], None, "after missing source");
}
