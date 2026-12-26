//! Core download engine (Codex scope, SPEC.md §3 / §5.1).

// Milestone A wires `multipart`, `staging`, `finalize`, `checksum`,
// `rate_limit` and `cancel` into the download manager (`queue::manager`);
// older single-range helpers stay for their reviewed test coverage.
#![allow(dead_code)]

pub mod admission;
pub mod cancel;
pub mod checksum;
pub mod download_publish;
pub mod finalize;
pub mod http_client;
pub mod http_probe;
pub mod multipart;
pub mod offset_writer;
pub mod probe;
pub mod ranged_download;
pub mod ranges;
pub mod rate_limit;
pub mod segment_transfer;
pub mod session_cookies;
pub mod staging;

#[cfg(test)]
mod download_publish_tests;
#[cfg(test)]
mod http_client_tests;
#[cfg(test)]
mod http_probe_tests;
#[cfg(test)]
mod mvp_local;
#[cfg(test)]
mod ranged_download_tests;
#[cfg(test)]
mod segment_transfer_tests;
