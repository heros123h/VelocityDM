//! Desktop-side pipe server for `\\.\pipe\velocitydm-ipc-v1` (Windows only).
//!
//! Intended to be started once during Tauri setup, for example:
//!
//! ```ignore
//! use velocity_nmh::protocol::BridgeRequest;
//! use velocity_nmh::server::{Decision, PipeServer};
//!
//! let server = PipeServer::start_production(env!("CARGO_PKG_VERSION"), move |request: BridgeRequest| {
//!     // Hand the request to the desktop (queue it / open the add dialog).
//!     // Return `Accepted` only once the desktop really owns the download.
//!     Decision::Accepted
//! })?;
//! // Keep `server` alive (e.g. in Tauri managed state); dropping it stops the
//! // listener and frees the pipe name.
//! ```
//!
//! Each connection carries one framed request and one framed reply. The
//! server validates the request with the same rules as the host, replies with
//! the exact `requestId`, and reports `accepted: true` only when the handler
//! returns [`Decision::Accepted`]. A panicking handler yields
//! `ok: false, accepted: false`.

use std::io::{self, Read, Write as _};
use std::os::windows::io::OwnedHandle;
use std::panic::{self, AssertUnwindSafe};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::endpoint::PipeName;
use crate::framing::{read_frame, write_frame};
use crate::protocol::{
    parse_request, AppVersion, BridgeRequest, HandoffResponse, ProtocolError, MAX_MESSAGE_BYTES,
};
use crate::win::{self, Accept, Event, PipeStream};

const DEFAULT_INSTANCES: u32 = 4;
const MAX_INSTANCES: u32 = 16;
const DEFAULT_IO_TIMEOUT: Duration = Duration::from_secs(2);
const ACCEPT_RETRY_DELAY: Duration = Duration::from_millis(50);

/// The desktop's answer to a browser request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    /// The desktop took ownership; the browser may cancel its own download.
    Accepted,
    /// The desktop declined; the browser keeps its own download.
    Rejected,
}

/// Receives validated requests on a server worker thread. Must return
/// promptly (the host waits about two seconds); hand long work off to the app.
/// For `PING`, return [`Decision::Accepted`] when the desktop is ready to take
/// downloads.
pub trait HandoffHandler: Send + Sync + 'static {
    fn handle(&self, request: BridgeRequest) -> Decision;
}

impl<F> HandoffHandler for F
where
    F: Fn(BridgeRequest) -> Decision + Send + Sync + 'static,
{
    fn handle(&self, request: BridgeRequest) -> Decision {
        self(request)
    }
}

/// Server settings. Outside this crate's tests only
/// [`ServerConfig::production`] is available.
#[derive(Clone, Debug)]
pub struct ServerConfig {
    pipe_name: PipeName,
    app_version: AppVersion,
    instances: u32,
    io_timeout: Duration,
}

impl ServerConfig {
    /// Production endpoint. `app_version` must be non-empty, trimmed, at most
    /// 64 UTF-16 units, without control characters.
    pub fn production(app_version: &str) -> io::Result<Self> {
        let app_version = AppVersion::parse(app_version)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid_app_version"))?;
        Ok(Self {
            pipe_name: PipeName::production(),
            app_version,
            instances: DEFAULT_INSTANCES,
            io_timeout: DEFAULT_IO_TIMEOUT,
        })
    }

    pub fn pipe_name(&self) -> &PipeName {
        &self.pipe_name
    }

    #[cfg(test)]
    pub(crate) fn for_test(
        pipe_name: PipeName,
        app_version: &str,
        instances: u32,
        io_timeout: Duration,
    ) -> Self {
        Self {
            pipe_name,
            app_version: AppVersion::parse(app_version).expect("valid test version"),
            instances,
            io_timeout,
        }
    }
}

/// A running listener. Dropping it (or calling [`PipeServer::shutdown`])
/// stops all workers and releases the pipe name.
pub struct PipeServer {
    pipe_name: PipeName,
    shutdown: Arc<Event>,
    workers: Vec<JoinHandle<()>>,
}

impl PipeServer {
    /// Binds the production pipe. Fails with `AddrInUse` if the pipe already
    /// exists (another VelocityDM instance or an unrelated process).
    pub fn start_production(app_version: &str, handler: impl HandoffHandler) -> io::Result<Self> {
        Self::start(ServerConfig::production(app_version)?, handler)
    }

    /// Binds `config`'s pipe and starts its worker threads.
    pub fn start(config: ServerConfig, handler: impl HandoffHandler) -> io::Result<Self> {
        let instances = config.instances.clamp(1, MAX_INSTANCES);
        let mut pipes = Vec::with_capacity(instances as usize);
        pipes.push(win::create_server_instance(&config.pipe_name, true, instances)?);
        for _ in 1..instances {
            pipes.push(win::create_server_instance(&config.pipe_name, false, instances)?);
        }

        let shutdown = Arc::new(Event::new()?);
        let handler: Arc<dyn HandoffHandler> = Arc::new(handler);
        let mut server = Self {
            pipe_name: config.pipe_name.clone(),
            shutdown,
            workers: Vec::with_capacity(pipes.len()),
        };
        for (index, pipe) in pipes.into_iter().enumerate() {
            let worker = Worker {
                pipe,
                shutdown: Arc::clone(&server.shutdown),
                handler: Arc::clone(&handler),
                app_version: config.app_version.clone(),
                io_timeout: config.io_timeout,
            };
            // On failure, dropping `server` signals and joins the workers
            // already started.
            let handle = thread::Builder::new()
                .name(format!("velocitydm-pipe-{index}"))
                .spawn(move || worker.run())?;
            server.workers.push(handle);
        }
        Ok(server)
    }

    pub fn pipe_name(&self) -> &PipeName {
        &self.pipe_name
    }

    /// Stops accepting, aborts in-flight I/O, and waits for the workers.
    pub fn shutdown(mut self) {
        self.stop();
    }

    fn stop(&mut self) {
        self.shutdown.set();
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
    }
}

impl Drop for PipeServer {
    fn drop(&mut self) {
        self.stop();
    }
}

impl std::fmt::Debug for PipeServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PipeServer")
            .field("pipe_name", &self.pipe_name)
            .field("workers", &self.workers.len())
            .finish()
    }
}

struct Worker {
    pipe: OwnedHandle,
    shutdown: Arc<Event>,
    handler: Arc<dyn HandoffHandler>,
    app_version: AppVersion,
    io_timeout: Duration,
}

impl Worker {
    fn run(self) {
        let event = match Event::new() {
            Ok(event) => event,
            Err(_) => {
                diagnostic("worker_start_failed");
                return;
            }
        };
        while !self.shutdown.is_set() {
            match win::accept(&self.pipe, &event, &self.shutdown) {
                Ok(Accept::Connected) => {
                    if let Err(code) = self.serve(&event) {
                        diagnostic(code);
                    }
                }
                Ok(Accept::Shutdown) => break,
                Err(_) => thread::sleep(ACCEPT_RETRY_DELAY),
            }
            win::disconnect(&self.pipe);
        }
    }

    fn serve(&self, event: &Event) -> Result<(), &'static str> {
        if !win::client_is_current_user(&self.pipe) {
            return Err("peer_rejected");
        }
        let mut stream = PipeStream::new(
            &self.pipe,
            event,
            Some(self.shutdown.as_ref()),
            Instant::now() + self.io_timeout,
        );
        let frame = match read_frame(&mut stream, MAX_MESSAGE_BYTES) {
            Ok(Some(frame)) => frame,
            Ok(None) => return Ok(()),
            Err(error) => return Err(io_code(&error)),
        };
        let request = parse_request(&frame).map_err(|error| error.code())?;
        let request_id = request.request_id.clone();

        let decision = panic::catch_unwind(AssertUnwindSafe(|| self.handler.handle(request)));
        let (ok, accepted) = match decision {
            Ok(Decision::Accepted) => (true, true),
            Ok(Decision::Rejected) => (true, false),
            Err(_) => (false, false),
        };
        let response = HandoffResponse {
            request_id,
            ok,
            accepted,
            app_version: self.app_version.clone(),
        }
        .to_wire();

        stream.set_deadline(Instant::now() + self.io_timeout);
        write_frame(&mut stream, &response, MAX_MESSAGE_BYTES).map_err(|error| io_code(&error))?;
        stream.flush().map_err(|error| io_code(&error))?;
        // Disconnecting discards unread data, so wait (bounded) for the client
        // to finish reading and close its end.
        let mut probe = [0u8; 1];
        let _ = stream.read(&mut probe);
        if !ok {
            return Err("handler_panicked");
        }
        Ok(())
    }
}

fn io_code(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::TimedOut => "io_timed_out",
        io::ErrorKind::ConnectionAborted => "shutting_down",
        io::ErrorKind::InvalidData => ProtocolError::InvalidFrame.code(),
        io::ErrorKind::UnexpectedEof | io::ErrorKind::BrokenPipe => "client_closed",
        _ => "io_failed",
    }
}

fn diagnostic(code: &str) {
    let _ = writeln!(io::stderr(), "velocitydm-pipe: {code}");
}
