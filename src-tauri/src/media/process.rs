//! Sandboxed sidecar process runner (blocking; call from `spawn_blocking`).
//!
//! Every child:
//! - is started from an absolute, verified path (see `sidecar`) with an
//!   argument vector — never a shell, never a command string;
//! - gets a cleared environment: only `SystemRoot`, `windir`, `SystemDrive`,
//!   `NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE` are copied, and
//!   `TEMP`/`TMP` point at the app-owned per-run work directory (so even a
//!   self-extracting tool never unpacks into `%TEMP%`). No `PATH`, no
//!   `APPDATA`/`USERPROFILE` (no ambient tool, config or plugin discovery);
//! - runs with its working directory in that app-owned directory, stdin
//!   closed and no console window;
//! - is placed in a Job Object with kill-on-close, so cancel, timeout or an
//!   app crash also ends every grandchild (yt-dlp's FFmpeg, the PyInstaller
//!   child process);
//! - has bounded captured output; lines are delivered to a callback.

use std::ffi::OsString;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

/// Environment variables copied from the app into a child.
const KEPT_ENV: &[&str] = &[
    "SystemRoot",
    "windir",
    "SystemDrive",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
];
const MAX_LINE: usize = 64 * 1024;
const POLL: Duration = Duration::from_millis(100);
/// After the main process exits, how long stragglers may hold the pipes.
const DRAIN_GRACE: Duration = Duration::from_secs(3);

#[derive(Debug, Clone)]
pub struct Invocation {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    /// App-owned directory: working directory and `TEMP`/`TMP`.
    pub work_dir: PathBuf,
}

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub timeout: Duration,
    /// Maximum bytes kept per stream; the rest is drained and dropped.
    pub max_capture: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stream {
    Stdout,
    Stderr,
}

#[derive(Debug)]
pub struct Finished {
    pub success: bool,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunError {
    Spawn,
    Cancelled,
    TimedOut,
    Io,
}

/// Builds the sanitized command (exposed for tests of the environment).
pub fn command(inv: &Invocation) -> Command {
    let mut cmd = Command::new(&inv.program);
    cmd.args(&inv.args)
        .current_dir(&inv.work_dir)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for key in KEPT_ENV {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd.env("TEMP", &inv.work_dir).env("TMP", &inv.work_dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

struct LineSplitter {
    pending: Vec<u8>,
    overflow: bool,
}

impl LineSplitter {
    fn new() -> Self {
        Self {
            pending: Vec::new(),
            overflow: false,
        }
    }

    fn feed(&mut self, chunk: &[u8], mut emit: impl FnMut(&str)) {
        for &byte in chunk {
            if byte == b'\n' || byte == b'\r' {
                if !self.overflow && !self.pending.is_empty() {
                    emit(&String::from_utf8_lossy(&self.pending));
                }
                self.pending.clear();
                self.overflow = false;
            } else if self.pending.len() < MAX_LINE {
                self.pending.push(byte);
            } else {
                self.overflow = true;
            }
        }
    }

    fn finish(&mut self, emit: impl FnMut(&str)) {
        self.feed(b"\n", emit);
    }
}

fn spawn_reader(
    mut source: impl Read + Send + 'static,
    stream: Stream,
    tx: mpsc::Sender<(Stream, Vec<u8>)>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match source.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send((stream, buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
    })
}

/// Runs `inv` to completion (or cancel / timeout). `cancelled` is polled
/// every 100 ms; `on_line` gets every complete output line.
pub fn run(
    inv: &Invocation,
    limits: Limits,
    cancelled: &dyn Fn() -> bool,
    on_line: &mut dyn FnMut(Stream, &str),
) -> Result<Finished, RunError> {
    let job = job::Job::new();
    let mut child = command(inv).spawn().map_err(|_| RunError::Spawn)?;
    if let Some(job) = &job {
        if !job.assign(&child) {
            kill(&mut child, Some(job));
            return Err(RunError::Spawn);
        }
    }

    let (tx, rx) = mpsc::channel();
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(spawn_reader(out, Stream::Stdout, tx.clone()));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(spawn_reader(err, Stream::Stderr, tx.clone()));
    }
    drop(tx);

    let started = Instant::now();
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut truncated = false;
    let mut out_lines = LineSplitter::new();
    let mut err_lines = LineSplitter::new();
    let mut exit: Option<bool> = None;
    let mut exited_at: Option<Instant> = None;
    let mut readers_done = false;

    let outcome = loop {
        match rx.recv_timeout(POLL) {
            Ok((stream, chunk)) => {
                let (capture, splitter) = match stream {
                    Stream::Stdout => (&mut stdout, &mut out_lines),
                    Stream::Stderr => (&mut stderr, &mut err_lines),
                };
                let room = limits.max_capture.saturating_sub(capture.len());
                if chunk.len() > room {
                    truncated = true;
                }
                capture.extend_from_slice(&chunk[..chunk.len().min(room)]);
                splitter.feed(&chunk, |line| on_line(stream, line));
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => readers_done = true,
        }
        if cancelled() {
            kill(&mut child, job.as_ref());
            break Err(RunError::Cancelled);
        }
        if started.elapsed() > limits.timeout {
            kill(&mut child, job.as_ref());
            break Err(RunError::TimedOut);
        }
        if exit.is_none() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit = Some(status.success());
                    exited_at = Some(Instant::now());
                }
                Ok(None) => {}
                Err(_) => {
                    kill(&mut child, job.as_ref());
                    break Err(RunError::Io);
                }
            }
        }
        if let Some(success) = exit {
            if readers_done {
                break Ok(success);
            }
            // Grandchildren still hold the pipes: end them.
            if exited_at.is_some_and(|at| at.elapsed() > DRAIN_GRACE) {
                if let Some(job) = &job {
                    job.terminate();
                }
            }
        }
    };

    // Whatever happened, no process of this run survives it.
    if let Some(job) = &job {
        job.terminate();
    }
    drop(rx);
    for reader in readers {
        let _ = reader.join();
    }
    out_lines.finish(|line| on_line(Stream::Stdout, line));
    err_lines.finish(|line| on_line(Stream::Stderr, line));

    outcome.map(|success| Finished {
        success,
        stdout,
        stderr,
        truncated,
    })
}

fn kill(child: &mut Child, job: Option<&job::Job>) {
    if let Some(job) = job {
        job.terminate();
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(windows)]
mod job {
    //! Minimal Job Object binding (kernel32 is always linked by std).
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    type Handle = *mut c_void;

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    /// `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` (144 bytes on 64-bit).
    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimitInformation {
        basic: BasicLimitInformation,
        io: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, len: u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    pub struct Job(Handle);

    // The handle is an owned kernel object handle, usable from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        pub fn new() -> Option<Self> {
            // SAFETY: plain Win32 calls with valid pointers; the struct
            // layout matches JOBOBJECT_EXTENDED_LIMIT_INFORMATION.
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let job = Self(handle);
                let mut info = ExtendedLimitInformation::default();
                info.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                    (&info as *const ExtendedLimitInformation).cast(),
                    std::mem::size_of::<ExtendedLimitInformation>() as u32,
                );
                (ok != 0).then_some(job)
            }
        }

        pub fn assign(&self, child: &Child) -> bool {
            // SAFETY: both handles are valid for the duration of the call.
            unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle().cast()) != 0 }
        }

        pub fn terminate(&self) {
            // SAFETY: valid job handle.
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closing our own handle once; kill-on-close ends any
            // remaining process of this job.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(not(windows))]
mod job {
    use std::process::Child;

    pub struct Job;

    impl Job {
        pub fn new() -> Option<Self> {
            None
        }

        pub fn assign(&self, _child: &Child) -> bool {
            true
        }

        pub fn terminate(&self) {}
    }
}

#[cfg(test)]
pub(crate) fn split_lines_for_test(chunks: &[&[u8]]) -> Vec<String> {
    let mut splitter = LineSplitter::new();
    let mut out = Vec::new();
    for chunk in chunks {
        splitter.feed(chunk, |line| out.push(line.to_owned()));
    }
    splitter.finish(|line| out.push(line.to_owned()));
    out
}
