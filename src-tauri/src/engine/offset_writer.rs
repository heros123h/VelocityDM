//! Positional, bounds-checked writer for a preallocated download target
//! (CORE-03A).
//!
//! Not yet wired into the engine; exercised only by the standalone harness in
//! `offset_writer_tests.rs`.
//!
//! Contract (enforced by the tests):
//! - `create_new` creates the file exclusively: an existing file at `path` is
//!   never opened for writing, truncated or extended (`AlreadyExists`); missing
//!   parent directories are not created. On success the file's logical length
//!   is exactly `total`.
//! - `write_at` writes all of `bytes` starting at `offset`. A range where
//!   `offset + bytes.len()` overflows `u64` or exceeds `total` is rejected with
//!   `ErrorKind::InvalidInput` before any byte is written (no unsigned wrap).
//!   An empty slice is accepted for any `offset <= total`, including EOF.
//!   Writes never change the file length.
//! - All methods take `&self` and `OffsetWriter: Send + Sync`, so threads
//!   sharing an `Arc<OffsetWriter>` can write disjoint ranges concurrently and
//!   every byte lands at its own offset.
//! - `sync_data` flushes written file data to storage.
//!
//! Implementation notes:
//! - The file handle is owned by a `Mutex`; every write performs
//!   `seek(Start(offset))` followed by `write_all` while holding the same lock,
//!   so no two calls ever interleave on the shared OS file cursor.
//! - A poisoned lock is recovered rather than propagated as a panic: the only
//!   shared state is the file cursor, and every write re-seeks before writing,
//!   so a previous panic cannot misplace later bytes.
//! - If `set_len` fails after the file was created, the error is returned and
//!   the newly created file is left in place; this module never deletes or
//!   renames files.

use std::fs::{File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};

/// Exclusive writer for one preallocated file of fixed logical length.
#[derive(Debug)]
pub struct OffsetWriter {
    file: Mutex<File>,
    total: u64,
}

impl OffsetWriter {
    /// Creates `path` exclusively and preallocates it to `total` bytes.
    ///
    /// Fails with `AlreadyExists` if anything already exists at `path`, and
    /// with `NotFound` if the parent directory is missing (it is not created).
    pub fn create_new(path: &Path, total: u64) -> io::Result<Self> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)?;
        file.set_len(total)?;
        Ok(OffsetWriter {
            file: Mutex::new(file),
            total,
        })
    }

    /// Reopens an existing payload for resume (Milestone A): never creates,
    /// truncates or extends. `path` must be a regular file (not a symlink)
    /// whose current length is exactly `total`, otherwise `InvalidData`.
    pub fn open_existing(path: &Path, total: u64) -> io::Result<Self> {
        let meta = std::fs::symlink_metadata(path)?;
        if !meta.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "staged payload is not a regular file",
            ));
        }
        let file = OpenOptions::new().write(true).open(path)?;
        if file.metadata()?.len() != total {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "staged payload length differs from the expected total",
            ));
        }
        Ok(OffsetWriter {
            file: Mutex::new(file),
            total,
        })
    }

    /// Logical length fixed at creation.
    pub fn total(&self) -> u64 {
        self.total
    }

    /// Writes `bytes` at `offset`; the whole range must lie within `total`.
    ///
    /// Out-of-range or overflowing ranges are rejected with `InvalidInput`
    /// before the file is touched. An empty slice at any `offset <= total`
    /// (including EOF) is a no-op success.
    pub fn write_at(&self, offset: u64, bytes: &[u8]) -> io::Result<()> {
        self.check_range(offset, bytes.len())?;
        if bytes.is_empty() {
            return Ok(());
        }

        let mut file = self.lock();
        file.seek(SeekFrom::Start(offset))?;
        file.write_all(bytes)
    }

    /// Flushes written data to storage.
    pub fn sync_data(&self) -> io::Result<()> {
        self.lock().sync_data()
    }

    /// Validates `[offset, offset + len)` against `total` without wrapping.
    fn check_range(&self, offset: u64, len: usize) -> io::Result<()> {
        let len = u64::try_from(len).map_err(|_| {
            invalid_input(format!(
                "write length {len} does not fit in u64 (offset {offset}, total {})",
                self.total
            ))
        })?;
        let end = offset.checked_add(len).ok_or_else(|| {
            invalid_input(format!(
                "write range overflows u64: offset {offset} + length {len} (total {})",
                self.total
            ))
        })?;
        if end > self.total {
            return Err(invalid_input(format!(
                "write range {offset}..{end} exceeds file length {}",
                self.total
            )));
        }
        Ok(())
    }

    fn lock(&self) -> MutexGuard<'_, File> {
        self.file.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn invalid_input(msg: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}
