//! Starting the desktop app when its pipe is absent (Windows only).
//!
//! The only program ever started is `VelocityDM.exe` in the host's own
//! directory, by absolute path (no `PATH`, working-directory, shell, or
//! environment lookup), with the single argument `--background`. It is
//! started by `CreateProcess` without elevation, with null stdio so it cannot
//! touch the browser's message pipes, and is never waited on.

use std::env;
use std::fs;
use std::io;
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf, Prefix};
use std::process::{Command, Stdio};

use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE};

pub(crate) const DESKTOP_EXE_NAME: &str = "VelocityDM.exe";
pub(crate) const BACKGROUND_ARG: &str = "--background";

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
const HANDLE_FLAG_INHERIT: u32 = 0x0001;
const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LaunchError {
    /// The install directory is not an absolute local-drive path.
    UntrustedLocation,
    /// No `VelocityDM.exe` next to the host.
    Missing,
    /// The sibling exists but is not a plain file (directory, link, ...).
    NotRegularFile,
    /// `CreateProcess` failed.
    SpawnFailed,
}

/// Directory containing the running host executable.
pub(crate) fn install_dir_of_current_exe() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    exe.parent().map(Path::to_path_buf)
}

/// `true` for `C:\...` or `\\?\C:\...`; UNC, device, and relative paths are
/// rejected.
fn is_local_drive_path(path: &Path) -> bool {
    let mut components = path.components();
    let drive = matches!(
        components.next(),
        Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
    );
    drive && matches!(components.next(), Some(Component::RootDir))
}

/// Validates `install_dir\VelocityDM.exe` and returns its absolute path.
pub(crate) fn resolve_desktop(install_dir: &Path) -> Result<PathBuf, LaunchError> {
    if !is_local_drive_path(install_dir) {
        return Err(LaunchError::UntrustedLocation);
    }
    let candidate = install_dir.join(DESKTOP_EXE_NAME);
    let metadata = fs::symlink_metadata(&candidate).map_err(|_| LaunchError::Missing)?;
    if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(LaunchError::NotRegularFile);
    }
    Ok(candidate)
}

/// Keeps the host's stdio (the browser's pipes) out of the child.
fn stop_inheriting_stdio() {
    let handles = [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ];
    for handle in handles {
        if !handle.is_null() {
            // SAFETY: clearing a flag on a handle we own; failure is harmless.
            unsafe { SetHandleInformation(handle as HANDLE, HANDLE_FLAG_INHERIT, 0) };
        }
    }
}

/// Starts `VelocityDM.exe --background` from `install_dir` without waiting.
pub(crate) fn start_desktop(install_dir: &Path) -> Result<(), LaunchError> {
    let exe = resolve_desktop(install_dir)?;
    stop_inheriting_stdio();

    let mut command = Command::new(&exe);
    command
        .arg(BACKGROUND_ARG)
        .current_dir(install_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // Prefer leaving the browser's job object so closing the browser does not
    // take the app down; fall back if the job does not allow breakaway.
    let base_flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    command.creation_flags(base_flags | CREATE_BREAKAWAY_FROM_JOB);
    let child = match command.spawn() {
        Ok(child) => child,
        Err(_) => {
            command.creation_flags(base_flags);
            command.spawn().map_err(|_| LaunchError::SpawnFailed)?
        }
    };
    // Dropping `Child` closes our handles without waiting for or killing it.
    drop(child);
    Ok(())
}
