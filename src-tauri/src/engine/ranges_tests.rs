#[path = "ranges.rs"]
mod ranges;

use ranges::{plan_ranges, validate_content_range, ByteRange};

// CORE-01 — multipart static range planning & HTTP Content-Range validation.
// TDD RED harness. Standalone: `rustc --edition 2021 --test ranges_tests.rs`.
// Guidance: SPEC.md §3.2 (MIN_SPLIT_SIZE = 1 MiB, MAX_CONNECTIONS = 32).

const MIB: u64 = 1_048_576;
const GIB: u64 = 1024 * MIB;
const MAX: u64 = u64::MAX;
/// 2^59 — size of the first 31 parts when splitting u64::MAX bytes into 32.
const P59: u64 = 1 << 59;

fn r(start: u64, end: u64) -> ByteRange {
    ByteRange { start, end }
}

fn clamp_conn(requested: usize) -> u64 {
    requested.clamp(1, 32) as u64
}

/// Expected number of parts according to the agreed rules (total > 0).
fn expected_parts(total: u64, requested: usize, accepts_ranges: bool) -> usize {
    if !accepts_ranges || total < 2 * MIB {
        1
    } else {
        clamp_conn(requested).min(total / MIB) as usize
    }
}

/// Asserts `ranges` is a contiguous, inclusive, gap-free partition of
/// `[0, total - 1]` into `parts` near-equal pieces with the remainder on the
/// earliest pieces and (when split) every piece holding at least 1 MiB.
fn assert_partition(ranges: &[ByteRange], total: u64, parts: usize) {
    assert!(total > 0);
    assert_eq!(ranges.len(), parts, "part count for total={total}");
    assert_eq!(ranges[0].start, 0, "first range must start at 0");
    assert_eq!(ranges[parts - 1].end, total - 1, "last range must end at total-1");

    let mut sum: u128 = 0;
    let mut sizes = Vec::with_capacity(parts);
    for (i, br) in ranges.iter().enumerate() {
        assert!(br.start <= br.end, "range {i} inverted: {br:?}");
        let size = (br.end - br.start) as u128 + 1;
        sum += size;
        sizes.push(size);
        if i > 0 {
            assert_eq!(
                br.start as u128,
                ranges[i - 1].end as u128 + 1,
                "gap/overlap between {} and {}",
                i - 1,
                i
            );
        }
        if parts > 1 {
            assert!(size >= MIB as u128, "range {i} below 1 MiB: {br:?}");
        }
    }
    assert_eq!(sum, total as u128, "sizes must sum to total");

    let base = total as u128 / parts as u128;
    let rem = (total as u128 % parts as u128) as usize;
    for (i, size) in sizes.iter().enumerate() {
        let want = if i < rem { base + 1 } else { base };
        assert_eq!(*size, want, "range {i} size (remainder goes to earliest ranges)");
    }
}

fn accept(header: &str, expected: ByteRange, total: u64) {
    assert!(
        validate_content_range(header, expected, total),
        "expected ACCEPT: {header:?} for {expected:?} / {total}"
    );
}

fn reject(header: &str, expected: ByteRange, total: u64) {
    assert!(
        !validate_content_range(header, expected, total),
        "expected REJECT: {header:?} for {expected:?} / {total}"
    );
}

// ---------------------------------------------------------------------------
// ByteRange shape
// ---------------------------------------------------------------------------

#[test]
fn byte_range_is_copy_debug_eq() {
    fn assert_traits<T: Copy + std::fmt::Debug + PartialEq + Eq>() {}
    assert_traits::<ByteRange>();

    let a = r(3, 7);
    let b = a; // Copy
    assert_eq!(a, b);
    assert_ne!(a, r(3, 8));
    assert_eq!(a.start, 3);
    assert_eq!(a.end, 7);
    assert!(!format!("{a:?}").is_empty());
}

// ---------------------------------------------------------------------------
// plan_ranges — no ranges
// ---------------------------------------------------------------------------

#[test]
fn plan_empty_total_yields_no_ranges() {
    for &req in &[0usize, 1, 8, 32, 33, usize::MAX] {
        assert!(plan_ranges(0, req, true).is_empty(), "req={req} accepts=true");
        assert!(plan_ranges(0, req, false).is_empty(), "req={req} accepts=false");
    }
}

// ---------------------------------------------------------------------------
// plan_ranges — single range paths
// ---------------------------------------------------------------------------

#[test]
fn plan_without_range_support_is_single_full_range() {
    assert_eq!(plan_ranges(10 * MIB, 8, false), vec![r(0, 10 * MIB - 1)]);
    assert_eq!(plan_ranges(GIB, 32, false), vec![r(0, GIB - 1)]);
    assert_eq!(plan_ranges(1, 8, false), vec![r(0, 0)]);
    assert_eq!(plan_ranges(MAX, usize::MAX, false), vec![r(0, MAX - 1)]);
}

#[test]
fn plan_below_two_mib_is_single_range() {
    assert_eq!(plan_ranges(1, 32, true), vec![r(0, 0)]);
    assert_eq!(plan_ranges(MIB, 8, true), vec![r(0, MIB - 1)]);
    assert_eq!(plan_ranges(MIB + 1, 8, true), vec![r(0, MIB)]);
    assert_eq!(plan_ranges(2 * MIB - 1, 8, true), vec![r(0, 2 * MIB - 2)]);
    assert_eq!(plan_ranges(2 * MIB - 1, 32, true), vec![r(0, 2 * MIB - 2)]);
}

#[test]
fn plan_requested_zero_clamps_to_one_connection() {
    assert_eq!(plan_ranges(100 * MIB, 0, true), vec![r(0, 100 * MIB - 1)]);
    assert_eq!(plan_ranges(MAX, 0, true), vec![r(0, MAX - 1)]);
}

#[test]
fn plan_requested_one_is_single_range() {
    assert_eq!(plan_ranges(100 * MIB, 1, true), vec![r(0, 100 * MIB - 1)]);
}

// ---------------------------------------------------------------------------
// plan_ranges — minimum split boundary
// ---------------------------------------------------------------------------

#[test]
fn plan_exactly_two_mib_splits_into_two_one_mib_parts() {
    assert_eq!(
        plan_ranges(2 * MIB, 8, true),
        vec![r(0, MIB - 1), r(MIB, 2 * MIB - 1)]
    );
}

#[test]
fn plan_two_mib_plus_one_gives_remainder_to_first() {
    assert_eq!(
        plan_ranges(2 * MIB + 1, 8, true),
        vec![r(0, MIB), r(MIB + 1, 2 * MIB)]
    );
}

#[test]
fn plan_just_below_three_mib_is_limited_to_two_parts() {
    // 3 MiB - 1 = 3_145_727 bytes -> total / MiB = 2 parts (1_572_864 + 1_572_863).
    assert_eq!(
        plan_ranges(3 * MIB - 1, 8, true),
        vec![r(0, 1_572_863), r(1_572_864, 3_145_726)]
    );
}

#[test]
fn plan_parts_limited_so_each_holds_at_least_one_mib() {
    let five: Vec<ByteRange> = (0..5).map(|i| r(i * MIB, (i + 1) * MIB - 1)).collect();
    assert_eq!(plan_ranges(5 * MIB, 32, true), five);

    let ranges = plan_ranges(6 * MIB - 1, 32, true);
    assert_partition(&ranges, 6 * MIB - 1, 5);

    let ranges = plan_ranges(31 * MIB + MIB / 2, 32, true);
    assert_partition(&ranges, 31 * MIB + MIB / 2, 31);
}

// ---------------------------------------------------------------------------
// plan_ranges — healthy split paths
// ---------------------------------------------------------------------------

#[test]
fn plan_even_split_eight_mib_eight_connections() {
    let want: Vec<ByteRange> = (0..8).map(|i| r(i * MIB, (i + 1) * MIB - 1)).collect();
    assert_eq!(plan_ranges(8 * MIB, 8, true), want);
}

#[test]
fn plan_default_eight_connections_on_512_mib() {
    let part = 64 * MIB;
    let want: Vec<ByteRange> = (0..8).map(|i| r(i * part, (i + 1) * part - 1)).collect();
    assert_eq!(plan_ranges(512 * MIB, 8, true), want);
}

#[test]
fn plan_remainder_allocated_to_earliest_ranges() {
    let q = 25 * MIB;
    assert_eq!(
        plan_ranges(100 * MIB + 3, 4, true),
        vec![
            r(0, q),
            r(q + 1, 2 * q + 1),
            r(2 * q + 2, 3 * q + 2),
            r(3 * q + 3, 4 * q + 2),
        ]
    );
}

#[test]
fn plan_odd_total_partition_invariants() {
    let total = 1_000 * MIB + 12_345;
    assert_partition(&plan_ranges(total, 7, true), total, 7);
}

// ---------------------------------------------------------------------------
// plan_ranges — connection clamp
// ---------------------------------------------------------------------------

#[test]
fn plan_clamps_connections_to_thirty_two() {
    let at_max = plan_ranges(GIB, 32, true);
    let part = 32 * MIB;
    let want: Vec<ByteRange> = (0..32).map(|i| r(i * part, (i + 1) * part - 1)).collect();
    assert_eq!(at_max, want);

    assert_eq!(plan_ranges(GIB, 33, true), want);
    assert_eq!(plan_ranges(GIB, 1_000, true), want);
    assert_eq!(plan_ranges(GIB, usize::MAX, true), want);
}

#[test]
fn plan_matrix_matches_rules_across_boundaries() {
    let totals = [
        1,
        MIB - 1,
        MIB,
        2 * MIB - 1,
        2 * MIB,
        2 * MIB + 1,
        3 * MIB - 1,
        3 * MIB,
        7 * MIB + 7,
        8 * MIB - 1,
        8 * MIB,
        32 * MIB - 1,
        32 * MIB,
        33 * MIB,
        GIB + 31,
        MAX / 2,
        MAX - 1,
        MAX,
    ];
    let requests = [0usize, 1, 2, 3, 7, 8, 9, 31, 32, 33, 64, usize::MAX];
    for &total in &totals {
        for &req in &requests {
            for &acc in &[true, false] {
                let ranges = plan_ranges(total, req, acc);
                assert_partition(&ranges, total, expected_parts(total, req, acc));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// plan_ranges — u64::MAX / no overflow
// ---------------------------------------------------------------------------

#[test]
fn plan_u64_max_thirty_two_parts_exact() {
    let ranges = plan_ranges(MAX, 32, true);
    assert_eq!(ranges.len(), 32);
    // u64::MAX = 32 * (2^59 - 1) + 31 -> first 31 parts are 2^59, last is 2^59 - 1.
    assert_eq!(ranges[0], r(0, P59 - 1));
    assert_eq!(ranges[1], r(P59, 2 * P59 - 1));
    assert_eq!(ranges[30], r(30 * P59, 31 * P59 - 1));
    assert_eq!(ranges[31], r(31 * P59, MAX - 1));
    assert_eq!(ranges[31].start, 17_870_283_321_406_128_128);
    assert_partition(&ranges, MAX, 32);
}

#[test]
fn plan_u64_max_single_and_odd_counts() {
    assert_eq!(plan_ranges(MAX, 1, true), vec![r(0, MAX - 1)]);
    assert_eq!(plan_ranges(MAX, 8, false), vec![r(0, MAX - 1)]);
    assert_partition(&plan_ranges(MAX, 7, true), MAX, 7);
    assert_partition(&plan_ranges(MAX, 3, true), MAX, 3);
    assert_partition(&plan_ranges(MAX - 1, 3, true), MAX - 1, 3);
    assert_partition(&plan_ranges(MAX, usize::MAX, true), MAX, 32);
}

// ---------------------------------------------------------------------------
// validate_content_range — healthy paths
// ---------------------------------------------------------------------------

#[test]
fn validate_accepts_exact_match() {
    accept("bytes 0-99/100", r(0, 99), 100);
    accept("bytes 0-0/1", r(0, 0), 1);
    accept("bytes 50-74/100", r(50, 74), 100);
    accept("bytes 99-99/100", r(99, 99), 100);
    accept("bytes 1048576-2097151/2097152", r(MIB, 2 * MIB - 1), 2 * MIB);
}

#[test]
fn validate_range_unit_is_case_insensitive() {
    accept("Bytes 0-99/100", r(0, 99), 100);
    accept("BYTES 0-99/100", r(0, 99), 100);
    accept("bYtEs 0-99/100", r(0, 99), 100);
}

#[test]
fn validate_accepts_u64_max_extremes() {
    accept(
        "bytes 0-18446744073709551614/18446744073709551615",
        r(0, MAX - 1),
        MAX,
    );
    accept(
        "bytes 17870283321406128128-18446744073709551614/18446744073709551615",
        r(31 * P59, MAX - 1),
        MAX,
    );
    accept(
        "bytes 18446744073709551614-18446744073709551614/18446744073709551615",
        r(MAX - 1, MAX - 1),
        MAX,
    );
}

#[test]
fn validate_accepts_every_planned_range() {
    for &(total, req) in &[(100 * MIB + 3, 4usize), (GIB, 32), (MAX, 32), (3 * MIB - 1, 8)] {
        for br in plan_ranges(total, req, true) {
            let header = format!("bytes {}-{}/{}", br.start, br.end, total);
            accept(&header, br, total);
        }
    }
}

// ---------------------------------------------------------------------------
// validate_content_range — wildcards
// ---------------------------------------------------------------------------

#[test]
fn validate_rejects_wildcards() {
    reject("bytes */100", r(0, 99), 100);
    reject("bytes 0-99/*", r(0, 99), 100);
    reject("bytes */*", r(0, 99), 100);
    reject("* 0-99/100", r(0, 99), 100);
    reject("bytes *-99/100", r(0, 99), 100);
    reject("bytes 0-*/100", r(0, 99), 100);
}

// ---------------------------------------------------------------------------
// validate_content_range — malformed structure / extra components
// ---------------------------------------------------------------------------

#[test]
fn validate_rejects_missing_components() {
    let e = r(0, 99);
    reject("", e, 100);
    reject("bytes", e, 100);
    reject("bytes ", e, 100);
    reject("0-99/100", e, 100);
    reject("bytes0-99/100", e, 100);
    reject("bytes 0-99", e, 100);
    reject("bytes 0-99/", e, 100);
    reject("bytes -99/100", e, 100);
    reject("bytes 0-/100", e, 100);
    reject("bytes 0/100", e, 100);
    reject("bytes 099/100", e, 100);
    reject("bytes /100", e, 100);
    reject("bytes -/", e, 100);
}

#[test]
fn validate_rejects_extra_components() {
    let e = r(0, 99);
    reject("bytes 0-99/100/100", e, 100);
    reject("bytes 0-99/100 extra", e, 100);
    reject("bytes 0-99-100/100", e, 100);
    reject("bytes 0-99/100,bytes 0-99/100", e, 100);
    reject("bytes 0-99/100, 0-99/100", e, 100);
    reject("bytes 0-99,0-99/100", e, 100);
    reject("bytes 0-99/100;", e, 100);
    reject("bytes bytes 0-99/100", e, 100);
    reject("bytes 0-99 /100", e, 100);
    reject("bytes 0 -99/100", e, 100);
    reject("bytes 0- 99/100", e, 100);
    reject("bytes 0-99/ 100", e, 100);
    // RFC 9110: exactly one SP between unit and range.
    reject("bytes  0-99/100", e, 100);
    reject("bytes\t0-99/100", e, 100);
}

#[test]
fn validate_rejects_non_ascii_and_control_chars() {
    let e = r(0, 99);
    reject("bytes 0-99/100\0", e, 100);
    reject("bytes 0-99/100\r\n", e, 100);
    reject("bytes\u{00A0}0-99/100", e, 100); // NBSP separator
    reject("bytes 0-99\u{2215}100", e, 100); // division slash
    reject("bytes 0\u{2010}99/100", e, 100); // unicode hyphen
}

// ---------------------------------------------------------------------------
// validate_content_range — invalid numbers
// ---------------------------------------------------------------------------

#[test]
fn validate_rejects_invalid_numbers() {
    let e = r(0, 99);
    reject("bytes a-99/100", e, 100);
    reject("bytes 0-9z/100", e, 100);
    reject("bytes 0-99/1e2", e, 100);
    reject("bytes 0x0-99/100", e, 100);
    reject("bytes 0.0-99/100", e, 100);
    reject("bytes 0-99/100.0", e, 100);
    reject("bytes 0_0-99/100", e, 100);
    // Signs are not digits (u64::from_str would accept a leading '+').
    reject("bytes +0-99/100", e, 100);
    reject("bytes 0-+99/100", e, 100);
    reject("bytes 0-99/+100", e, 100);
    reject("bytes -0-99/100", e, 100);
    // Non-ASCII digits.
    reject("bytes \u{FF10}-99/100", e, 100); // fullwidth zero
    reject("bytes \u{0660}-99/100", e, 100); // arabic-indic zero
}

#[test]
fn validate_rejects_numeric_overflow() {
    // 2^64 does not fit in u64.
    reject(
        "bytes 0-18446744073709551614/18446744073709551616",
        r(0, MAX - 1),
        MAX,
    );
    reject(
        "bytes 18446744073709551616-18446744073709551614/18446744073709551615",
        r(0, MAX - 1),
        MAX,
    );
    reject(
        "bytes 0-18446744073709551616/18446744073709551615",
        r(0, MAX - 1),
        MAX,
    );
    reject(
        "bytes 0-99/99999999999999999999999999999999",
        r(0, 99),
        100,
    );
}

// ---------------------------------------------------------------------------
// validate_content_range — out of bounds
// ---------------------------------------------------------------------------

#[test]
fn validate_rejects_out_of_bounds() {
    // end == total (inclusive end must be < total)
    reject("bytes 0-100/100", r(0, 100), 100);
    reject("bytes 100-100/100", r(100, 100), 100);
    reject("bytes 50-150/100", r(50, 150), 100);
    // start > end
    reject("bytes 50-49/100", r(50, 49), 100);
    // zero total
    reject("bytes 0-0/0", r(0, 0), 0);
    // end == u64::MAX == total
    reject(
        "bytes 0-18446744073709551615/18446744073709551615",
        r(0, MAX),
        MAX,
    );
}

// ---------------------------------------------------------------------------
// validate_content_range — mismatches
// ---------------------------------------------------------------------------

#[test]
fn validate_rejects_mismatches() {
    let e = r(0, 99);
    reject("bytes 1-99/100", e, 100); // start mismatch
    reject("bytes 0-98/100", e, 100); // end mismatch
    reject("bytes 0-99/200", e, 100); // header total != expected total
    reject("bytes 0-99/100", e, 200); // expected total != header total
    reject("bytes 0-99/99", e, 99); // fits header grammar but end out of total
    reject("bytes 99-0/100", e, 100); // swapped
    reject("bytes 0-0/100", e, 100);

    let planned = plan_ranges(8 * MIB, 8, true);
    let header = format!("bytes {}-{}/{}", planned[1].start, planned[1].end, 8 * MIB);
    accept(&header, planned[1], 8 * MIB);
    reject(&header, planned[0], 8 * MIB);
    reject(&header, planned[2], 8 * MIB);
}

// ---------------------------------------------------------------------------
// validate_content_range — unknown units
// ---------------------------------------------------------------------------

#[test]
fn validate_rejects_unknown_units() {
    let e = r(0, 99);
    reject("items 0-99/100", e, 100);
    reject("byte 0-99/100", e, 100);
    reject("bytess 0-99/100", e, 100);
    reject("bits 0-99/100", e, 100);
    reject("none 0-99/100", e, 100);
    reject("bytes=0-99/100", e, 100);
    reject("bytes: 0-99/100", e, 100);
    reject("xbytes 0-99/100", e, 100);
    // Only ASCII case folding: U+017F LATIN SMALL LETTER LONG S uppercases to 'S'.
    reject("byte\u{017F} 0-99/100", e, 100);
    reject("byt\u{00E9}s 0-99/100", e, 100);
}
