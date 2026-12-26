//! VelocityDM Native Messaging bridge (SPEC 3.3 / 4.3).
//!
//! * [`host`]: the `velocity-nmh.exe` side. Browser stdin/stdout framing
//!   relayed to the local pipe `\\.\pipe\velocitydm-ipc-v1`, starting the
//!   sibling `VelocityDM.exe --background` when the pipe is absent.
//! * [`server`] (Windows): the desktop side, a reusable pipe server for the
//!   Tauri app that hands validated requests to an app callback.
//! * [`protocol`]: the shared request/reply schema; [`framing`]: the 4-byte
//!   little-endian length-prefixed frames used on both links.
#![cfg_attr(test, allow(clippy::duplicate_mod))]

pub mod endpoint;
pub mod framing;
pub mod host;
pub mod protocol;
#[path = "session_fixture.rs"]
pub mod session;

#[cfg(windows)]
mod launch;
#[cfg(windows)]
pub mod server;
#[cfg(windows)]
mod win;

pub use endpoint::{PipeName, PRODUCTION_PIPE_NAME};

#[cfg(test)]
mod framing_tests;
#[cfg(test)]
mod protocol_tests;
// Keeps its own private copies of the framing and fixture modules; only the
// fixture copy is exercised.
#[cfg(test)]
#[allow(dead_code)]
mod session_fixture_tests;
#[cfg(all(test, windows))]
mod windows_tests;
