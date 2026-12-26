//! App-owned sidecar resolution and verification (PRD §4.3).
//!
//! Where executables may come from — nothing else is ever executed:
//! - **bundled**: `<directory of VelocityDM.exe>\bin\{yt-dlp,ffmpeg}.exe`,
//!   placed by the installer (or by the developer for `tauri dev`);
//! - **managed** (`yt-dlp.exe` only): `<app local data>\bin\yt-dlp.exe`,
//!   written exclusively by the verified updater together with a
//!   `yt-dlp.exe.sha256` record. The managed copy is used only while its
//!   SHA-256 equals the record; otherwise the bundled copy is used.
//!
//! There is no `PATH` lookup, no current-directory lookup and no shell. Every
//! candidate must be an absolute path whose file and parent directory are not
//! reparse points (symlinks/junctions), that is not inside `%TEMP%`, `%TMP%`,
//! the user temp directory or `%SystemRoot%\Temp`, that starts with the `MZ`
//! PE signature and is between 64 KiB and 512 MiB.
//!
//! Optional compile-time pins: when `VELOCITYDM_YTDLP_SHA256` /
//! `VELOCITYDM_FFMPEG_SHA256` (64 hex) are set at build time, the bundled
//! file must hash to exactly that value; a malformed pin fails closed.
//!
//! The verified file stays open with read-only sharing (no write, no delete,
//! no rename by anyone) until the [`VerifiedTool`] is dropped, so the bytes
//! that were hashed are the bytes Windows starts.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use sha2::{Digest, Sha256};

use crate::engine::checksum::to_hex;

const MIN_TOOL_BYTES: u64 = 64 * 1024;
const MAX_TOOL_BYTES: u64 = 512 * 1024 * 1024;
pub const RECORD_SUFFIX: &str = ".sha256";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Tool {
    YtDlp,
    Ffmpeg,
}

impl Tool {
    pub fn file_name(self) -> &'static str {
        match self {
            Self::YtDlp => "yt-dlp.exe",
            Self::Ffmpeg => "ffmpeg.exe",
        }
    }

    fn pin(self) -> Option<&'static str> {
        match self {
            Self::YtDlp => option_env!("VELOCITYDM_YTDLP_SHA256"),
            Self::Ffmpeg => option_env!("VELOCITYDM_FFMPEG_SHA256"),
        }
    }
}

/// Why a candidate was refused. Internal only; the wire sees
/// `YtDlpUnavailable` / `FfmpegUnavailable`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SidecarError {
    Missing,
    NotAbsolute,
    ReparsePoint,
    UnderTemp,
    NotRegularFile,
    BadSize,
    NotExecutable,
    DigestMismatch,
    Io,
}

/// Directories the app may execute tools from.
#[derive(Debug, Clone)]
pub struct ToolDirs {
    /// Bundled `yt-dlp.exe` directory (normally `<exe dir>\bin`).
    pub ytdlp_bundled: Option<PathBuf>,
    /// Bundled `ffmpeg.exe` directory (normally `<exe dir>\bin`).
    pub ffmpeg_bundled: Option<PathBuf>,
    /// App-owned managed directory (`<app local data>\bin`).
    pub managed: PathBuf,
}

impl ToolDirs {
    /// Production layout: `<exe dir>\bin` for both bundled tools.
    pub fn production(app_local_data: &Path) -> Self {
        let bundled = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|dir| dir.join("bin")));
        Self {
            ytdlp_bundled: bundled.clone(),
            ffmpeg_bundled: bundled,
            managed: app_local_data.join("bin"),
        }
    }
}

/// A verified tool, write-locked until dropped.
#[derive(Debug)]
pub struct VerifiedTool {
    pub path: PathBuf,
    pub sha256: String,
    pub managed: bool,
    _lock: File,
}

/// The managed copy's record (`sha256:<hex>` and the release tag).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedRecord {
    pub sha256: String,
    pub version: String,
}

pub fn record_path(managed_dir: &Path) -> PathBuf {
    managed_dir.join(format!("{}{RECORD_SUFFIX}", Tool::YtDlp.file_name()))
}

pub fn format_record(record: &ManagedRecord) -> String {
    format!("sha256:{}\n{}\n", record.sha256, record.version)
}

pub fn parse_record(text: &str) -> Option<ManagedRecord> {
    let mut lines = text.lines();
    let sha = lines.next()?.trim().strip_prefix("sha256:")?;
    let version = lines.next()?.trim();
    let sha_ok = sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit());
    let version_ok = !version.is_empty()
        && version.len() <= 32
        && version.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    (sha_ok && version_ok).then(|| ManagedRecord {
        sha256: sha.to_ascii_lowercase(),
        version: version.to_owned(),
    })
}

pub fn read_record(managed_dir: &Path) -> Option<ManagedRecord> {
    let path = record_path(managed_dir);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 4096 {
        return None;
    }
    parse_record(&fs::read_to_string(path).ok()?)
}

fn valid_pin(pin: &str) -> Option<String> {
    (pin.len() == 64 && pin.bytes().all(|b| b.is_ascii_hexdigit())).then(|| pin.to_ascii_lowercase())
}

#[cfg(windows)]
fn is_reparse(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse(meta: &fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

/// Lowercased, canonical form used for prefix comparison.
fn canonical_key(path: &Path) -> Option<PathBuf> {
    let canonical = fs::canonicalize(path).ok()?;
    let text = canonical.to_string_lossy();
    Some(PathBuf::from(if cfg!(windows) {
        text.to_lowercase()
    } else {
        text.into_owned()
    }))
}

/// Temp locations from which nothing may ever be executed.
pub fn temp_roots() -> Vec<PathBuf> {
    let mut roots = vec![std::env::temp_dir()];
    for key in ["TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(key) {
            roots.push(PathBuf::from(value));
        }
    }
    if let Some(system_root) = std::env::var_os("SystemRoot") {
        roots.push(PathBuf::from(system_root).join("Temp"));
    }
    roots
}

/// `true` when `path` resolves inside any temp root (or cannot be resolved).
pub fn is_under_temp(path: &Path) -> bool {
    let Some(candidate) = canonical_key(path) else {
        return true;
    };
    temp_roots()
        .iter()
        .filter_map(|root| canonical_key(root))
        .any(|root| candidate.starts_with(&root))
}

/// Location policy (no hashing): absolute, no `..`, real file in a real
/// directory, outside every temp root.
pub fn check_location(path: &Path) -> Result<(), SidecarError> {
    if !path.is_absolute() {
        return Err(SidecarError::NotAbsolute);
    }
    if path.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err(SidecarError::NotAbsolute);
    }
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Err(SidecarError::Missing),
        Err(_) => return Err(SidecarError::Io),
    };
    if is_reparse(&meta) {
        return Err(SidecarError::ReparsePoint);
    }
    if !meta.is_file() {
        return Err(SidecarError::NotRegularFile);
    }
    let parent = path.parent().ok_or(SidecarError::NotAbsolute)?;
    let parent_meta = fs::symlink_metadata(parent).map_err(|_| SidecarError::Io)?;
    if is_reparse(&parent_meta) || !parent_meta.is_dir() {
        return Err(SidecarError::ReparsePoint);
    }
    if is_under_temp(path) {
        return Err(SidecarError::UnderTemp);
    }
    Ok(())
}

#[cfg(windows)]
fn open_locked(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 0x1;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(not(windows))]
fn open_locked(path: &Path) -> io::Result<File> {
    File::open(path)
}

fn hash_open(file: &mut File) -> io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = match file.read(&mut buf) {
            Ok(n) => n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(to_hex(hasher.finalize().as_slice()))
}

type CacheKey = (u64, Option<SystemTime>, Option<SystemTime>);

/// Remembers digests by (length, modified, created) so a write-locked,
/// unchanged file is not re-hashed for every run.
#[derive(Debug, Default)]
pub struct VerifyCache {
    entries: Mutex<HashMap<PathBuf, (CacheKey, String)>>,
}

impl VerifyCache {
    fn get(&self, path: &Path, key: &CacheKey) -> Option<String> {
        let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries
            .get(path)
            .filter(|(cached, _)| cached == key)
            .map(|(_, sha)| sha.clone())
    }

    fn put(&self, path: &Path, key: CacheKey, sha: String) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if entries.len() > 16 {
            entries.clear();
        }
        entries.insert(path.to_path_buf(), (key, sha));
    }
}

/// Verifies `path` and returns it write-locked. `expected` (lowercase hex),
/// when given, must equal the file's SHA-256.
pub fn verify(
    path: &Path,
    expected: Option<&str>,
    cache: &VerifyCache,
) -> Result<VerifiedTool, SidecarError> {
    check_location(path)?;
    let mut file = open_locked(path).map_err(|_| SidecarError::Io)?;
    let meta = file.metadata().map_err(|_| SidecarError::Io)?;
    if is_reparse(&meta) || !meta.is_file() {
        return Err(SidecarError::ReparsePoint);
    }
    let len = meta.len();
    if !(MIN_TOOL_BYTES..=MAX_TOOL_BYTES).contains(&len) {
        return Err(SidecarError::BadSize);
    }
    let mut magic = [0u8; 2];
    file.read_exact(&mut magic).map_err(|_| SidecarError::Io)?;
    if cfg!(windows) && &magic != b"MZ" {
        return Err(SidecarError::NotExecutable);
    }
    let key: CacheKey = (len, meta.modified().ok(), meta.created().ok());
    let sha = match cache.get(path, &key) {
        Some(sha) => sha,
        None => {
            // Hash through the locked handle itself.
            file.seek(SeekFrom::Start(0)).map_err(|_| SidecarError::Io)?;
            let sha = hash_open(&mut file).map_err(|_| SidecarError::Io)?;
            cache.put(path, key, sha.clone());
            sha
        }
    };
    if let Some(expected) = expected {
        if !sha.eq_ignore_ascii_case(expected) {
            return Err(SidecarError::DigestMismatch);
        }
    }
    Ok(VerifiedTool {
        path: path.to_path_buf(),
        sha256: sha,
        managed: false,
        _lock: file,
    })
}

/// Resolves `tool` from the app-owned locations (see module docs).
pub fn resolve(tool: Tool, dirs: &ToolDirs, cache: &VerifyCache) -> Result<VerifiedTool, SidecarError> {
    if tool == Tool::YtDlp {
        if let Some(record) = read_record(&dirs.managed) {
            let path = dirs.managed.join(tool.file_name());
            if let Ok(mut verified) = verify(&path, Some(&record.sha256), cache) {
                verified.managed = true;
                return Ok(verified);
            }
        }
    }
    let bundled = match tool {
        Tool::YtDlp => dirs.ytdlp_bundled.as_ref(),
        Tool::Ffmpeg => dirs.ffmpeg_bundled.as_ref(),
    }
    .ok_or(SidecarError::Missing)?;
    let pin = match tool.pin() {
        Some(raw) => Some(valid_pin(raw).ok_or(SidecarError::DigestMismatch)?),
        None => None,
    };
    verify(&bundled.join(tool.file_name()), pin.as_deref(), cache)
}
