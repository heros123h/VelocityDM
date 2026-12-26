//! No-replace publication of an already-synced staged artifact (CORE-08A).
//!
//! Internal publication primitive, not a public command. Wired into the
//! engine: `publish_synced_artifact` is the publication step of
//! [`download_and_publish`](super::download_publish::download_and_publish)
//! (CORE-08B), and the pure `validate_filename` also gates the
//! `suggestedFileName` reported by the `probe_url` adapter (CORE-09). The
//! contract below is pinned by the standalone harness in `finalize_tests.rs`.
//!
//! Contract (enforced by the tests):
//!
//! - `validate_filename(name)` is a pure check with no filesystem access. It
//!   accepts a conservative, Windows-safe, single-component ASCII file name:
//!   - length 1..=128 bytes;
//!   - first and last byte an ASCII letter or digit;
//!   - every other byte an ASCII letter, ASCII digit, `.`, `_` or `-`.
//!
//!   Consequently path separators (`/`, `\`), drive/stream colons, spaces,
//!   control bytes, other punctuation, non-ASCII characters (including
//!   lookalikes and superscript digits), `.`/`..`, and trailing dots or spaces
//!   are all rejected. In addition, a name whose *stem* — the bytes before the
//!   first `.`, or the whole name if there is none — equals a DOS reserved
//!   device name, compared ASCII case-insensitively, is rejected even when an
//!   extension follows: `CON`, `PRN`, `AUX`, `NUL`, `COM1`..`COM9`,
//!   `LPT1`..`LPT9` (so `con`, `Nul.txt` and `lpt9.tar.gz` are all rejected,
//!   while `CONSOLE`, `x.CON`, `COM10` and `NUL1` are accepted). `COM0` and
//!   `LPT0` are outside this list; the tests neither require nor forbid them.
//!   Every rejection is `ErrorKind::InvalidInput`.
//! - `publish_synced_artifact(source, destination_root, name)` first runs
//!   `validate_filename(name)`; an invalid name returns `InvalidInput` before
//!   any filesystem access (it never creates, opens, links or probes a path,
//!   even when `source` or `destination_root` is missing).
//! - For a valid name it performs exactly one `std::fs::hard_link(source,
//!   destination_root.join(name))` and on success returns that joined path.
//!   The hard link is the atomic no-replace primitive: if anything already
//!   exists at the destination (a regular file, including an earlier link to
//!   the same stage or a file with identical bytes, or a directory), the call
//!   fails and the existing entry is left untouched. Of concurrent publishes
//!   to the same name, at most one succeeds; the others fail
//!   (`AlreadyExists` for a regular-file collision, as reported by the OS).
//! - There is no existence pre-check, no retry, no cleanup, and no fallback to
//!   rename, copy, or overwrite. Every error after validation is the
//!   unmodified OS error from `fs::hard_link` (for example `NotFound` for a
//!   missing `destination_root` or `source`, or a cross-device /
//!   unsupported-filesystem error); nothing is created, removed or retried in
//!   response.
//! - `destination_root` is never created; `source` is never removed, renamed,
//!   truncated or written. After success the stage and the published name are
//!   two directory entries for the same file: writes through either are
//!   visible through both, so the caller must not modify the stage afterwards.
//!   Removing the stage entry later is the caller's lifecycle decision and
//!   does not affect the published file.
//!
//! Preconditions (trusted by the caller, not verified here):
//! - `source` is a trusted regular file whose contents were already flushed
//!   (`sync_all`/`sync_data`) by the caller and are no longer being written.
//! - `source` and `destination_root` are on the same volume, on a filesystem
//!   that supports hard links. Otherwise the OS error is returned as is.
//! - `destination_root` is an existing directory chosen and trusted by the
//!   caller.
//!
//! Explicit non-guarantees:
//! - **No crash durability of directory metadata.** Creating the link is a
//!   directory update; this module does not sync the destination directory
//!   (std has no portable way to do so, notably on Windows). After a power
//!   loss or OS crash the published name may be missing even though `Ok` was
//!   returned. `Ok` means "visible now", not "durable".
//! - **No defence in an attacker-writable directory.** If an untrusted party
//!   can write to `destination_root` (or to any of its ancestors, or swap it
//!   for a symlink/junction), it can race, pre-create or redirect the
//!   destination. That threat model is out of scope.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Maximum accepted file name length, in bytes (all accepted names are ASCII).
const MAX_NAME_LEN: usize = 128;

/// DOS reserved device stems, compared ASCII case-insensitively.
const RESERVED_STEMS: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", //
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", //
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Checks that `name` is a single conservative, Windows-safe ASCII file name.
///
/// Pure: performs no filesystem access. Rejections are `InvalidInput`. The
/// error message never echoes the (possibly long or hostile) input.
pub fn validate_filename(name: &str) -> io::Result<()> {
    let bytes = name.as_bytes();

    if bytes.is_empty() || bytes.len() > MAX_NAME_LEN {
        return Err(invalid_name("file name must be 1 to 128 bytes long"));
    }

    // Non-empty was checked above.
    let first = bytes[0];
    let last = bytes[bytes.len() - 1];
    if !first.is_ascii_alphanumeric() || !last.is_ascii_alphanumeric() {
        return Err(invalid_name(
            "file name must start and end with an ASCII letter or digit",
        ));
    }

    if !bytes.iter().all(|&b| is_allowed_byte(b)) {
        return Err(invalid_name(
            "file name may contain only ASCII letters, digits, '.', '_' and '-'",
        ));
    }

    // Stem: bytes before the first '.', or the whole name if there is none.
    // `split` always yields at least one item.
    let stem = name.split('.').next().unwrap_or(name);
    if RESERVED_STEMS
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
    {
        return Err(invalid_name(
            "file name stem is a reserved Windows device name",
        ));
    }

    Ok(())
}

/// Publishes the already-synced `source` as `destination_root/name` by
/// creating a hard link, never replacing an existing entry.
///
/// The name is validated before any filesystem access. After validation this
/// performs exactly one `fs::hard_link` call and returns its error unmodified:
/// no existence pre-check, no retry, no cleanup, no fallback. See the module
/// documentation for preconditions and explicit non-guarantees.
///
/// Returns the published path (`destination_root.join(name)`).
pub fn publish_synced_artifact(
    source: &Path,
    destination_root: &Path,
    name: &str,
) -> io::Result<PathBuf> {
    validate_filename(name)?;
    let destination = destination_root.join(name);
    fs::hard_link(source, &destination)?;
    Ok(destination)
}

/// Publishes an already-synced artifact, trying numbered names on collisions.
///
/// The original name is validated and tried first. On an `AlreadyExists`
/// error, try suffixes 1 through 999 before the last extension, or at the end
/// of a name without an extension. This bounds publication to 1,000 link
/// attempts and generated names to 134 bytes (128 plus " (999)").
/// Each attempt uses one hard link. Any other error, or the last collision,
/// is returned unchanged.
pub fn publish_numbered_synced_artifact(
    source: &Path,
    destination_root: &Path,
    validated_name: &str,
) -> io::Result<PathBuf> {
    const MAX_SUFFIX: usize = 999;

    match publish_synced_artifact(source, destination_root, validated_name) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        result => return result,
    }

    let (stem, extension) = match validated_name.rfind('.') {
        Some(dot) => validated_name.split_at(dot),
        None => (validated_name, ""),
    };
    for number in 1..MAX_SUFFIX {
        let destination = destination_root.join(format!("{stem} ({number}){extension}"));
        match fs::hard_link(source, &destination) {
            Ok(()) => return Ok(destination),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }

    let destination = destination_root.join(format!("{stem} ({MAX_SUFFIX}){extension}"));
    fs::hard_link(source, &destination)?;
    Ok(destination)
}

fn is_allowed_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')
}

fn invalid_name(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, reason)
}
