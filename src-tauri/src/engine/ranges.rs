//! Byte-range planning and Content-Range validation (CORE-01).
//!
//! Guidance: SPEC.md §3.2 (MIN_SPLIT_SIZE = 1 MiB, MAX_CONNECTIONS = 32).

/// Minimum bytes per part once a download is split.
const MIN_SPLIT_SIZE: u64 = 1_048_576;
/// Upper bound on parallel connections / parts.
const MAX_CONNECTIONS: usize = 32;

/// An inclusive byte range: `start..=end`.
#[derive(Copy, Debug, PartialEq, Eq, Clone)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
}

/// Split `total` bytes into up to `requested` inclusive ranges.
///
/// Rules:
/// - `total == 0` yields no ranges.
/// - `requested` is clamped to `1..=32`.
/// - Splitting only happens when the server accepts ranges and
///   `total >= 2 MiB`; otherwise a single full range is returned.
/// - The part count is further capped at `total / 1 MiB` so every part holds
///   at least 1 MiB.
/// - Uneven remainders go one extra byte each to the earliest parts.
///
/// All arithmetic is overflow-safe up to and including `total == u64::MAX`.
pub fn plan_ranges(total: u64, requested: usize, accepts_ranges: bool) -> Vec<ByteRange> {
    if total == 0 {
        return Vec::new();
    }

    let parts: u64 = if accepts_ranges && total >= 2 * MIN_SPLIT_SIZE {
        // Clamp before widening so `usize::MAX` never matters; result is 1..=32.
        let conns = requested.clamp(1, MAX_CONNECTIONS) as u64;
        conns.min(total / MIN_SPLIT_SIZE)
    } else {
        1
    };

    let base = total / parts; // >= 1 since parts <= total
    let rem = total % parts; // < parts, so the first `rem` parts get +1

    let mut ranges = Vec::with_capacity(parts as usize);
    let mut start: u64 = 0;
    for i in 0..parts {
        let size = if i < rem { base + 1 } else { base };
        // `start + size` <= total <= u64::MAX, so `start + (size - 1)` cannot overflow.
        let end = start + (size - 1);
        ranges.push(ByteRange { start, end });
        // end <= total - 1 <= u64::MAX - 1, so `end + 1` cannot overflow.
        start = end + 1;
    }
    ranges
}

/// Validate a `Content-Range` response header against the expected range and total size.
///
/// Accepts only the exact shape `<unit> SP <start>-<end>/<total>` where:
/// - `<unit>` is `bytes`, compared with ASCII-only case folding;
/// - exactly one ASCII space separates unit and range, with no other whitespace;
/// - every number is one or more ASCII decimal digits (leading zeros allowed,
///   no signs) that fits in `u64`;
/// - no wildcard (`*`) / unknown-length forms and no trailing data.
///
/// Additionally requires `start <= end < total` and that start, end and total
/// all equal `expected.start`, `expected.end` and `total` respectively.
pub fn validate_content_range(header: &str, expected: ByteRange, total: u64) -> bool {
    let Some((unit, rest)) = header.split_once(' ') else {
        return false;
    };
    if !unit.eq_ignore_ascii_case("bytes") {
        return false;
    }

    // Any extra space / '-' / '/' lands inside a numeric field and fails digit parsing.
    let Some((range, total_str)) = rest.split_once('/') else {
        return false;
    };
    let Some((start_str, end_str)) = range.split_once('-') else {
        return false;
    };

    let (Some(start), Some(end), Some(header_total)) = (
        parse_ascii_u64(start_str),
        parse_ascii_u64(end_str),
        parse_ascii_u64(total_str),
    ) else {
        return false;
    };

    // Shape is valid; now enforce bounds and exact match. `end < header_total`
    // also rules out a zero total.
    start <= end
        && end < header_total
        && start == expected.start
        && end == expected.end
        && header_total == total
}

/// Parse a non-empty string of ASCII decimal digits into a `u64`.
///
/// Unlike `u64::from_str`, rejects a leading `+`. Leading zeros are allowed.
/// Returns `None` on empty input, any non-digit byte, or overflow.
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
