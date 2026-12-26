//! Core download HTTP client policy (CORE-05B, Wave 1).
//!
//! A narrow `reqwest::Client` factory and URL gate for explicit,
//! user-supplied download URLs (and, later, ranged segment coordination).
//!
//! Intended contract (enforced by `http_client_tests`):
//!
//! [`validate_download_url`]
//! - Only `http` and `https` are accepted (the `url` crate lowercases the
//!   scheme, so `HTTP://` is fine).
//! - The host must be present and non-empty.
//! - Any userinfo (username and/or password, even empty-password forms) is
//!   rejected. Error values never echo the credentials.
//! - Private, loopback, link-local and `.local` hosts are **not** blocked: this
//!   is a desktop app acting on the user's own explicit URL.
//! - Check precedence: scheme, then host, then userinfo.
//!
//! [`build_download_client`]
//! - All three timeouts are explicit caller values; there are no defaults.
//! - Every timeout must be non-zero; `connect` and `read` must each be
//!   `<= total`. Zero checks run before ordering checks, in the order
//!   connect, read, total.
//! - No automatic redirects (`3xx` is returned to the caller as-is).
//! - No ambient/system proxy (environment or OS settings).
//! - No transparent body decompression; no `Accept-Encoding` is added.
//! - No cookie store, no `User-Agent`, no extra default headers.
//! - TLS certificate and hostname verification stay enabled.

use std::fmt;
use std::time::Duration;

/// Which configured timeout a [`ClientPolicyError`] refers to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeoutKind {
    Connect,
    Read,
    Total,
}

/// Policy violations for download URLs and client configuration.
#[derive(Debug)]
pub enum ClientPolicyError {
    /// Scheme other than `http` / `https`.
    UnsupportedScheme { scheme: String },
    /// Missing or empty host.
    EmptyHost,
    /// URL carries a username and/or password. Never holds the values.
    Credentials,
    /// A timeout was zero.
    ZeroTimeout(TimeoutKind),
    /// `connect` or `read` timeout is longer than the `total` timeout.
    TimeoutExceedsTotal(TimeoutKind),
    /// The underlying `reqwest` builder failed.
    Build(reqwest::Error),
}

impl fmt::Display for ClientPolicyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedScheme { scheme } => {
                write!(f, "unsupported URL scheme `{scheme}` (only http and https)")
            }
            Self::EmptyHost => f.write_str("URL has no host"),
            Self::Credentials => f.write_str("URL must not contain credentials"),
            Self::ZeroTimeout(kind) => write!(f, "{kind:?} timeout must be non-zero"),
            Self::TimeoutExceedsTotal(kind) => {
                write!(f, "{kind:?} timeout must not exceed the total timeout")
            }
            Self::Build(_) => f.write_str("failed to build HTTP client"),
        }
    }
}

impl std::error::Error for ClientPolicyError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Build(err) => Some(err),
            _ => None,
        }
    }
}

/// Build the download client. See the module docs for the contract.
///
/// Timeouts are per request: `total_timeout` is a deadline from the start of
/// connecting until the response body has been fully read; `read_timeout`
/// resets after every successful read; `connect_timeout` bounds the connect
/// (and TLS handshake) phase.
pub fn build_download_client(
    connect_timeout: Duration,
    read_timeout: Duration,
    total_timeout: Duration,
) -> Result<reqwest::Client, ClientPolicyError> {
    for (kind, value) in [
        (TimeoutKind::Connect, connect_timeout),
        (TimeoutKind::Read, read_timeout),
        (TimeoutKind::Total, total_timeout),
    ] {
        if value.is_zero() {
            return Err(ClientPolicyError::ZeroTimeout(kind));
        }
    }
    if connect_timeout > total_timeout {
        return Err(ClientPolicyError::TimeoutExceedsTotal(TimeoutKind::Connect));
    }
    if read_timeout > total_timeout {
        return Err(ClientPolicyError::TimeoutExceedsTotal(TimeoutKind::Read));
    }

    // TLS verification is deliberately left at reqwest's defaults (enabled).
    // No cookie store (none unless explicitly configured), no User-Agent and
    // no default headers are set.
    reqwest::Client::builder()
        .connect_timeout(connect_timeout)
        .read_timeout(read_timeout)
        .timeout(total_timeout)
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .no_proxy()
        // Exist regardless of enabled features; neutralise any decoder that
        // feature unification might switch on.
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .map_err(ClientPolicyError::Build)
}

/// Validate an explicit user-supplied download URL. See the module docs.
pub fn validate_download_url(url: &reqwest::Url) -> Result<(), ClientPolicyError> {
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(ClientPolicyError::UnsupportedScheme {
            scheme: scheme.to_owned(),
        });
    }
    match url.host_str() {
        Some(host) if !host.is_empty() => {}
        _ => return Err(ClientPolicyError::EmptyHost),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ClientPolicyError::Credentials);
    }
    Ok(())
}
