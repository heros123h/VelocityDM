//! HTTP probe transport (CORE-02, Wave 1).
//!
//! Guidance: SPEC.md §3.2. The probe issues a single `GET` with
//! `Range: bytes=0-0` and `Accept-Encoding: identity` through an injected
//! `reqwest::Client`, inspects only the response head, and classifies it with
//! the existing [`classify`](super::probe::classify) contract.
//!
//! The probe never polls the response body: it does not read, stream or drain
//! it. That is a statement about this code only. It does not mean no body bytes
//! can arrive (a server may send them right after the head, and they can sit in
//! socket or HTTP-stack buffers), and it makes no promise about what happens to
//! the connection afterwards. It only means the probe never consumes body data.
//!
//! Contract for the transport layer:
//! - Transport failures surface as `Err(reqwest::Error)`.
//! - Any HTTP status is a classification input, never an error.
//! - `Content-Range` / `Content-Length` are passed to the classifier only when
//!   present exactly once with a valid visible-ASCII value; duplicated or
//!   undecodable values classify as `Reject` (a present-but-invalid header is
//!   never treated as absent).
//! - No credentials, cookies or auth headers are added, except the one
//!   pre-authorized `Cookie` of an explicit browser hand-off passed to
//!   [`probe_with_identity_authorized`] (QA-02).
//! - Client lifetime, timeouts, proxy and redirect policy are owned by the
//!   caller's injected client; this module does not alter them.

use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, COOKIE, ETAG,
    RANGE,
};

use super::probe::{classify, ProbeDecision};
use super::segment_transfer::StrongEtag;

/// Probe outcome plus the resource identity needed to bridge into
/// [`transfer_segment_verified`](super::segment_transfer::transfer_segment_verified)
/// (CORE-05A, Wave 1).
///
/// Intended contract (enforced by the `identity_` tests):
/// - `final_url` is the URL of the response the decision was made on, as
///   reported by the injected client (`response.url()`); this module adds no
///   redirect policy of its own.
/// - `decision` is exactly what [`probe`] would return for the same head; the
///   `ETag` header never changes classification.
/// - `strong_etag` is `Some` only when `decision` is
///   [`ProbeDecision::Ranged`] and the response carried exactly one `ETag`
///   that parses as a [`StrongEtag`] (after trimming optional whitespace).
///   Missing, duplicated, malformed or weak (`W/`) tags yield `None`, as does
///   every non-`Ranged` decision.
#[derive(Debug, PartialEq, Eq)]
pub struct ProbeIdentity {
    pub final_url: reqwest::Url,
    pub decision: ProbeDecision,
    pub strong_etag: Option<StrongEtag>,
}

/// Like [`probe`], but also reports the final URL and a usable strong ETag.
/// See [`ProbeIdentity`] for the contract.
///
/// Issues the same single request as [`probe`] and inspects only the response
/// head; the body is never polled.
pub async fn probe_with_identity(
    client: &reqwest::Client,
    url: reqwest::Url,
) -> Result<ProbeIdentity, reqwest::Error> {
    probe_with_identity_authorized(client, url, None).await
}

/// [`probe_with_identity`] for an explicitly authorized browser hand-off
/// (QA-02): the same single request plus one `Cookie` header. `cookie` must
/// come from [`SessionCookies::header_for`](super::session_cookies::SessionCookies::header_for)
/// for exactly `url` (the caller fails closed otherwise); `None` is the
/// unchanged cookie-free probe. Nothing else is added and no redirect is
/// followed by this module.
pub async fn probe_with_identity_authorized(
    client: &reqwest::Client,
    url: reqwest::Url,
    cookie: Option<HeaderValue>,
) -> Result<ProbeIdentity, reqwest::Error> {
    let response = send_probe(client, url, cookie).await?;

    let final_url = response.url().clone();
    let decision = classify_head(response.status().as_u16(), response.headers());
    let strong_etag = match decision {
        ProbeDecision::Ranged { .. } => strong_etag(response.headers()),
        _ => None,
    };
    // Explicit: the body is never polled.
    drop(response);
    Ok(ProbeIdentity {
        final_url,
        decision,
        strong_etag,
    })
}

/// The single probe request shared by [`probe`] and [`probe_with_identity`]:
/// `GET` with `Range: bytes=0-0` and `Accept-Encoding: identity`, nothing else
/// (plus the pre-authorized `Cookie` of a browser hand-off, when given).
/// Resolves once the response head is available; the body is not touched.
async fn send_probe(
    client: &reqwest::Client,
    url: reqwest::Url,
    cookie: Option<HeaderValue>,
) -> Result<reqwest::Response, reqwest::Error> {
    let mut request = client
        .get(url)
        .header(RANGE, HeaderValue::from_static("bytes=0-0"))
        .header(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    if let Some(cookie) = cookie {
        request = request.header(COOKIE, cookie);
    }
    request.send().await
}

/// Exactly one `ETag` field, visible ASCII after OWS trimming, that parses as
/// a [`StrongEtag`]. Anything else (absent, duplicated, malformed, weak) is `None`.
fn strong_etag(headers: &HeaderMap) -> Option<StrongEtag> {
    match single_field(headers, &ETAG) {
        Field::Valid(value) => StrongEtag::parse(value).ok(),
        Field::Absent | Field::Invalid => None,
    }
}

/// Probe `url` with an injected client and classify the response head.
///
/// Returns once the status line and headers are available, without waiting
/// for any body bytes. The response is then dropped and its body is never
/// polled; this function does not drain it. What the HTTP stack does with the
/// underlying connection after that (for example closing it) is up to the
/// injected client and is not part of this function's contract.
pub async fn probe(
    client: &reqwest::Client,
    url: reqwest::Url,
) -> Result<ProbeDecision, reqwest::Error> {
    let response = send_probe(client, url, None).await?;

    let decision = classify_head(response.status().as_u16(), response.headers());
    // Explicit: the body is never polled.
    drop(response);
    Ok(decision)
}

/// Classify a response head, enforcing single, ASCII-valid framing headers.
fn classify_head(status: u16, headers: &HeaderMap) -> ProbeDecision {
    let content_range = match single_field(headers, &CONTENT_RANGE) {
        Field::Absent => None,
        Field::Valid(value) => Some(value),
        Field::Invalid => return ProbeDecision::Reject,
    };
    let content_length = match single_field(headers, &CONTENT_LENGTH) {
        Field::Absent => None,
        Field::Valid(value) => Some(value),
        Field::Invalid => return ProbeDecision::Reject,
    };
    classify(status, content_range, content_length)
}

/// Tri-state view of a header that must appear at most once.
enum Field<'a> {
    Absent,
    Valid(&'a str),
    /// Present but duplicated, empty or not visible ASCII.
    Invalid,
}

fn single_field<'a>(headers: &'a HeaderMap, name: &HeaderName) -> Field<'a> {
    let mut values = headers.get_all(name).iter();
    let Some(first) = values.next() else {
        return Field::Absent;
    };
    if values.next().is_some() {
        return Field::Invalid;
    }
    match ascii_value(first) {
        Some(value) => Field::Valid(value),
        None => Field::Invalid,
    }
}

/// Trim optional whitespace (SP / HTAB) and require a non-empty value made only
/// of visible ASCII (`0x21..=0x7E`) and interior spaces.
fn ascii_value(value: &HeaderValue) -> Option<&str> {
    let trimmed = trim_ows(value.as_bytes());
    if trimmed.is_empty() || !trimmed.iter().all(|&b| b == b' ' || b.is_ascii_graphic()) {
        return None;
    }
    // All bytes are ASCII, so this cannot fail; still avoid any unchecked path.
    std::str::from_utf8(trimmed).ok()
}

fn trim_ows(bytes: &[u8]) -> &[u8] {
    let is_ows = |b: &u8| *b == b' ' || *b == b'\t';
    let start = bytes.iter().position(|b| !is_ows(b)).unwrap_or(bytes.len());
    let end = bytes.iter().rposition(|b| !is_ows(b)).map_or(start, |i| i + 1);
    &bytes[start..end]
}
