use serde_json::json;

use super::{dto::CreateDownloadInput, mvp_create::handoff_create_download};

#[test]
fn mvp_create_forwards_original_input_once_and_returns_success() {
    let expected = json!({
        "url": "https://example.invalid/file.zip",
        "pageUrl": "https://example.invalid/downloads",
        "fileName": "file.zip",
        "saveDir": ".",
        "category": "compressed",
        "engineKind": "multipart",
        "startImmediately": true,
        "queueId": "queue-1",
        "maxConnections": 3.5,
        "mediaFormatId": "format-1",
        "subtitleLangs": ["en", "th"],
        "expectedChecksum": "fixture-checksum",
        "headers": { "X-Fixture": "value" },
        "cookies": [{
            "name": "fixture",
            "value": "value",
            "domain": "example.invalid",
            "path": "/"
        }]
    });
    let input: CreateDownloadInput = serde_json::from_value(expected.clone()).unwrap();
    let mut calls = 0;

    let result = handoff_create_download(input, |received| {
        calls += 1;
        assert_eq!(serde_json::to_value(received).unwrap(), expected);
        Ok("created-download")
    });

    assert_eq!(calls, 1);
    assert_eq!(result, Ok("created-download"));
}

#[test]
fn mvp_create_returns_callback_error_unchanged() {
    let input: CreateDownloadInput = serde_json::from_value(json!({
        "url": "https://example.invalid/file.zip",
        "fileName": "file.zip",
        "saveDir": ".",
        "category": "compressed",
        "engineKind": "multipart",
        "startImmediately": false
    }))
    .unwrap();
    let mut calls = 0;

    let result = handoff_create_download::<()>(input, |_| {
        calls += 1;
        Err("fixture create error")
    });

    assert_eq!(calls, 1);
    assert_eq!(result, Err("fixture create error"));
}
