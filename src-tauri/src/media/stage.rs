//! Media staging and per-run work directories.
//!
//! - Stage: `<save dir>\.velocitydm-m-<id>\` (same volume as the
//!   destination, so publication is a no-replace hard link). Every
//!   intermediate and the final file live here until they are verified and
//!   published; nothing partial is ever written under the destination name.
//! - Work dir: `<app local data>\run\<id>\` — working directory and
//!   `TEMP`/`TMP` of the sidecars. App-owned, never `%TEMP%`.
//!
//! Removal only touches these app-created directories: plain files directly
//! inside them are deleted (no recursion into, and no following of, reparse
//! points in the stage), with short retries for transient sharing violations
//! (AV scanners, a process that is still closing).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use crate::engine::staging::StagedPart;

const RETRIES: u32 = 8;
const RETRY_DELAY: Duration = Duration::from_millis(150);

/// `<save_dir>\.velocitydm-m-<id>` after validating `id`.
pub fn stage_dir(save_dir: &Path, id: &str) -> io::Result<PathBuf> {
    StagedPart::directory(save_dir, &format!("m-{id}"))
}

fn retry<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut attempt = 0;
    loop {
        match op() {
            Ok(value) => return Ok(value),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Err(err),
            Err(err) => {
                attempt += 1;
                if attempt >= RETRIES {
                    return Err(err);
                }
                thread::sleep(RETRY_DELAY);
            }
        }
    }
}

#[cfg(windows)]
fn is_reparse(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
fn is_reparse(meta: &fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

/// Removes the stage: its plain files, then the (empty) directory. Missing is
/// fine. A stage that is not a real directory is left alone (`InvalidData`).
pub fn remove_stage(save_dir: &Path, id: &str) -> io::Result<()> {
    let dir = stage_dir(save_dir, id)?;
    let meta = match fs::symlink_metadata(&dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    if is_reparse(&meta) || !meta.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "stage is not a directory"));
    }
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.is_file() && !is_reparse(&meta) {
            match retry(|| fs::remove_file(&path)) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => return Err(err),
            }
        }
    }
    match retry(|| fs::remove_dir(&dir)) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// A fresh, empty stage (a leftover from an earlier run is removed first).
pub fn create_stage(save_dir: &Path, id: &str) -> io::Result<PathBuf> {
    remove_stage(save_dir, id)?;
    let dir = stage_dir(save_dir, id)?;
    fs::create_dir(&dir)?;
    Ok(dir)
}

/// Fresh per-run work directory under `run_root` (app-owned).
pub fn create_work_dir(run_root: &Path, id: &str) -> io::Result<PathBuf> {
    // Same id policy as the stage (no separators, no dots).
    let _ = stage_dir(run_root, id)?;
    fs::create_dir_all(run_root)?;
    let dir = run_root.join(id);
    match retry(|| fs::remove_dir_all(&dir)) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    fs::create_dir(&dir)?;
    Ok(dir)
}

/// Removes a work directory (recursively; it is app-owned and may hold a
/// self-extracting tool's unpacked runtime).
pub fn remove_work_dir(dir: &Path) {
    let _ = retry(|| fs::remove_dir_all(dir));
}
