//! Single-segment HTTP range transfer (CORE-04A, Wave 1).
//!
//! Fetches exactly one inclusive byte range of a resource through a
//! caller-provided `reqwest::Client` and persists it into an existing,
//! caller-owned [`OffsetWriter`] at the range's own offsets. This is one
//! standalone segment: no multipart orchestration, resume, retry, auth,
//! cookies or redirect policy of its own.
//!
//! Contract (enforced by `segment_transfer_tests.rs`):
//! - **Bounds first.** `range.start <= range.end < total` (which implies
//!   `total > 0`) is checked before anything else. Violations return
//!   [`SegmentError::InvalidRange`] with no network I/O and no writes.
//! - **Request.** Exactly one `GET url` with `Range: bytes=<start>-<end>` and
//!   `Accept-Encoding: identity`. No cookies, credentials or auth headers are
//!   added. Timeouts, proxy and redirect behaviour belong to the injected
//!   client and are not altered here.
//! - **Response head**, fully validated before any byte is written:
//!   - status must be exactly `206` ([`ProtocolError::UnexpectedStatus`]);
//!   - `Content-Range` must be present exactly once, as visible ASCII
//!     ([`ProtocolError::MissingContentRange`] /
//!     [`ProtocolError::InvalidContentRange`]), and must pass
//!     [`validate_content_range`](super::ranges::validate_content_range)
//!     against both the requested range and `total`
//!     ([`ProtocolError::ContentRangeMismatch`]);
//!   - `Content-Length`, if present, must appear exactly once as ASCII
//!     decimal digits ([`ProtocolError::InvalidContentLength`]) equal to the
//!     requested length ([`ProtocolError::ContentLengthMismatch`]). If absent,
//!     the body is delimited by chunked framing or connection close and the
//!     body-length rules below still apply;
//!   - `Content-Encoding`, if present, must be a single `identity` value
//!     (ASCII case-insensitive) ([`ProtocolError::UnexpectedContentEncoding`]);
//!   - `Transfer-Encoding`, if present, must be a single `chunked` value
//!     ([`ProtocolError::UnexpectedTransferEncoding`]);
//!   - `Content-Length` and `Transfer-Encoding` must not both be present,
//!     even when each is individually valid ([`ProtocolError::ConflictingFraming`]).
//!     This applies only to the headers the HTTP client exposes on the
//!     response; any guarantee about framing headers the client consumes or
//!     strips belongs to a separate, explicit client contract.
//! - **Body.** Read incrementally in the bounded chunks yielded by the HTTP
//!   stack (`Response::chunk`); the full segment is never collected in memory.
//!   Before each chunk is written, its length is checked against the bytes
//!   still owed for the range; a chunk that would cross `range.end` is not
//!   written at all and fails with [`ProtocolError::Excess`], as does any
//!   further non-empty chunk once the range is complete. Accepted chunks are
//!   written immediately at a checked cursor `range.start + received`
//!   (overflow-checked arithmetic). A body that ends early fails with
//!   [`ProtocolError::Truncated`]. Body-stream errors (including the HTTP
//!   stack's own incomplete-body detection) surface as
//!   [`SegmentError::Transport`]; writer failures as [`SegmentError::Io`].
//! - **Outcome.** `Ok(())` only after exactly the requested number of bytes
//!   were written and the body stream ended cleanly. Durability (`sync_data`)
//!   is left to the caller who owns the writer. After any `Err`, partial data
//!   may remain inside the assigned range (never outside it); the caller must
//!   treat the segment as incomplete and must never mark it complete.
//!
//! ## ETag-verified variant (CORE-04C, Wave 1)
//!
//! [`transfer_segment_verified`] guards against stitching together bytes from
//! two versions of a resource that happen to have the same length. The caller
//! supplies a [`StrongEtag`] (in a later wave, obtained by the probe); this
//! module makes no resumability claim on its own. Both public entry points
//! share one internal transfer path; the only difference is the optional
//! validator. Contract, on top of everything above (enforced by the
//! `verified_` tests):
//! - **Request.** Identical to [`transfer_segment`], plus exactly one
//!   `If-Match: <tag>` header carrying [`StrongEtag::as_str`] verbatim.
//! - **Response head**, still fully validated before any byte is written:
//!   - status `412` fails with [`ProtocolError::PreconditionFailed`] (checked
//!     before the generic status rule);
//!   - all head rules of [`transfer_segment`] apply unchanged;
//!   - the response must carry exactly one `ETag` that is a strong tag
//!     octet-for-octet equal to the expected one. Absent:
//!     [`ProtocolError::MissingEtag`]. Duplicated, malformed, weak (`W/`) or
//!     different (including a same-length change): [`ProtocolError::EtagMismatch`].
//!     The response check exists because a server may ignore `If-Match`.
//!     Only optional whitespace around the field value is ignored; the tag
//!     itself is compared byte for byte, with no case folding or decoding.
//! - **Body and outcome.** Exactly as for [`transfer_segment`].
//!
//! Caller responsibilities (not enforced here):
//! - obtain the expected tag from a probe of the same resource and only use
//!   it when the server presented it as a stable strong validator;
//! - never combine ranged writes into one target without a validator — the
//!   unvalidated [`transfer_segment`] is only safe for a single, standalone
//!   segment;
//! - redirect policy, content decoding, cancellation and durability
//!   (`sync_data`) remain separate concerns of the caller / client.

use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_LENGTH,
    CONTENT_RANGE, ETAG, IF_MATCH, RANGE, TRANSFER_ENCODING,
};
use reqwest::StatusCode;

use super::offset_writer::OffsetWriter;
use super::ranges::{validate_content_range, ByteRange};

/// Why a segment transfer failed. Transport, protocol and I/O failures are
/// distinct variants so callers can apply different policies to each.
#[derive(Debug)]
pub enum SegmentError {
    /// The requested range is inverted or does not fit inside `total`.
    /// Detected locally, before any network I/O or write.
    InvalidRange { range: ByteRange, total: u64 },
    /// Connection, timeout or body-stream failure reported by the HTTP client.
    Transport(reqwest::Error),
    /// The server answered, but not with an acceptable partial response for
    /// exactly this segment.
    Protocol(ProtocolError),
    /// Persisting received bytes through the [`OffsetWriter`] failed.
    Io(std::io::Error),
}

/// Specific protocol violations for [`SegmentError::Protocol`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    /// Status other than `206 Partial Content` (including `200`).
    UnexpectedStatus(u16),
    /// A `206` without any `Content-Range` header.
    MissingContentRange,
    /// `Content-Range` duplicated, empty or not visible ASCII.
    InvalidContentRange,
    /// `Content-Range` rejected by `ranges::validate_content_range`: bad
    /// grammar, or bounds / total differ from the request.
    ContentRangeMismatch,
    /// `Content-Length` duplicated or not plain ASCII decimal digits.
    InvalidContentLength,
    /// `Content-Length` differs from the requested segment length.
    ContentLengthMismatch { expected: u64, declared: u64 },
    /// `Content-Encoding` present with anything but a single `identity`.
    UnexpectedContentEncoding,
    /// `Transfer-Encoding` present with anything but a single `chunked`.
    UnexpectedTransferEncoding,
    /// `Content-Length` and `Transfer-Encoding` both present in the head the
    /// HTTP client exposed. Each may be individually valid, but together the
    /// message framing is ambiguous (RFC 9112 §6.3), so the segment is refused.
    ConflictingFraming,
    /// The body ended cleanly after fewer bytes than requested.
    Truncated { expected: u64, received: u64 },
    /// The body carried more bytes than requested.
    Excess { expected: u64 },
    /// Verified transfer only: the server answered `412 Precondition Failed`
    /// to `If-Match`; the resource no longer has the expected strong ETag.
    PreconditionFailed,
    /// Verified transfer only: the response carried no `ETag` header.
    MissingEtag,
    /// Verified transfer only: the response `ETag` is duplicated, malformed,
    /// weak, or not octet-for-octet equal to the expected strong tag.
    EtagMismatch,
}

impl From<ProtocolError> for SegmentError {
    fn from(err: ProtocolError) -> Self {
        SegmentError::Protocol(err)
    }
}

/// A validated strong HTTP entity tag (RFC 9110 §8.8.3), kept verbatim
/// including its surrounding double quotes.
///
/// Accepted grammar, matched against the whole input with no surrounding
/// whitespace: `DQUOTE *etagc DQUOTE` where `etagc = %x21 / %x23-7E`, i.e.
/// printable ASCII except `"` and space. The empty tag `""` is valid.
/// Rejected: weak tags (`W/"…"`), missing or embedded quotes, several tags
/// joined or listed, spaces, control characters, DEL and non-ASCII
/// (`obs-text` is deliberately not accepted).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct StrongEtag(String);

/// Returned by [`StrongEtag::parse`] when the input is not exactly one strong
/// entity tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidEtag;

impl StrongEtag {
    /// Validate `value` as a single strong entity tag. See the type docs.
    pub fn parse(value: &str) -> Result<Self, InvalidEtag> {
        // Byte-level match: any non-ASCII char encodes to octets >= 0x80,
        // which are never `etagc` here, so `obs-text` is rejected too.
        let opaque = value
            .as_bytes()
            .strip_prefix(b"\"")
            .and_then(|rest| rest.strip_suffix(b"\""))
            .ok_or(InvalidEtag)?;
        if !opaque.iter().all(|&b| is_etagc(b)) {
            return Err(InvalidEtag);
        }
        Ok(StrongEtag(value.to_owned()))
    }

    /// The tag exactly as validated, quotes included; suitable for `If-Match`.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Like [`transfer_segment`], but conditional on the resource still having
/// the strong ETag `etag`. See the module docs for the full contract.
pub async fn transfer_segment_verified(
    client: &reqwest::Client,
    url: reqwest::Url,
    range: ByteRange,
    total: u64,
    writer: &OffsetWriter,
    etag: &StrongEtag,
) -> Result<(), SegmentError> {
    transfer(client, url, range, total, writer, Some(etag)).await
}

/// Fetch `range` of `url` through `client` and write it into `writer` at the
/// range's own offsets. See the module docs for the full contract.
///
/// Unvalidated: only suitable for a single standalone segment. Combining
/// several ranges into one target requires [`transfer_segment_verified`].
pub async fn transfer_segment(
    client: &reqwest::Client,
    url: reqwest::Url,
    range: ByteRange,
    total: u64,
    writer: &OffsetWriter,
) -> Result<(), SegmentError> {
    transfer(client, url, range, total, writer, None).await
}

/// Shared transfer path. With `validator == None` this is exactly the
/// unvalidated contract; with `Some(etag)` it adds `If-Match`, the `412` rule
/// and the response `ETag` check, all before any byte is written.
async fn transfer(
    client: &reqwest::Client,
    url: reqwest::Url,
    range: ByteRange,
    total: u64,
    writer: &OffsetWriter,
    validator: Option<&StrongEtag>,
) -> Result<(), SegmentError> {
    // 1. Local bounds, before any network I/O or write.
    let expected = segment_len(range, total).ok_or(SegmentError::InvalidRange { range, total })?;

    // 2. Exactly one request; no credentials, cookies or auth added here.
    let range_value = HeaderValue::try_from(format!("bytes={}-{}", range.start, range.end))
        .expect("decimal range header value is always valid");
    let mut request = client
        .get(url)
        .header(RANGE, range_value)
        .header(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    if let Some(etag) = validator {
        // A validated strong tag is visible ASCII only, so this cannot fail.
        let if_match = HeaderValue::from_str(etag.as_str())
            .expect("validated strong ETag is a valid header value");
        request = request.header(IF_MATCH, if_match);
    }
    let mut response = request.send().await.map_err(SegmentError::Transport)?;

    // 3. Full head validation before any byte is written.
    if validator.is_some() && response.status() == StatusCode::PRECONDITION_FAILED {
        return Err(ProtocolError::PreconditionFailed.into());
    }
    validate_head(response.status(), response.headers(), range, total, expected)?;
    if let Some(etag) = validator {
        validate_etag(response.headers(), etag)?;
    }

    // 4. Stream the body chunk by chunk, enforcing the length before each write.
    let mut received: u64 = 0;
    loop {
        let chunk = match response.chunk().await.map_err(SegmentError::Transport)? {
            Some(chunk) => chunk,
            None => break,
        };
        if chunk.is_empty() {
            continue;
        }
        // `received <= expected` is an invariant of this loop.
        let remaining = expected - received;
        let len = match u64::try_from(chunk.len()) {
            Ok(len) if len <= remaining => len,
            _ => return Err(ProtocolError::Excess { expected }.into()),
        };
        let cursor = range.start.checked_add(received).ok_or_else(cursor_overflow)?;
        writer.write_at(cursor, &chunk).map_err(SegmentError::Io)?;
        received = received.checked_add(len).ok_or_else(cursor_overflow)?;
    }

    if received < expected {
        return Err(ProtocolError::Truncated { expected, received }.into());
    }
    Ok(())
}

/// Head validation for the live multipart engine (Milestone A): exactly the
/// response-head rules of [`transfer_segment_verified`] (with `Some(etag)`) or
/// [`transfer_segment`] (with `None`), exposed so the work-stealing worker can
/// stream a validated `206` body itself while its end offset shrinks.
pub(crate) fn validate_partial_response(
    status: StatusCode,
    headers: &HeaderMap,
    range: ByteRange,
    total: u64,
    validator: Option<&StrongEtag>,
) -> Result<(), ProtocolError> {
    if validator.is_some() && status == StatusCode::PRECONDITION_FAILED {
        return Err(ProtocolError::PreconditionFailed);
    }
    let expected = segment_len(range, total).ok_or(ProtocolError::ContentRangeMismatch)?;
    validate_head(status, headers, range, total, expected)?;
    if let Some(etag) = validator {
        validate_etag(headers, etag)?;
    }
    Ok(())
}

/// Head validation for a single full-body `200` stream of a known `total`
/// (server ignored `Range`, Milestone A): status exactly `200`, any
/// `Content-Length` equal to `total`, identity encoding, unambiguous framing.
pub(crate) fn validate_full_response(
    status: StatusCode,
    headers: &HeaderMap,
    total: u64,
) -> Result<(), ProtocolError> {
    if status != StatusCode::OK {
        return Err(ProtocolError::UnexpectedStatus(status.as_u16()));
    }
    match single_field(headers, &CONTENT_LENGTH) {
        Field::Absent => {}
        Field::Invalid => return Err(ProtocolError::InvalidContentLength),
        Field::Valid(value) => {
            let declared = parse_ascii_u64(value).ok_or(ProtocolError::InvalidContentLength)?;
            if declared != total {
                return Err(ProtocolError::ContentLengthMismatch {
                    expected: total,
                    declared,
                });
            }
        }
    }
    match single_field(headers, &CONTENT_ENCODING) {
        Field::Absent => {}
        Field::Valid(value) if value.eq_ignore_ascii_case("identity") => {}
        _ => return Err(ProtocolError::UnexpectedContentEncoding),
    }
    match single_field(headers, &TRANSFER_ENCODING) {
        Field::Absent => {}
        Field::Valid(value) if value.eq_ignore_ascii_case("chunked") => {}
        _ => return Err(ProtocolError::UnexpectedTransferEncoding),
    }
    if headers.contains_key(CONTENT_LENGTH) && headers.contains_key(TRANSFER_ENCODING) {
        return Err(ProtocolError::ConflictingFraming);
    }
    Ok(())
}

/// Length of `range` if `range.start <= range.end < total`, else `None`.
fn segment_len(range: ByteRange, total: u64) -> Option<u64> {
    if range.start > range.end || range.end >= total {
        return None;
    }
    // `range.end < total <= u64::MAX`, so `+ 1` cannot overflow; still checked.
    (range.end - range.start).checked_add(1)
}

fn cursor_overflow() -> SegmentError {
    SegmentError::Io(std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        "segment write cursor overflows u64",
    ))
}

/// Validate status and framing headers in the documented order.
fn validate_head(
    status: StatusCode,
    headers: &HeaderMap,
    range: ByteRange,
    total: u64,
    expected: u64,
) -> Result<(), ProtocolError> {
    if status != StatusCode::PARTIAL_CONTENT {
        return Err(ProtocolError::UnexpectedStatus(status.as_u16()));
    }

    match single_field(headers, &CONTENT_RANGE) {
        Field::Absent => return Err(ProtocolError::MissingContentRange),
        Field::Invalid => return Err(ProtocolError::InvalidContentRange),
        Field::Valid(value) => {
            if !validate_content_range(value, range, total) {
                return Err(ProtocolError::ContentRangeMismatch);
            }
        }
    }

    match single_field(headers, &CONTENT_LENGTH) {
        Field::Absent => {}
        Field::Invalid => return Err(ProtocolError::InvalidContentLength),
        Field::Valid(value) => {
            let declared = parse_ascii_u64(value).ok_or(ProtocolError::InvalidContentLength)?;
            if declared != expected {
                return Err(ProtocolError::ContentLengthMismatch { expected, declared });
            }
        }
    }

    match single_field(headers, &CONTENT_ENCODING) {
        Field::Absent => {}
        Field::Valid(value) if value.eq_ignore_ascii_case("identity") => {}
        _ => return Err(ProtocolError::UnexpectedContentEncoding),
    }

    match single_field(headers, &TRANSFER_ENCODING) {
        Field::Absent => {}
        Field::Valid(value) if value.eq_ignore_ascii_case("chunked") => {}
        _ => return Err(ProtocolError::UnexpectedTransferEncoding),
    }

    // Each framing header passed on its own; both together is ambiguous
    // framing. This only inspects the headers the HTTP client exposes.
    if headers.contains_key(CONTENT_LENGTH) && headers.contains_key(TRANSFER_ENCODING) {
        return Err(ProtocolError::ConflictingFraming);
    }

    Ok(())
}

/// `etagc` restricted to ASCII: `%x21 / %x23-7E` (no `obs-text`).
fn is_etagc(b: u8) -> bool {
    b == 0x21 || (0x23..=0x7E).contains(&b)
}

/// Require exactly one response `ETag` equal, octet for octet, to `expected`.
///
/// `expected` is already a validated strong tag, so byte equality alone also
/// rejects weak (`W/`), malformed, listed and non-ASCII values. Only optional
/// whitespace around the field value is ignored; no case folding or decoding.
fn validate_etag(headers: &HeaderMap, expected: &StrongEtag) -> Result<(), ProtocolError> {
    let mut values = headers.get_all(ETAG).iter();
    let Some(first) = values.next() else {
        return Err(ProtocolError::MissingEtag);
    };
    if values.next().is_some() {
        return Err(ProtocolError::EtagMismatch);
    }
    if trim_ows(first.as_bytes()) != expected.as_str().as_bytes() {
        return Err(ProtocolError::EtagMismatch);
    }
    Ok(())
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
    std::str::from_utf8(trimmed).ok()
}

fn trim_ows(bytes: &[u8]) -> &[u8] {
    let is_ows = |b: &u8| *b == b' ' || *b == b'\t';
    let start = bytes.iter().position(|b| !is_ows(b)).unwrap_or(bytes.len());
    let end = bytes.iter().rposition(|b| !is_ows(b)).map_or(start, |i| i + 1);
    &bytes[start..end]
}

/// Parse a non-empty string of ASCII decimal digits into a `u64` (no sign).
fn parse_ascii_u64(s: &str) -> Option<u64> {
    if s.is_empty() {
        return None;
    }
    let mut value: u64 = 0;
    for b in s.bytes() {
        if !b.is_ascii_digit() {
            return None;
        }
        value = value.checked_mul(10)?.checked_add(u64::from(b - b'0'))?;
    }
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// CORE-04B: a head carrying both an individually valid `Content-Length`
    /// and an individually valid `Transfer-Encoding: chunked` has ambiguous
    /// framing and must be rejected as a protocol error before any write.
    #[test]
    fn rejects_conflicting_framing_headers() {
        let range = ByteRange { start: 10, end: 19 };
        let total = 100;
        let expected = 10;

        let base = || {
            let mut headers = HeaderMap::new();
            headers.insert(CONTENT_RANGE, HeaderValue::from_static("bytes 10-19/100"));
            headers
        };

        // Controls: each framing header is accepted on its own.
        let mut length_only = base();
        length_only.insert(CONTENT_LENGTH, HeaderValue::from_static("10"));
        assert_eq!(
            validate_head(StatusCode::PARTIAL_CONTENT, &length_only, range, total, expected),
            Ok(()),
            "Content-Length alone must be accepted"
        );

        let mut chunked_only = base();
        chunked_only.insert(TRANSFER_ENCODING, HeaderValue::from_static("chunked"));
        assert_eq!(
            validate_head(StatusCode::PARTIAL_CONTENT, &chunked_only, range, total, expected),
            Ok(()),
            "Transfer-Encoding: chunked alone must be accepted"
        );

        // Both together: conflicting framing must be a protocol error.
        let mut both = base();
        both.insert(CONTENT_LENGTH, HeaderValue::from_static("10"));
        both.insert(TRANSFER_ENCODING, HeaderValue::from_static("chunked"));
        let result = validate_head(StatusCode::PARTIAL_CONTENT, &both, range, total, expected);
        assert!(
            result.is_err(),
            "simultaneous Content-Length and Transfer-Encoding must be rejected, got {result:?}"
        );
    }
}
