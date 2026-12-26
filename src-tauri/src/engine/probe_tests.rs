#[path = "probe.rs"]
mod probe;

use probe::{classify, ProbeDecision};

// CORE-02 Wave 1 — HTTP probe response classification.
// TDD RED harness. Standalone: `rustc --edition 2021 --test probe_tests.rs`.
// Guidance: SPEC.md §3.2.
//
// Header values arrive already trimmed by the caller; there is no whitespace
// tolerance inside them.

const MAX: u64 = u64::MAX;
/// u64::MAX as a decimal string.
const MAX_STR: &str = "18446744073709551615";
/// u64::MAX + 1 as a decimal string.
const MAX_PLUS_1: &str = "18446744073709551616";
/// Far beyond u64 range.
const HUGE: &str = "99999999999999999999999999999999999999";

fn ranged(total: u64) -> ProbeDecision {
    ProbeDecision::Ranged { total }
}

fn single(total: Option<u64>) -> ProbeDecision {
    ProbeDecision::Single { total }
}

fn check(status: u16, cr: Option<&str>, cl: Option<&str>, expected: ProbeDecision) {
    let got = classify(status, cr, cl);
    assert_eq!(
        got, expected,
        "classify(status={status}, content_range={cr:?}, content_length={cl:?})"
    );
}

fn reject(status: u16, cr: Option<&str>, cl: Option<&str>) {
    check(status, cr, cl, ProbeDecision::Reject);
}

// ---------------------------------------------------------------------------
// 206 Partial Content — valid
// ---------------------------------------------------------------------------

#[test]
fn p206_valid_without_content_length() {
    check(206, Some("bytes 0-0/1000"), None, ranged(1000));
}

#[test]
fn p206_valid_with_content_length_one() {
    check(206, Some("bytes 0-0/1000"), Some("1"), ranged(1000));
}

#[test]
fn p206_minimum_total_is_one() {
    check(206, Some("bytes 0-0/1"), None, ranged(1));
    check(206, Some("bytes 0-0/1"), Some("1"), ranged(1));
}

#[test]
fn p206_total_u64_max() {
    let cr = format!("bytes 0-0/{MAX_STR}");
    check(206, Some(&cr), None, ranged(MAX));
    check(206, Some(&cr), Some("1"), ranged(MAX));
}

#[test]
fn p206_total_u64_max_minus_one() {
    check(206, Some("bytes 0-0/18446744073709551614"), None, ranged(MAX - 1));
}

#[test]
fn p206_unit_is_ascii_case_insensitive() {
    for unit in ["bytes", "BYTES", "Bytes", "bYtEs", "byteS"] {
        let cr = format!("{unit} 0-0/42");
        check(206, Some(&cr), None, ranged(42));
    }
}

// ---------------------------------------------------------------------------
// 206 — Content-Range missing / wrong range / bounds
// ---------------------------------------------------------------------------

#[test]
fn p206_missing_content_range_rejects() {
    reject(206, None, None);
    reject(206, None, Some("1"));
    reject(206, None, Some("1000"));
}

#[test]
fn p206_zero_total_rejects() {
    reject(206, Some("bytes 0-0/0"), None);
    reject(206, Some("bytes 0-0/0"), Some("1"));
}

#[test]
fn p206_range_other_than_0_0_rejects() {
    for cr in [
        "bytes 0-1/1000",
        "bytes 1-1/1000",
        "bytes 0-999/1000",
        "bytes 1-0/1000",
        "bytes 5-9/1000",
        "bytes 0-1/1",
        "bytes 999-999/1000",
    ] {
        reject(206, Some(cr), None);
        reject(206, Some(cr), Some("1"));
    }
}

#[test]
fn p206_range_numbers_overflow_rejects() {
    let start_overflow = format!("bytes {MAX_PLUS_1}-0/1000");
    let end_overflow = format!("bytes 0-{MAX_PLUS_1}/1000");
    let both_max = format!("bytes {MAX_STR}-{MAX_STR}/{MAX_STR}");
    reject(206, Some(&start_overflow), None);
    reject(206, Some(&end_overflow), None);
    reject(206, Some(&both_max), None);
}

#[test]
fn p206_total_overflow_rejects() {
    let cr1 = format!("bytes 0-0/{MAX_PLUS_1}");
    let cr2 = format!("bytes 0-0/{HUGE}");
    reject(206, Some(&cr1), None);
    reject(206, Some(&cr1), Some("1"));
    reject(206, Some(&cr2), None);
}

// ---------------------------------------------------------------------------
// 206 — wildcards
// ---------------------------------------------------------------------------

#[test]
fn p206_wildcards_reject() {
    for cr in [
        "bytes */1000",
        "bytes */0",
        "bytes */*",
        "bytes 0-0/*",
        "bytes *-0/1000",
        "bytes 0-*/1000",
        "bytes *",
        "*",
    ] {
        reject(206, Some(cr), None);
        reject(206, Some(cr), Some("1"));
    }
}

// ---------------------------------------------------------------------------
// 206 — malformed Content-Range grammar
// ---------------------------------------------------------------------------

#[test]
fn p206_malformed_unit_rejects() {
    for cr in [
        "byte 0-0/1000",
        "bytess 0-0/1000",
        "items 0-0/1000",
        "bits 0-0/1000",
        " 0-0/1000",
        "0-0/1000",
        "bytes=0-0/1000",
        "bytes:0-0/1000",
        "bytes0-0/1000",
        "xbytes 0-0/1000",
    ] {
        reject(206, Some(cr), None);
    }
}

#[test]
fn p206_non_ascii_case_folding_rejects() {
    // U+017F LATIN SMALL LETTER LONG S folds to 's' under Unicode rules.
    reject(206, Some("byte\u{017F} 0-0/1000"), None);
    // Fullwidth letters must not match either.
    reject(206, Some("\u{FF42}\u{FF59}\u{FF54}\u{FF45}\u{FF53} 0-0/1000"), None);
    // Cyrillic DZE (U+0405) is a visual confusable for 'S'.
    reject(206, Some("BYTE\u{0405} 0-0/1000"), None);
}

#[test]
fn p206_whitespace_inside_rejects() {
    for cr in [
        "bytes  0-0/1000",
        "bytes\t0-0/1000",
        "bytes\u{00A0}0-0/1000",
        "bytes 0 -0/1000",
        "bytes 0- 0/1000",
        "bytes 0-0 /1000",
        "bytes 0-0/ 1000",
        "bytes 0-0/1000 ",
        " bytes 0-0/1000",
        "bytes 0-0/10 00",
        "bytes\n0-0/1000",
    ] {
        reject(206, Some(cr), None);
    }
}

#[test]
fn p206_missing_parts_rejects() {
    for cr in [
        "",
        "bytes",
        "bytes ",
        "bytes 0-0",
        "bytes 0-0/",
        "bytes 0-/1000",
        "bytes -0/1000",
        "bytes -/1000",
        "bytes 0/1000",
        "bytes /1000",
        "bytes 00/1000",
    ] {
        reject(206, Some(cr), None);
    }
}

#[test]
fn p206_extra_parts_rejects() {
    for cr in [
        "bytes 0-0/1000/1000",
        "bytes 0-0-0/1000",
        "bytes 0-0/1000,bytes 0-0/1000",
        "bytes 0-0/1000, 0-0/1000",
        "bytes 0-0/1000;x",
        "bytes 0-0/1000x",
        "bytes 0-0//1000",
        "bytes 0--0/1000",
    ] {
        reject(206, Some(cr), None);
    }
}

#[test]
fn p206_signed_or_non_decimal_numbers_reject() {
    for cr in [
        "bytes +0-0/1000",
        "bytes 0-+0/1000",
        "bytes 0-0/+1000",
        "bytes 0-0/-1000",
        "bytes -0-0/1000",
        "bytes 0-0/1e3",
        "bytes 0-0/0x10",
        "bytes 0-0/1_000",
        "bytes 0-0/1,000",
        "bytes 0-0/1.0",
        "bytes 0-0/abc",
        // Fullwidth and Arabic-Indic digits.
        "bytes 0-0/\u{FF11}\u{FF10}",
        "bytes \u{0660}-\u{0660}/1000",
        "bytes 0-0/\u{0661}\u{0660}",
    ] {
        reject(206, Some(cr), None);
    }
}

// ---------------------------------------------------------------------------
// 206 — Content-Length consistency
// ---------------------------------------------------------------------------

#[test]
fn p206_content_length_not_one_rejects() {
    for cl in ["0", "2", "10", "1000", "999", MAX_STR] {
        reject(206, Some("bytes 0-0/1000"), Some(cl));
    }
}

#[test]
fn p206_content_length_equal_to_total_rejects() {
    // A server returning the full body with 206 is inconsistent.
    reject(206, Some("bytes 0-0/1000"), Some("1000"));
    // Total of 1 with Content-Length 1 is fine (covered elsewhere), but 2 is not.
    reject(206, Some("bytes 0-0/1"), Some("2"));
}

#[test]
fn p206_malformed_content_length_rejects() {
    for cl in [
        "",
        " ",
        "+1",
        "-1",
        " 1",
        "1 ",
        "1\t",
        "1,1",
        "1, 1",
        "1.0",
        "1e0",
        "0x1",
        "one",
        "\u{FF11}",
        "\u{0661}",
        HUGE,
        MAX_PLUS_1,
    ] {
        reject(206, Some("bytes 0-0/1000"), Some(cl));
    }
}

#[test]
fn p206_never_single_or_empty() {
    // Any malformed 206 must never be treated as a usable single/empty download.
    let cases: [(Option<&str>, Option<&str>); 6] = [
        (None, None),
        (Some("bytes 0-0/0"), None),
        (Some("bytes */0"), None),
        (Some("garbage"), Some("0")),
        (Some("bytes 0-0/1000"), Some("0")),
        (Some("bytes 0-999/1000"), Some("1000")),
    ];
    for (cr, cl) in cases {
        let got = classify(206, cr, cl);
        assert_eq!(got, ProbeDecision::Reject, "206 cr={cr:?} cl={cl:?}");
    }
}

// ---------------------------------------------------------------------------
// 200 OK
// ---------------------------------------------------------------------------

#[test]
fn p200_absent_length_is_single_unknown() {
    check(200, None, None, single(None));
}

#[test]
fn p200_zero_length_is_empty() {
    check(200, None, Some("0"), ProbeDecision::Empty);
}

#[test]
fn p200_positive_length_is_single_known() {
    check(200, None, Some("1"), single(Some(1)));
    check(200, None, Some("1000"), single(Some(1000)));
    check(200, None, Some("1048576"), single(Some(1_048_576)));
}

#[test]
fn p200_length_u64_max() {
    check(200, None, Some(MAX_STR), single(Some(MAX)));
    check(200, None, Some("18446744073709551614"), single(Some(MAX - 1)));
}

#[test]
fn p200_length_overflow_rejects() {
    reject(200, None, Some(MAX_PLUS_1));
    reject(200, None, Some(HUGE));
    reject(200, None, Some("18446744073709551620"));
}

#[test]
fn p200_malformed_length_rejects() {
    for cl in [
        "",
        " ",
        "+5",
        "-5",
        "-0",
        " 5",
        "5 ",
        "5\t",
        "1 000",
        "1,000",
        "5,5",
        "5, 5",
        "5.0",
        "5e3",
        "0x10",
        "1_000",
        "abc",
        "5abc",
        "abc5",
        "*",
        "\u{FF15}",
        "\u{0665}",
        "5\u{00A0}",
    ] {
        reject(200, None, Some(cl));
    }
}

#[test]
fn p200_ignores_content_range() {
    // Any Content-Range on a 200 is ignored entirely — valid, malformed or wildcard.
    for cr in [
        "bytes 0-0/1000",
        "bytes 0-99/100",
        "bytes */0",
        "bytes */*",
        "garbage",
        "",
        "bytes 0-0/18446744073709551616",
    ] {
        check(200, Some(cr), None, single(None));
        check(200, Some(cr), Some("0"), ProbeDecision::Empty);
        check(200, Some(cr), Some("500"), single(Some(500)));
        reject(200, Some(cr), Some("nope"));
    }
}

#[test]
fn p200_content_range_does_not_make_it_ranged() {
    let got = classify(200, Some("bytes 0-0/1000"), Some("1"));
    assert_eq!(got, single(Some(1)));
    assert_ne!(got, ranged(1000));
}

// ---------------------------------------------------------------------------
// 416 Range Not Satisfiable
// ---------------------------------------------------------------------------

#[test]
fn p416_star_slash_zero_is_empty() {
    check(416, Some("bytes */0"), None, ProbeDecision::Empty);
}

#[test]
fn p416_unit_is_ascii_case_insensitive() {
    check(416, Some("BYTES */0"), None, ProbeDecision::Empty);
    check(416, Some("Bytes */0"), None, ProbeDecision::Empty);
}

#[test]
fn p416_non_ascii_unit_rejects() {
    reject(416, Some("byte\u{017F} */0"), None);
}

#[test]
fn p416_missing_content_range_rejects() {
    reject(416, None, None);
    reject(416, None, Some("0"));
}

#[test]
fn p416_nonzero_length_rejects() {
    for cr in ["bytes */1", "bytes */1000", "bytes */18446744073709551615"] {
        reject(416, Some(cr), None);
    }
}

#[test]
fn p416_overflow_rejects() {
    let cr1 = format!("bytes */{MAX_PLUS_1}");
    let cr2 = format!("bytes */{HUGE}");
    reject(416, Some(&cr1), None);
    reject(416, Some(&cr2), None);
}

#[test]
fn p416_other_forms_reject() {
    for cr in [
        "",
        "bytes",
        "bytes */",
        "bytes */*",
        "bytes *",
        "*/0",
        "bytes*/0",
        "bytes  */0",
        "bytes\t*/0",
        "bytes * /0",
        "bytes */ 0",
        "bytes */0 ",
        " bytes */0",
        "bytes **/0",
        "bytes */0/0",
        "bytes */+0",
        "bytes */-0",
        "bytes */0x0",
        "bytes */\u{FF10}",
        "bytes 0-0/0",
        "bytes 0-0/1000",
        "items */0",
        "byte */0",
        "bytes=*/0",
    ] {
        reject(416, Some(cr), None);
    }
}

// ---------------------------------------------------------------------------
// Every other status code rejects
// ---------------------------------------------------------------------------

#[test]
fn other_statuses_reject_even_with_valid_looking_headers() {
    let statuses: [u16; 26] = [
        0, 1, 100, 101, 199, 201, 202, 203, 204, 205, 207, 226, 299, 300, 301, 302, 304, 307,
        308, 400, 404, 415, 417, 500, 503, u16::MAX,
    ];
    let headers: [(Option<&str>, Option<&str>); 8] = [
        (None, None),
        (None, Some("0")),
        (None, Some("1000")),
        (Some("bytes 0-0/1000"), None),
        (Some("bytes 0-0/1000"), Some("1")),
        (Some("bytes */0"), None),
        (Some("bytes */0"), Some("0")),
        (Some("garbage"), Some("garbage")),
    ];
    for status in statuses {
        for (cr, cl) in headers {
            reject(status, cr, cl);
        }
    }
}

#[test]
fn neighbouring_status_codes_reject() {
    // Off-by-one neighbours of the three accepted codes.
    for status in [199u16, 201, 205, 207, 415, 417] {
        reject(status, Some("bytes 0-0/1000"), Some("1"));
        reject(status, None, Some("1000"));
        reject(status, Some("bytes */0"), None);
    }
}

#[test]
fn derives_debug_partial_eq_eq() {
    fn assert_eq_impl<T: Eq + std::fmt::Debug>() {}
    assert_eq_impl::<ProbeDecision>();
    assert_eq!(ranged(5), ranged(5));
    assert_ne!(ranged(5), ranged(6));
    assert_ne!(single(None), single(Some(0)));
    assert_ne!(ProbeDecision::Empty, ProbeDecision::Reject);
    assert!(!format!("{:?}", ranged(5)).is_empty());
}
