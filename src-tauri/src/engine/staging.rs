//! Per-download private staging directory (CORE-03B).
//!
//! Not yet wired into the engine; exercised only by the standalone harness in
//! `staging_tests.rs`.
//!
//! Contract (enforced by the tests):
//! - Trust model: the caller passes an already trusted, existing `root`
//!   directory. This module does not defend a hostile root boundary: races
//!   from untrusted writers inside the caller-controlled root are out of
//!   scope. The root itself is never created (`NotFound` if it is missing),
//!   and its permissions are never changed.
//! - `id` must be a single token of 1..=64 bytes, each an ASCII lowercase
//!   letter, ASCII digit or `-`, whose first and last bytes are a letter or
//!   digit. Any other `id` is rejected with `ErrorKind::InvalidInput` before
//!   any filesystem access, so a rejected `id` never creates, opens or probes
//!   a path.
//! - The staging directory is `root.join(format!(".velocitydm-{id}"))`,
//!   claimed with a single atomic, non-recursive `fs::create_dir`. Anything
//!   already at that path — a directory (even an empty one) or a regular
//!   file — is never reused, opened or modified: `create` fails with
//!   `AlreadyExists`. Concurrent `create` calls for the same `id` therefore
//!   yield exactly one owner.
//! - The payload is `payload.vdmpart` inside the claimed directory, created
//!   with `OffsetWriter::create_new` and preallocated to `total` bytes.
//!   `path()` returns this payload file path; its parent is the staging
//!   directory.
//! - If allocation fails after the directory was claimed, the error is
//!   returned and only the newly owned staging artifact (the directory and
//!   whatever was created inside it) is left in place for explicitly scoped
//!   lifecycle handling. Nothing is deleted automatically, including when a
//!   `StagedPart` is dropped; a leftover artifact is never reused.
//! - Out of scope here: publishing/finalization, cleanup, symlink handling.
//!
//! Implementation notes:
//! - Apart from `InvalidInput` for a rejected `id`, every error is the
//!   unmodified OS error from `fs::create_dir` or `OffsetWriter::create_new`.
//!   The `AlreadyExists` collisions above are what the OS reports for the
//!   tested cases (an existing directory or regular file); for other kinds of
//!   pre-existing entries this module simply forwards whatever the OS returns.
//! - Exclusivity rests on the OS's atomic directory creation within a trusted
//!   root. This is not a defence against hostile concurrent writers inside the
//!   root, and it is not a resume mechanism: a leftover artifact is refused,
//!   never reopened.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use super::offset_writer::OffsetWriter;

/// File name of the payload inside the staging directory.
const PAYLOAD_FILE: &str = "payload.vdmpart";

/// Prefix of the staging directory name inside `root`.
const STAGING_PREFIX: &str = ".velocitydm-";

/// Maximum length of a download identifier, in bytes.
const MAX_ID_LEN: usize = 64;

/// An exclusively created staging directory holding one preallocated payload.
#[derive(Debug)]
pub struct StagedPart {
    path: PathBuf,
    writer: OffsetWriter,
}

impl StagedPart {
    /// Claims `root/.velocitydm-{id}` and creates `payload.vdmpart` inside it,
    /// preallocated to `total` bytes.
    ///
    /// The `id` is validated before any filesystem access. The root must
    /// already exist; it is never created. Anything already at the staging
    /// path is left untouched and the OS error from `create_dir` is returned.
    /// If creating or preallocating the payload fails, the claimed directory
    /// (and whatever was created inside it) is left in place.
    pub fn create(root: &Path, id: &str, total: u64) -> io::Result<Self> {
        validate_id(id)?;

        let dir = root.join(format!("{STAGING_PREFIX}{id}"));
        fs::create_dir(&dir)?;

        let path = dir.join(PAYLOAD_FILE);
        let writer = OffsetWriter::create_new(&path, total)?;
        Ok(StagedPart { path, writer })
    }

    /// Reopens an existing stage for resume (Milestone A). The `id` is
    /// validated first; the staging entry must be a real directory (not a
    /// symlink/junction) and its payload a regular file of exactly `total`
    /// bytes (`InvalidData` otherwise). Nothing is created or truncated.
    pub fn reopen(root: &Path, id: &str, total: u64) -> io::Result<Self> {
        let dir = Self::directory(root, id)?;
        if !fs::symlink_metadata(&dir)?.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "staging entry is not a directory",
            ));
        }
        let path = dir.join(PAYLOAD_FILE);
        let writer = OffsetWriter::open_existing(&path, total)?;
        Ok(StagedPart { path, writer })
    }

    /// `root/.velocitydm-{id}` after validating `id` (no filesystem access).
    pub fn directory(root: &Path, id: &str) -> io::Result<PathBuf> {
        validate_id(id)?;
        Ok(root.join(format!("{STAGING_PREFIX}{id}")))
    }

    /// Removes only this module's own artifact for `id`: the payload file and
    /// then the (now empty) staging directory. Missing entries are fine; a
    /// directory that still holds anything else is left in place.
    pub fn remove(root: &Path, id: &str) -> io::Result<()> {
        let dir = Self::directory(root, id)?;
        match fs::remove_file(dir.join(PAYLOAD_FILE)) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        match fs::remove_dir(&dir) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Path of the payload file (`<root>/.velocitydm-{id}/payload.vdmpart`).
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Positional writer for the payload file.
    pub fn writer(&self) -> &OffsetWriter {
        &self.writer
    }
}

/// Accepts 1..=64 bytes of `[a-z0-9-]` whose first and last bytes are an
/// ASCII lowercase letter or digit. Pure string check; touches no path.
fn validate_id(id: &str) -> io::Result<()> {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_ID_LEN {
        return Err(invalid_id(format!(
            "download id must be 1..={MAX_ID_LEN} bytes, got {}",
            bytes.len()
        )));
    }
    if let Some(pos) = bytes
        .iter()
        .position(|&b| !(b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'))
    {
        return Err(invalid_id(format!(
            "download id contains a byte outside [a-z0-9-] at index {pos}"
        )));
    }
    if bytes[0] == b'-' || bytes[bytes.len() - 1] == b'-' {
        return Err(invalid_id(
            "download id must start and end with a lowercase letter or digit".to_string(),
        ));
    }
    Ok(())
}

fn invalid_id(msg: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}
