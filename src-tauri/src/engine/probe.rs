//! HTTP probe response classification (CORE-02, Wave 1).
//!
//! Guidance: SPEC.md §3.2. The probe sends `Range: bytes=0-0` and classifies
//! the response from its status code plus the (caller-trimmed) `Content-Range`
//! and `Content-Length` header values.
//!
//! Contract:
//! - `206`: `Content-Range` must be exactly `bytes 0-0/N` (ASCII grammar,
//!   ASCII case-insensitive unit, single space, `N` a positive decimal `u64`).
//!   If `Content-Length` is present it must be exactly numeric `1`.
//!   Valid -> `Ranged { total: N }`; anything malformed/inconsistent -> `Reject`.
//! - `200`: `Content-Range` is ignored. Absent `Content-Length` -> `Single { total: None }`;
//!   validated `0` -> `Empty`; validated positive -> `Single { total: Some(n) }`;
//!   malformed present length -> `Reject`.
//! - `416`: `Empty` only for `Content-Range: bytes */0`; otherwise `Reject`.
//! - Every other status code -> `Reject`.
//!
//! No whitespace tolerance inside header values; the caller trims them.

/// Outcome of classifying a probe response.
#[derive(Debug, PartialEq, Eq)]
pub enum ProbeDecision {
    /// Server honours byte ranges; resource has a known positive length.
    Ranged { total: u64 },
    /// Server ignored the range; download as a single stream.
    Single { total: Option<u64> },
    /// Resource is known to be zero bytes long.
    Empty,
    /// Response is unusable, malformed or inconsistent.
    Reject,
}

/// Classify a probe response. See module docs for the full contract.
pub fn classify(
    status: u16,
    content_range: Option<&str>,
    content_length: Option<&str>,
) -> ProbeDecision {
    match status {
        206 => classify_partial(content_range, content_length),
        200 => classify_ok(content_length),
        // Content-Length on a 416 describes the error body; ignore it.
        416 => classify_unsatisfiable(content_range),
        _ => ProbeDecision::Reject,
    }
}

fn classify_partial(content_range: Option<&str>, content_length: Option<&str>) -> ProbeDecision {
    let Some(rest) = content_range.and_then(strip_bytes_unit) else {
        return ProbeDecision::Reject;
    };
    let Some((range, total)) = rest.split_once('/') else {
        return ProbeDecision::Reject;
    };
    let Some((start, end)) = range.split_once('-') else {
        return ProbeDecision::Reject;
    };
    let (Some(0), Some(0), Some(total)) = (parse_dec(start), parse_dec(end), parse_dec(total))
    else {
        return ProbeDecision::Reject;
    };
    if total == 0 {
        return ProbeDecision::Reject;
    }
    match content_length {
        None => {}
        Some(cl) if parse_dec(cl) == Some(1) => {}
        Some(_) => return ProbeDecision::Reject,
    }
    ProbeDecision::Ranged { total }
}

fn classify_ok(content_length: Option<&str>) -> ProbeDecision {
    match content_length {
        None => ProbeDecision::Single { total: None },
        Some(cl) => match parse_dec(cl) {
            Some(0) => ProbeDecision::Empty,
            Some(n) => ProbeDecision::Single { total: Some(n) },
            None => ProbeDecision::Reject,
        },
    }
}

fn classify_unsatisfiable(content_range: Option<&str>) -> ProbeDecision {
    let complete_length = content_range
        .and_then(strip_bytes_unit)
        .and_then(|rest| rest.strip_prefix("*/"))
        .and_then(parse_dec);
    match complete_length {
        Some(0) => ProbeDecision::Empty,
        _ => ProbeDecision::Reject,
    }
}

/// Strip an ASCII case-insensitive `bytes` unit followed by exactly one
/// ASCII space, comparing raw bytes so no Unicode folding can apply.
fn strip_bytes_unit(value: &str) -> Option<&str> {
    let bytes = value.as_bytes();
    if bytes.len() < 6 || !bytes[..5].eq_ignore_ascii_case(b"bytes") || bytes[5] != b' ' {
        return None;
    }
    // Byte 5 is ASCII, so index 6 is a char boundary.
    Some(&value[6..])
}

/// Parse a non-empty run of ASCII decimal digits (leading zeros allowed)
/// into a `u64`, rejecting signs, separators, non-ASCII digits and overflow.
fn parse_dec(s: &str) -> Option<u64> {
    if s.is_empty() {
        return None;
    }
    s.bytes().try_fold(0u64, |acc, b| {
        if !b.is_ascii_digit() {
            return None;
        }
        acc.checked_mul(10)?.checked_add(u64::from(b - b'0'))
    })
}
