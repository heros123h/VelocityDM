use serde_json::{json, Value};

use crate::protocol::{
    fail_open_response, parse_request, parse_response, recover_request_id, AppVersion,
    MessageKind, ProtocolError, RequestId, HOST_VERSION,
};

const ID: &str = "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b";
const OTHER_ID: &str = "99999999-9999-4999-8999-999999999999";
const URL: &str = "https://downloads.example.test/archive.zip?token=secret-url-token";
const COOKIE_VALUE: &str = "cookie-secret-value";
const HEADER_VALUE: &str = "header-secret-value";

fn full_request() -> Value {
    json!({
        "protocolVersion": 1,
        "requestId": ID,
        "type": "INTERCEPT_DOWNLOAD",
        "payload": {
            "url": URL,
            "pageUrl": "https://example.test/releases",
            "pageTitle": "Example Releases",
            "suggestedFileName": "archive.zip",
            "mimeType": "application/zip",
            "fileSize": 1_073_741_824u64,
            "headers": { "Referer": "https://example.test/releases", "X-Secret": HEADER_VALUE },
            "cookies": [
                { "name": "session_id", "value": COOKIE_VALUE, "domain": ".example.test", "path": "/" }
            ]
        }
    })
}

fn bytes(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).unwrap()
}

fn with_payload_field(field: &str, value: Value) -> Vec<u8> {
    let mut request = full_request();
    request["payload"][field] = value;
    bytes(&request)
}

#[test]
fn request_ids_follow_the_extension_uuid_format() {
    for valid in [
        ID,
        "3F2B8C1E-4A5D-4E6F-9A7B-1C2D3E4F5A6B",
        "00000000-0000-1000-8000-000000000000",
        "ffffffff-ffff-5fff-bfff-ffffffffffff",
    ] {
        assert!(RequestId::parse(valid).is_some(), "{valid}");
    }
    for invalid in [
        "",
        "not-a-uuid",
        "3f2b8c1e4a5d4e6f9a7b1c2d3e4f5a6b",
        "{3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b}",
        "3f2b8c1e-4a5d-0e6f-9a7b-1c2d3e4f5a6b",
        "3f2b8c1e-4a5d-6e6f-9a7b-1c2d3e4f5a6b",
        "3f2b8c1e-4a5d-4e6f-7a7b-1c2d3e4f5a6b",
        "3f2b8c1e-4a5d-4e6f-ca7b-1c2d3e4f5a6b",
        "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6g",
        " 3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b",
        "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b\n",
    ] {
        assert!(RequestId::parse(invalid).is_none(), "{invalid:?}");
    }
}

#[test]
fn valid_request_preserves_every_supported_field() {
    let request = parse_request(&bytes(&full_request())).unwrap();

    assert_eq!(request.request_id.as_str(), ID);
    assert_eq!(request.kind, MessageKind::InterceptDownload);
    let payload = &request.payload;
    assert_eq!(payload.url.as_deref(), Some(URL));
    assert_eq!(payload.page_url.as_deref(), Some("https://example.test/releases"));
    assert_eq!(payload.page_title.as_deref(), Some("Example Releases"));
    assert_eq!(payload.suggested_file_name.as_deref(), Some("archive.zip"));
    assert_eq!(payload.mime_type.as_deref(), Some("application/zip"));
    assert_eq!(payload.file_size, Some(1_073_741_824));
    assert_eq!(payload.headers.get("X-Secret").map(String::as_str), Some(HEADER_VALUE));
    assert_eq!(payload.cookies.len(), 1);
    assert_eq!(payload.cookies[0].value, COOKIE_VALUE);
    assert_eq!(payload.cookies[0].path, "/");
}

#[test]
fn wire_encoding_round_trips_and_drops_unknown_fields() {
    let mut raw = full_request();
    raw["extra"] = json!("top-level");
    raw["payload"]["unknown"] = json!({ "nested": true });
    raw["payload"]["cookies"][0]["httpOnly"] = json!(true);
    let request = parse_request(&bytes(&raw)).unwrap();

    let wire = request.to_wire();
    let encoded: Value = serde_json::from_slice(&wire).unwrap();
    assert!(encoded.get("extra").is_none());
    assert!(encoded["payload"].get("unknown").is_none());
    assert!(encoded["payload"]["cookies"][0].get("httpOnly").is_none());
    assert_eq!(encoded["protocolVersion"], json!(1));
    assert_eq!(encoded["requestId"], json!(ID));
    assert_eq!(encoded["type"], json!("INTERCEPT_DOWNLOAD"));
    assert_eq!(parse_request(&wire).unwrap(), request);
}

#[test]
fn ping_accepts_an_empty_payload_and_every_type_is_supported() {
    let ping = json!({ "protocolVersion": 1, "requestId": ID, "type": "PING", "payload": {} });
    let request = parse_request(&bytes(&ping)).unwrap();
    assert_eq!(request.kind, MessageKind::Ping);
    assert!(request.payload.url.is_none());

    for (name, kind) in [
        ("INTERCEPT_DOWNLOAD", MessageKind::InterceptDownload),
        ("DOWNLOAD_MEDIA_STREAM", MessageKind::DownloadMediaStream),
        ("DOWNLOAD_SOCIAL_VIDEO", MessageKind::DownloadSocialVideo),
    ] {
        let mut raw = full_request();
        raw["type"] = json!(name);
        assert_eq!(parse_request(&bytes(&raw)).unwrap().kind, kind);
    }
}

#[test]
fn malformed_envelopes_are_rejected() {
    let mut cases: Vec<(Vec<u8>, ProtocolError)> = vec![
        (b"not json".to_vec(), ProtocolError::InvalidJson),
        (b"\xff\xfe".to_vec(), ProtocolError::InvalidJson),
        (b"[]".to_vec(), ProtocolError::NotAnObject),
    ];
    let mut envelope = |key: &str, value: Option<Value>, expected| {
        let mut raw = full_request();
        match value {
            Some(value) => raw[key] = value,
            None => {
                raw.as_object_mut().unwrap().remove(key);
            }
        }
        cases.push((bytes(&raw), expected));
    };
    envelope("requestId", None, ProtocolError::InvalidRequestId);
    envelope("requestId", Some(json!("not-a-uuid")), ProtocolError::InvalidRequestId);
    envelope("requestId", Some(json!(42)), ProtocolError::InvalidRequestId);
    envelope("protocolVersion", None, ProtocolError::UnsupportedVersion);
    envelope("protocolVersion", Some(json!(2)), ProtocolError::UnsupportedVersion);
    envelope("protocolVersion", Some(json!("1")), ProtocolError::UnsupportedVersion);
    envelope("protocolVersion", Some(json!(1.5)), ProtocolError::UnsupportedVersion);
    envelope("type", None, ProtocolError::UnsupportedType);
    envelope("type", Some(json!("ping")), ProtocolError::UnsupportedType);
    envelope("type", Some(json!("OPEN_URL")), ProtocolError::UnsupportedType);
    envelope("payload", None, ProtocolError::InvalidPayload);
    envelope("payload", Some(json!([])), ProtocolError::InvalidPayload);
    envelope("payload", Some(Value::Null), ProtocolError::InvalidPayload);

    for (input, expected) in cases {
        assert_eq!(parse_request(&input).unwrap_err(), expected);
    }
}

#[test]
fn invalid_payload_fields_are_rejected() {
    let long_title = "t".repeat(257);
    let cases = [
        ("url", json!("ftp://example.test/file")),
        ("url", json!("javascript:alert(1)")),
        ("url", json!("https://")),
        ("url", json!("https:///path")),
        ("url", json!("https://example.test/\u{0007}")),
        ("url", json!(17)),
        ("pageUrl", json!("file:///C:/secret.txt")),
        ("pageTitle", json!("   ")),
        ("pageTitle", json!(long_title)),
        ("pageTitle", json!("bad\ntitle")),
        ("suggestedFileName", json!("")),
        ("mimeType", json!(["application/zip"])),
        ("fileSize", json!(-1)),
        ("fileSize", json!(1.5)),
        ("fileSize", json!(9_007_199_254_740_992u64)),
        ("headers", json!(["Referer"])),
        ("headers", json!({ "Referer": 1 })),
        ("headers", json!({ "": "x" })),
        ("headers", json!({ "X-Bad": "a\r\nInjected: 1" })),
        ("cookies", json!({})),
        ("cookies", json!([{ "name": "", "value": "v", "domain": "d", "path": "/" }])),
        ("cookies", json!([{ "name": "n", "value": "v", "domain": "", "path": "/" }])),
        ("cookies", json!([{ "name": "n", "value": "v", "domain": "d", "path": "p" }])),
        ("cookies", json!([{ "name": "n", "domain": "d", "path": "/" }])),
    ];
    for (field, value) in cases {
        let error = parse_request(&with_payload_field(field, value)).unwrap_err();
        assert!(
            matches!(error, ProtocolError::InvalidField(_)),
            "{field}: {error:?}"
        );
    }

    let mut missing_url = full_request();
    missing_url["payload"].as_object_mut().unwrap().remove("url");
    assert_eq!(
        parse_request(&bytes(&missing_url)).unwrap_err(),
        ProtocolError::InvalidField("url")
    );

    let many_headers: serde_json::Map<String, Value> = (0..257)
        .map(|index| (format!("X-{index}"), json!("v")))
        .collect();
    let error =
        parse_request(&with_payload_field("headers", Value::Object(many_headers))).unwrap_err();
    assert_eq!(error, ProtocolError::InvalidField("headers"));
}

#[test]
fn accepted_url_forms_match_the_extension() {
    for url in [
        "http://example.test",
        "HTTPS://Example.Test/a b?q=1#f",
        "https://user:pass@example.test:8443/x",
        "https://[2001:db8::1]:443/file.bin",
    ] {
        let parsed = parse_request(&with_payload_field("url", json!(url))).unwrap();
        assert_eq!(parsed.payload.url.as_deref(), Some(url));
    }
}

#[test]
fn recovers_only_valid_request_ids_from_rejected_requests() {
    let mut raw = full_request();
    raw["protocolVersion"] = json!(2);
    assert_eq!(
        recover_request_id(&bytes(&raw)).as_ref().map(RequestId::as_str),
        Some(ID)
    );
    raw["requestId"] = json!("not-a-uuid");
    assert!(recover_request_id(&bytes(&raw)).is_none());
    assert!(recover_request_id(b"garbage").is_none());
}

#[test]
fn debug_output_never_contains_request_data() {
    let request = parse_request(&bytes(&full_request())).unwrap();
    let rendered = format!("{request:?} {:?}", request.payload.cookies[0]);

    for secret in [URL, "secret-url-token", COOKIE_VALUE, HEADER_VALUE, "session_id", "example.test", "archive.zip"] {
        assert!(!rendered.contains(secret), "Debug leaked {secret}");
    }
    assert!(rendered.contains("cookie_count: 1"));
}

#[test]
fn protocol_errors_render_static_codes_only() {
    let error = parse_request(&with_payload_field("url", json!("ftp://secret.example/x"))).unwrap_err();
    let rendered = format!("{error} {error:?}");
    assert!(!rendered.contains("secret.example"));
    assert_eq!(error.to_string(), "invalid_field(url)");
}

fn expected_id() -> RequestId {
    RequestId::parse(ID).unwrap()
}

#[test]
fn response_must_echo_the_exact_request_id() {
    let valid = json!({ "requestId": ID, "ok": true, "accepted": true, "appVersion": "1.0.0" });
    let response = parse_response(&bytes(&valid), &expected_id()).unwrap();
    assert!(response.ok && response.accepted);
    assert_eq!(response.app_version.as_str(), "1.0.0");

    let mismatched = json!({ "requestId": OTHER_ID, "ok": true, "accepted": true, "appVersion": "1.0.0" });
    assert_eq!(
        parse_response(&bytes(&mismatched), &expected_id()).unwrap_err(),
        ProtocolError::MismatchedRequestId
    );
    let case_changed = json!({
        "requestId": ID.to_ascii_uppercase(), "ok": true, "accepted": true, "appVersion": "1.0.0"
    });
    assert_eq!(
        parse_response(&bytes(&case_changed), &expected_id()).unwrap_err(),
        ProtocolError::MismatchedRequestId
    );
}

#[test]
fn malformed_responses_are_rejected() {
    let long_version = "1".repeat(65);
    for raw in [
        json!({ "ok": true, "accepted": true, "appVersion": "1.0.0" }),
        json!({ "requestId": ID, "ok": "true", "accepted": true, "appVersion": "1.0.0" }),
        json!({ "requestId": ID, "ok": true, "accepted": 1, "appVersion": "1.0.0" }),
        json!({ "requestId": ID, "ok": true, "accepted": true }),
        json!({ "requestId": ID, "ok": true, "accepted": true, "appVersion": "" }),
        json!({ "requestId": ID, "ok": true, "accepted": true, "appVersion": " 1.0.0" }),
        json!({ "requestId": ID, "ok": true, "accepted": true, "appVersion": "1.0.0\n" }),
        json!({ "requestId": ID, "ok": true, "accepted": true, "appVersion": long_version }),
    ] {
        let error = parse_response(&bytes(&raw), &expected_id()).unwrap_err();
        assert!(
            matches!(error, ProtocolError::InvalidResponse | ProtocolError::MismatchedRequestId),
            "{raw}: {error:?}"
        );
    }
    assert_eq!(
        parse_response(b"[]", &expected_id()).unwrap_err(),
        ProtocolError::NotAnObject
    );
    assert_eq!(
        parse_response(b"{", &expected_id()).unwrap_err(),
        ProtocolError::InvalidJson
    );
}

#[test]
fn fail_open_reply_never_accepts() {
    let reply: Value = serde_json::from_slice(&fail_open_response(Some(&expected_id()))).unwrap();
    assert_eq!(
        reply,
        json!({ "requestId": ID, "ok": false, "accepted": false, "appVersion": HOST_VERSION })
    );

    let anonymous: Value = serde_json::from_slice(&fail_open_response(None)).unwrap();
    assert!(anonymous.get("requestId").is_none());
    assert_eq!(anonymous["accepted"], json!(false));
    assert!(AppVersion::parse(HOST_VERSION).is_some());
}
