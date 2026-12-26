//! Browser-facing side: framed stdin/stdout from Chrome/Edge/Firefox relayed
//! to the desktop pipe.
//!
//! Every browser frame gets exactly one reply frame. `accepted: true` is only
//! ever forwarded from a desktop reply that echoed the exact `requestId`;
//! every failure (invalid request, absent/busy/foreign pipe, timeout, EOF,
//! oversized or mismatched reply) produces `ok: false, accepted: false`, so
//! the extension keeps the browser's own download (fail open). An invalid
//! browser frame (zero length, above 1 MiB, truncated) ends the session.
//!
//! Diagnostics go to stderr only and contain static codes, never URLs,
//! payloads, headers, or cookies.

use std::fmt;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use crate::endpoint::PipeName;
use crate::protocol::{
    fail_open_response, parse_request, recover_request_id, BridgeRequest, HandoffResponse,
    ProtocolError, MAX_MESSAGE_BYTES,
};
use crate::session::run_session;

/// Deadline for opening the pipe when the desktop is running.
pub const CONNECT_TIMEOUT: Duration = Duration::from_millis(1_000);
/// Deadline for sending a request and receiving its reply.
pub const IO_TIMEOUT: Duration = Duration::from_millis(2_000);
/// Deadline, from launch, for a freshly started desktop to create its pipe.
pub const LAUNCH_WAIT: Duration = Duration::from_millis(3_000);
#[cfg(windows)]
const LAUNCH_POLL: Duration = Duration::from_millis(50);

/// Why a request could not be relayed. Codes contain no request data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BridgeError {
    /// The pipe does not exist and the desktop was not (or could not be) started.
    DesktopAbsent,
    /// All pipe instances stayed busy until the connect deadline.
    DesktopBusy,
    /// The pipe's DACL refused this user.
    AccessDenied,
    /// The pipe server does not run as the current user.
    PeerRejected,
    /// No valid `VelocityDM.exe` next to the host.
    LaunchUnavailable,
    /// Starting `VelocityDM.exe` failed.
    LaunchFailed,
    /// The started desktop did not create its pipe within [`LAUNCH_WAIT`].
    LaunchTimedOut,
    /// The desktop did not answer within [`IO_TIMEOUT`].
    TimedOut,
    /// The desktop closed the connection without a complete reply.
    DesktopClosed,
    /// The request, re-encoded, does not fit in one frame.
    RequestTooLarge,
    /// The reply was oversized, malformed, or for another request.
    Protocol(ProtocolError),
    /// Other OS-level failure (raw error code only).
    Io(Option<i32>),
    /// Named pipes are only available on Windows.
    Unsupported,
}

impl BridgeError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::DesktopAbsent => "desktop_absent",
            Self::DesktopBusy => "desktop_busy",
            Self::AccessDenied => "access_denied",
            Self::PeerRejected => "peer_rejected",
            Self::LaunchUnavailable => "launch_unavailable",
            Self::LaunchFailed => "launch_failed",
            Self::LaunchTimedOut => "launch_timed_out",
            Self::TimedOut => "timed_out",
            Self::DesktopClosed => "desktop_closed",
            Self::RequestTooLarge => "request_too_large",
            Self::Protocol(error) => error.code(),
            Self::Io(_) => "io_failed",
            Self::Unsupported => "unsupported_platform",
        }
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    fn from_io(error: &io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::TimedOut => Self::TimedOut,
            io::ErrorKind::UnexpectedEof | io::ErrorKind::BrokenPipe => Self::DesktopClosed,
            io::ErrorKind::InvalidData => Self::Protocol(ProtocolError::InvalidFrame),
            _ => Self::Io(error.raw_os_error()),
        }
    }
}

impl fmt::Display for BridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(Some(code)) => write!(f, "io_failed(os {code})"),
            Self::Protocol(error) => fmt::Display::fmt(error, f),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for BridgeError {}

#[derive(Clone, Debug)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum LaunchPolicy {
    /// Never start the desktop.
    Disabled,
    /// Start `VelocityDM.exe` from this directory when the pipe is absent.
    SiblingDesktop { install_dir: PathBuf },
}

/// Host settings. Outside this crate's tests only [`HostConfig::production`]
/// is available.
#[derive(Clone, Debug)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct HostConfig {
    pipe_name: PipeName,
    connect_timeout: Duration,
    io_timeout: Duration,
    launch_wait: Duration,
    launch: LaunchPolicy,
}

impl HostConfig {
    /// `\\.\pipe\velocitydm-ipc-v1`, SPEC deadlines, and launching of the
    /// sibling `VelocityDM.exe` when the pipe is absent.
    pub fn production() -> Self {
        #[cfg(windows)]
        let launch = match crate::launch::install_dir_of_current_exe() {
            Some(install_dir) => LaunchPolicy::SiblingDesktop { install_dir },
            None => LaunchPolicy::Disabled,
        };
        #[cfg(not(windows))]
        let launch = LaunchPolicy::Disabled;
        Self {
            pipe_name: PipeName::production(),
            connect_timeout: CONNECT_TIMEOUT,
            io_timeout: IO_TIMEOUT,
            launch_wait: LAUNCH_WAIT,
            launch,
        }
    }

    pub fn pipe_name(&self) -> &PipeName {
        &self.pipe_name
    }

    #[cfg(test)]
    pub(crate) fn for_test(
        pipe_name: PipeName,
        connect_timeout: Duration,
        io_timeout: Duration,
        launch: LaunchPolicy,
    ) -> Self {
        Self {
            pipe_name,
            connect_timeout,
            io_timeout,
            launch_wait: LAUNCH_WAIT,
            launch,
        }
    }
}

/// Production entry point used by `velocity-nmh.exe`.
pub fn run_production_stdio() -> ExitCode {
    let config = HostConfig::production();
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    match run_host(&mut input, &mut output, &config) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            diagnostic("session_ended", &io_code(&error));
            ExitCode::FAILURE
        }
    }
}

/// Answers every browser frame from `input` with one frame on `output` until
/// EOF at a frame boundary. Returns an error only for invalid browser framing
/// or a failed write to the browser.
pub fn run_host(
    input: &mut impl Read,
    output: &mut impl Write,
    config: &HostConfig,
) -> io::Result<()> {
    run_session(input, output, MAX_MESSAGE_BYTES, |frame| {
        Ok(handle_frame(frame, config))
    })
}

/// Produces the browser reply for one browser frame.
pub(crate) fn handle_frame(frame: &[u8], config: &HostConfig) -> Vec<u8> {
    let request = match parse_request(frame) {
        Ok(request) => request,
        Err(error) => {
            diagnostic("request_rejected", &error);
            return fail_open_response(recover_request_id(frame).as_ref());
        }
    };
    match relay(&request, config) {
        Ok(response) => response.to_wire(),
        Err(error) => {
            diagnostic("relay_failed", &error);
            fail_open_response(Some(&request.request_id))
        }
    }
}

/// Sends one validated request to the desktop and returns its validated reply.
#[cfg(windows)]
pub fn relay(request: &BridgeRequest, config: &HostConfig) -> Result<HandoffResponse, BridgeError> {
    use std::time::Instant;

    use crate::framing::{read_frame, write_frame};
    use crate::protocol::parse_response;
    use crate::win::{Event, PipeStream};

    let wire = request.to_wire();
    if wire.is_empty() || wire.len() > MAX_MESSAGE_BYTES as usize {
        return Err(BridgeError::RequestTooLarge);
    }
    let pipe = connect_or_launch(config)?;
    let event = Event::new().map_err(|error| BridgeError::from_io(&error))?;
    let mut stream = PipeStream::new(&pipe, &event, None, Instant::now() + config.io_timeout);
    write_frame(&mut stream, &wire, MAX_MESSAGE_BYTES).map_err(|error| BridgeError::from_io(&error))?;
    let reply = read_frame(&mut stream, MAX_MESSAGE_BYTES)
        .map_err(|error| BridgeError::from_io(&error))?
        .ok_or(BridgeError::DesktopClosed)?;
    parse_response(&reply, &request.request_id).map_err(BridgeError::Protocol)
}

/// Named pipes are Windows-only; elsewhere every request fails open.
#[cfg(not(windows))]
pub fn relay(_request: &BridgeRequest, _config: &HostConfig) -> Result<HandoffResponse, BridgeError> {
    Err(BridgeError::Unsupported)
}

#[cfg(windows)]
fn map_connect(failure: crate::win::ConnectFailure) -> BridgeError {
    use crate::win::ConnectFailure;
    match failure {
        ConnectFailure::Absent => BridgeError::DesktopAbsent,
        ConnectFailure::Busy => BridgeError::DesktopBusy,
        ConnectFailure::Denied => BridgeError::AccessDenied,
        ConnectFailure::PeerRejected => BridgeError::PeerRejected,
        ConnectFailure::Os(code) => BridgeError::Io(Some(code)),
    }
}

/// Connects; if (and only if) no pipe exists, starts the sibling desktop once
/// per host process and polls until the launch deadline.
#[cfg(windows)]
fn connect_or_launch(
    config: &HostConfig,
) -> Result<std::os::windows::io::OwnedHandle, BridgeError> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;
    use std::time::Instant;

    use crate::launch::{start_desktop, LaunchError};
    use crate::win::{connect_client, ConnectFailure};

    static LAUNCHED: AtomicBool = AtomicBool::new(false);

    match connect_client(&config.pipe_name, Instant::now() + config.connect_timeout) {
        Err(ConnectFailure::Absent) => {}
        other => return other.map_err(map_connect),
    }
    let LaunchPolicy::SiblingDesktop { install_dir } = &config.launch else {
        return Err(BridgeError::DesktopAbsent);
    };
    if LAUNCHED.load(Ordering::SeqCst) {
        return Err(BridgeError::DesktopAbsent);
    }

    let deadline = Instant::now() + config.launch_wait;
    match start_desktop(install_dir) {
        Ok(()) => LAUNCHED.store(true, Ordering::SeqCst),
        Err(LaunchError::SpawnFailed) => return Err(BridgeError::LaunchFailed),
        Err(_) => return Err(BridgeError::LaunchUnavailable),
    }
    loop {
        match connect_client(&config.pipe_name, deadline) {
            Err(ConnectFailure::Absent) => {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Err(BridgeError::LaunchTimedOut);
                }
                thread::sleep(left.min(LAUNCH_POLL));
            }
            other => return other.map_err(map_connect),
        }
    }
}

fn io_code(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::InvalidData => ProtocolError::InvalidFrame.code(),
        io::ErrorKind::UnexpectedEof => "browser_truncated_frame",
        io::ErrorKind::BrokenPipe => "browser_closed",
        _ => "io_failed",
    }
}

fn diagnostic(stage: &str, code: &dyn fmt::Display) {
    let _ = writeln!(io::stderr(), "velocity-nmh: {stage}: {code}");
}
