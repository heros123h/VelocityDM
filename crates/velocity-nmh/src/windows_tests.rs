//! Round trips over real local named pipes: the production host code on one
//! end and either the production `PipeServer` or a deliberately misbehaving
//! peer built from the same pipe primitives on the other. Every test uses its
//! own unique `\\.\pipe\velocitydm-ipc-v1-test-*` name; nothing touches the
//! registry, the production pipe, or a desktop executable.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::endpoint::PipeName;
use crate::framing::{read_frame, write_frame};
use crate::host::{relay, run_host, BridgeError, HostConfig, LaunchPolicy};
use crate::launch::{resolve_desktop, LaunchError, DESKTOP_EXE_NAME};
use crate::protocol::{parse_request, BridgeRequest, MessageKind, ProtocolError, MAX_MESSAGE_BYTES};
use crate::server::{Decision, PipeServer, ServerConfig};
use crate::win::{self, Accept, Event, PipeStream};

const APP_VERSION: &str = "9.9.9-test";
const ID_A: &str = "3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b";
const ID_B: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECRET_URL: &str = "https://downloads.example.test/file.zip?sig=private";
const COOKIE_VALUE: &str = "cookie-value-xyz";

fn intercept(id: &str) -> Value {
    json!({
        "protocolVersion": 1,
        "requestId": id,
        "type": "INTERCEPT_DOWNLOAD",
        "payload": {
            "url": SECRET_URL,
            "pageUrl": "https://example.test/releases",
            "pageTitle": "Example Releases",
            "suggestedFileName": "file.zip",
            "mimeType": "application/zip",
            "fileSize": 4096,
            "headers": { "Referer": "https://example.test/releases" },
            "cookies": [
                { "name": "session_id", "value": COOKIE_VALUE, "domain": ".example.test", "path": "/" }
            ]
        }
    })
}

fn ping(id: &str) -> Value {
    json!({ "protocolVersion": 1, "requestId": id, "type": "PING", "payload": {} })
}

fn request(id: &str) -> BridgeRequest {
    parse_request(&serde_json::to_vec(&intercept(id)).unwrap()).unwrap()
}

fn browser_frames(messages: &[Value]) -> Vec<u8> {
    let mut wire = Vec::new();
    for message in messages {
        let payload = serde_json::to_vec(message).unwrap();
        write_frame(&mut wire, &payload, MAX_MESSAGE_BYTES).unwrap();
    }
    wire
}

fn decode_replies(mut output: &[u8]) -> Vec<Value> {
    let mut replies = Vec::new();
    while let Some(frame) = read_frame(&mut output, MAX_MESSAGE_BYTES).unwrap() {
        replies.push(serde_json::from_slice(&frame).unwrap());
    }
    replies
}

/// Runs the production host loop over in-memory browser stdin/stdout.
fn run(messages: &[Value], config: &HostConfig) -> Vec<Value> {
    let input = browser_frames(messages);
    let mut output = Vec::new();
    run_host(&mut input.as_slice(), &mut output, config).unwrap();
    decode_replies(&output)
}

fn host_config(name: &PipeName) -> HostConfig {
    HostConfig::for_test(
        name.clone(),
        Duration::from_millis(1_500),
        Duration::from_millis(1_500),
        LaunchPolicy::Disabled,
    )
}

fn short_host_config(name: &PipeName) -> HostConfig {
    HostConfig::for_test(
        name.clone(),
        Duration::from_millis(300),
        Duration::from_millis(300),
        LaunchPolicy::Disabled,
    )
}

type Seen = Arc<Mutex<Vec<BridgeRequest>>>;

fn start_server_with(
    name: &PipeName,
    instances: u32,
    io_timeout: Duration,
    decision: Decision,
) -> (PipeServer, Seen) {
    let seen: Seen = Arc::default();
    let sink = Arc::clone(&seen);
    let config = ServerConfig::for_test(name.clone(), APP_VERSION, instances, io_timeout);
    let server = PipeServer::start(config, move |request: BridgeRequest| {
        sink.lock().unwrap().push(request);
        decision
    })
    .unwrap();
    (server, seen)
}

fn start_server(name: &PipeName, decision: Decision) -> (PipeServer, Seen) {
    start_server_with(name, 2, Duration::from_millis(1_500), decision)
}

fn assert_fail_open(reply: &Value, request_id: Option<&str>) {
    assert_eq!(reply["ok"], json!(false), "{reply}");
    assert_eq!(reply["accepted"], json!(false), "{reply}");
    match request_id {
        Some(id) => assert_eq!(reply["requestId"], json!(id)),
        None => assert!(reply.get("requestId").is_none(), "{reply}"),
    }
}

/// A one-connection desktop impostor running as the current user, used to
/// produce replies the production server never sends.
struct RawPeer {
    stop: Arc<Event>,
    thread: Option<JoinHandle<()>>,
}

impl RawPeer {
    fn start(name: &PipeName, behavior: fn(&mut PipeStream<'_>)) -> Self {
        let pipe = win::create_server_instance(name, true, 1).unwrap();
        let stop = Arc::new(Event::new().unwrap());
        let cancel = Arc::clone(&stop);
        let thread = thread::spawn(move || {
            let event = Event::new().unwrap();
            if let Ok(Accept::Connected) = win::accept(&pipe, &event, &cancel) {
                let deadline = Instant::now() + Duration::from_secs(10);
                let mut stream = PipeStream::new(&pipe, &event, Some(cancel.as_ref()), deadline);
                behavior(&mut stream);
            }
            win::disconnect(&pipe);
        });
        Self {
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for RawPeer {
    fn drop(&mut self) {
        self.stop.set();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn drain_until_eof(stream: &mut PipeStream<'_>) {
    let mut sink = [0u8; 256];
    while matches!(stream.read(&mut sink), Ok(count) if count > 0) {}
}

fn read_request(stream: &mut PipeStream<'_>) -> BridgeRequest {
    let frame = read_frame(stream, MAX_MESSAGE_BYTES).unwrap().unwrap();
    parse_request(&frame).unwrap()
}

fn reply_with_wrong_id(stream: &mut PipeStream<'_>) {
    let received = read_request(stream);
    assert_eq!(received.request_id.as_str(), ID_A);
    let reply = json!({ "requestId": ID_B, "ok": true, "accepted": true, "appVersion": APP_VERSION });
    write_frame(stream, &serde_json::to_vec(&reply).unwrap(), MAX_MESSAGE_BYTES).unwrap();
    drain_until_eof(stream);
}

fn close_without_reply(stream: &mut PipeStream<'_>) {
    read_request(stream);
}

fn stay_silent(stream: &mut PipeStream<'_>) {
    read_request(stream);
    drain_until_eof(stream);
}

fn reply_oversized(stream: &mut PipeStream<'_>) {
    read_request(stream);
    let _ = stream.write_all(&(MAX_MESSAGE_BYTES + 1).to_le_bytes());
    drain_until_eof(stream);
}

fn reply_malformed(stream: &mut PipeStream<'_>) {
    read_request(stream);
    let reply = json!({ "requestId": ID_A, "ok": true, "accepted": "yes", "appVersion": APP_VERSION });
    write_frame(stream, &serde_json::to_vec(&reply).unwrap(), MAX_MESSAGE_BYTES).unwrap();
    drain_until_eof(stream);
}

/// Checks a misbehaving desktop through `relay` (exact error) and through the
/// full host loop (fail-open reply carrying the browser's request ID).
fn assert_peer_fails_open(
    behavior: fn(&mut PipeStream<'_>),
    config_for: fn(&PipeName) -> HostConfig,
    expected: BridgeError,
) {
    let name = PipeName::unique_for_test();
    let peer = RawPeer::start(&name, behavior);
    assert_eq!(relay(&request(ID_A), &config_for(&name)).unwrap_err(), expected);
    drop(peer);

    let name = PipeName::unique_for_test();
    let _peer = RawPeer::start(&name, behavior);
    let replies = run(&[intercept(ID_A)], &config_for(&name));
    assert_eq!(replies.len(), 1);
    assert_fail_open(&replies[0], Some(ID_A));
}

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "velocity-nmh-test-{}-{}-{nanos}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn round_trip_accepts_and_forwards_supported_fields() {
    let name = PipeName::unique_for_test();
    let (_server, seen) = start_server(&name, Decision::Accepted);

    let replies = run(&[intercept(ID_A)], &host_config(&name));

    assert_eq!(
        replies,
        vec![json!({ "requestId": ID_A, "ok": true, "accepted": true, "appVersion": APP_VERSION })]
    );
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    let forwarded = &seen[0];
    assert_eq!(forwarded.request_id.as_str(), ID_A);
    assert_eq!(forwarded.kind, MessageKind::InterceptDownload);
    assert_eq!(forwarded.payload.url.as_deref(), Some(SECRET_URL));
    assert_eq!(forwarded.payload.page_title.as_deref(), Some("Example Releases"));
    assert_eq!(forwarded.payload.suggested_file_name.as_deref(), Some("file.zip"));
    assert_eq!(forwarded.payload.mime_type.as_deref(), Some("application/zip"));
    assert_eq!(forwarded.payload.file_size, Some(4096));
    assert_eq!(
        forwarded.payload.headers.get("Referer").map(String::as_str),
        Some("https://example.test/releases")
    );
    assert_eq!(forwarded.payload.cookies.len(), 1);
    assert_eq!(forwarded.payload.cookies[0].value, COOKIE_VALUE);
}

#[test]
fn rejected_decision_is_relayed_as_not_accepted() {
    let name = PipeName::unique_for_test();
    let (_server, seen) = start_server(&name, Decision::Rejected);

    let replies = run(&[intercept(ID_A)], &host_config(&name));

    assert_eq!(
        replies,
        vec![json!({ "requestId": ID_A, "ok": true, "accepted": false, "appVersion": APP_VERSION })]
    );
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[test]
fn long_lived_port_answers_each_request_with_its_own_id() {
    let name = PipeName::unique_for_test();
    let (_server, seen) = start_server(&name, Decision::Accepted);

    let replies = run(&[ping(ID_A), intercept(ID_B)], &host_config(&name));

    assert_eq!(replies.len(), 2);
    assert_eq!(replies[0]["requestId"], json!(ID_A));
    assert_eq!(replies[1]["requestId"], json!(ID_B));
    assert!(replies.iter().all(|reply| reply["accepted"] == json!(true)));
    let kinds: Vec<_> = seen.lock().unwrap().iter().map(|r| r.kind).collect();
    assert_eq!(kinds, [MessageKind::Ping, MessageKind::InterceptDownload]);
}

#[test]
fn invalid_browser_request_ids_never_reach_the_desktop() {
    let name = PipeName::unique_for_test();
    let (_server, seen) = start_server(&name, Decision::Accepted);

    let mut missing = intercept(ID_A);
    missing.as_object_mut().unwrap().remove("requestId");
    let messages = [
        missing,
        intercept("not-a-uuid"),
        intercept("3f2b8c1e-4a5d-0e6f-9a7b-1c2d3e4f5a6b"),
        intercept("{3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b}"),
        json!({ "protocolVersion": 1, "requestId": 7, "type": "PING", "payload": {} }),
    ];
    let replies = run(&messages, &host_config(&name));

    assert_eq!(replies.len(), messages.len());
    for reply in &replies {
        assert_fail_open(reply, None);
    }
    assert!(seen.lock().unwrap().is_empty());
}

#[test]
fn schema_invalid_request_fails_open_with_its_valid_id() {
    let name = PipeName::unique_for_test();
    let (_server, seen) = start_server(&name, Decision::Accepted);

    let mut wrong_version = intercept(ID_A);
    wrong_version["protocolVersion"] = json!(2);
    let mut not_http = intercept(ID_B);
    not_http["payload"]["url"] = json!("file:///C:/Windows/win.ini");
    let replies = run(&[wrong_version, not_http, json!("not an object")], &host_config(&name));

    assert_eq!(replies.len(), 3);
    assert_fail_open(&replies[0], Some(ID_A));
    assert_fail_open(&replies[1], Some(ID_B));
    assert_fail_open(&replies[2], None);
    assert!(seen.lock().unwrap().is_empty());
}

#[test]
fn desktop_reply_with_wrong_request_id_fails_open() {
    assert_peer_fails_open(
        reply_with_wrong_id,
        host_config,
        BridgeError::Protocol(ProtocolError::MismatchedRequestId),
    );
}

#[test]
fn malformed_desktop_reply_fails_open() {
    assert_peer_fails_open(
        reply_malformed,
        host_config,
        BridgeError::Protocol(ProtocolError::InvalidResponse),
    );
}

#[test]
fn desktop_eof_without_reply_fails_open() {
    assert_peer_fails_open(close_without_reply, host_config, BridgeError::DesktopClosed);
}

#[test]
fn oversized_desktop_reply_fails_open() {
    assert_peer_fails_open(
        reply_oversized,
        host_config,
        BridgeError::Protocol(ProtocolError::InvalidFrame),
    );
}

#[test]
fn silent_desktop_times_out_within_the_io_deadline() {
    let name = PipeName::unique_for_test();
    let _peer = RawPeer::start(&name, stay_silent);
    let started = Instant::now();
    let error = relay(&request(ID_A), &short_host_config(&name)).unwrap_err();
    let elapsed = started.elapsed();

    assert_eq!(error, BridgeError::TimedOut);
    assert!(elapsed >= Duration::from_millis(250), "{elapsed:?}");
    assert!(elapsed < Duration::from_millis(2_000), "{elapsed:?}");

    assert_peer_fails_open(stay_silent, short_host_config, BridgeError::TimedOut);
}

#[test]
fn absent_pipe_fails_open_promptly_without_launch() {
    let name = PipeName::unique_for_test();
    let config = host_config(&name);

    let started = Instant::now();
    assert_eq!(relay(&request(ID_A), &config).unwrap_err(), BridgeError::DesktopAbsent);
    assert!(started.elapsed() < Duration::from_millis(1_000));

    let replies = run(&[intercept(ID_A)], &config);
    assert_fail_open(&replies[0], Some(ID_A));
}

#[test]
fn absent_pipe_without_a_valid_sibling_desktop_fails_open_without_waiting() {
    let name = PipeName::unique_for_test();
    let install_dir = TempDir::new();
    let config = HostConfig::for_test(
        name,
        Duration::from_millis(1_500),
        Duration::from_millis(1_500),
        LaunchPolicy::SiblingDesktop {
            install_dir: install_dir.path().to_path_buf(),
        },
    );

    let started = Instant::now();
    assert_eq!(
        relay(&request(ID_A), &config).unwrap_err(),
        BridgeError::LaunchUnavailable
    );
    assert!(started.elapsed() < Duration::from_millis(1_000));

    let replies = run(&[intercept(ID_A)], &config);
    assert_fail_open(&replies[0], Some(ID_A));
}

#[test]
fn desktop_resolution_accepts_only_a_plain_sibling_file_on_a_local_drive() {
    let install_dir = TempDir::new();
    assert_eq!(resolve_desktop(install_dir.path()), Err(LaunchError::Missing));

    fs::create_dir(install_dir.path().join(DESKTOP_EXE_NAME)).unwrap();
    assert_eq!(resolve_desktop(install_dir.path()), Err(LaunchError::NotRegularFile));

    for untrusted in [
        r"\\server\share\VelocityDM",
        r"\\?\UNC\server\share\VelocityDM",
        r"\\.\pipe\velocitydm",
        r"relative\VelocityDM",
        r"C:relative",
    ] {
        assert_eq!(
            resolve_desktop(Path::new(untrusted)),
            Err(LaunchError::UntrustedLocation),
            "{untrusted}"
        );
    }
}

#[test]
fn busy_pipe_fails_open_within_the_connect_deadline() {
    let name = PipeName::unique_for_test();
    let _peer = RawPeer::start(&name, drain_until_eof);
    let occupant = win::connect_client(&name, Instant::now() + Duration::from_secs(2)).unwrap();
    let config = short_host_config(&name);

    let started = Instant::now();
    assert_eq!(relay(&request(ID_A), &config).unwrap_err(), BridgeError::DesktopBusy);
    assert!(started.elapsed() < Duration::from_millis(2_000));

    let replies = run(&[intercept(ID_A)], &config);
    assert_fail_open(&replies[0], Some(ID_A));
    drop(occupant);
}

#[test]
fn oversized_or_empty_browser_frames_end_the_session_before_any_relay() {
    let name = PipeName::unique_for_test();
    let (_server, seen) = start_server(&name, Decision::Accepted);

    for header in [(MAX_MESSAGE_BYTES + 1).to_le_bytes(), 0u32.to_le_bytes()] {
        let mut output = Vec::new();
        let error = run_host(&mut header.as_slice(), &mut output, &host_config(&name)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(output.is_empty());
    }
    assert!(seen.lock().unwrap().is_empty());
}

#[test]
fn browser_eof_ends_cleanly_and_truncation_is_an_error() {
    let config = host_config(&PipeName::unique_for_test());

    let mut output = Vec::new();
    run_host(&mut io::empty(), &mut output, &config).unwrap();
    assert!(output.is_empty());

    let mut truncated: &[u8] = b"\x05\0\0\0ab";
    let error = run_host(&mut truncated, &mut output, &config).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
    assert!(output.is_empty());
}

fn raw_client(name: &PipeName) -> std::os::windows::io::OwnedHandle {
    win::connect_client(name, Instant::now() + Duration::from_secs(2)).unwrap()
}

#[test]
fn server_drops_oversized_and_invalid_requests_and_keeps_serving() {
    let name = PipeName::unique_for_test();
    let (_server, seen) = start_server_with(&name, 1, Duration::from_millis(1_500), Decision::Accepted);

    let mut invalid = intercept(ID_A);
    invalid["protocolVersion"] = json!(2);
    let invalid = serde_json::to_vec(&invalid).unwrap();
    let mut oversized_header = (MAX_MESSAGE_BYTES + 1).to_le_bytes().to_vec();
    oversized_header.extend_from_slice(b"{}");
    let mut framed_invalid = Vec::new();
    write_frame(&mut framed_invalid, &invalid, MAX_MESSAGE_BYTES).unwrap();

    for bytes in [oversized_header, framed_invalid] {
        let client = raw_client(&name);
        let event = Event::new().unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut stream = PipeStream::new(&client, &event, None, deadline);
        stream.write_all(&bytes).unwrap();
        let mut reply = [0u8; 1];
        assert_eq!(stream.read(&mut reply).unwrap(), 0, "server must close without replying");
    }

    let replies = run(&[intercept(ID_B)], &host_config(&name));
    assert_eq!(replies[0]["accepted"], json!(true));
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].request_id.as_str(), ID_B);
}

#[test]
fn server_drops_idle_client_and_keeps_serving() {
    let name = PipeName::unique_for_test();
    let (_server, _seen) = start_server_with(&name, 1, Duration::from_millis(200), Decision::Accepted);
    let idle = raw_client(&name);

    let config = HostConfig::for_test(
        name.clone(),
        Duration::from_millis(3_000),
        Duration::from_millis(1_500),
        LaunchPolicy::Disabled,
    );
    let replies = run(&[intercept(ID_A)], &config);

    assert_eq!(replies[0]["requestId"], json!(ID_A));
    assert_eq!(replies[0]["accepted"], json!(true));
    drop(idle);
}

#[test]
fn server_refuses_to_bind_an_existing_pipe() {
    let name = PipeName::unique_for_test();
    let (_server, _seen) = start_server(&name, Decision::Accepted);
    let config = ServerConfig::for_test(name.clone(), APP_VERSION, 1, Duration::from_secs(1));
    let error = PipeServer::start(config, |_: BridgeRequest| Decision::Accepted).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::AddrInUse);

    let squatted = PipeName::unique_for_test();
    let _squatter = RawPeer::start(&squatted, drain_until_eof);
    let config = ServerConfig::for_test(squatted.clone(), APP_VERSION, 1, Duration::from_secs(1));
    let error = PipeServer::start(config, |_: BridgeRequest| Decision::Accepted).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::AddrInUse);
}

#[test]
fn shutdown_releases_the_pipe_name() {
    let name = PipeName::unique_for_test();
    let (server, _seen) = start_server(&name, Decision::Accepted);
    server.shutdown();

    assert_eq!(
        relay(&request(ID_A), &host_config(&name)).unwrap_err(),
        BridgeError::DesktopAbsent
    );

    let (_again, seen) = start_server(&name, Decision::Accepted);
    let replies = run(&[intercept(ID_A)], &host_config(&name));
    assert_eq!(replies[0]["accepted"], json!(true));
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[test]
fn panicking_handler_fails_open() {
    let name = PipeName::unique_for_test();
    let config = ServerConfig::for_test(name.clone(), APP_VERSION, 1, Duration::from_millis(1_500));
    let _server = PipeServer::start(config, |_: BridgeRequest| -> Decision {
        panic!("test handler panic")
    })
    .unwrap();

    let replies = run(&[intercept(ID_A)], &host_config(&name));

    assert_eq!(
        replies,
        vec![json!({ "requestId": ID_A, "ok": false, "accepted": false, "appVersion": APP_VERSION })]
    );
}

#[test]
fn current_user_sid_is_resolved() {
    let sid = win::current_user_sid().unwrap().to_sddl().unwrap();
    assert!(sid.starts_with("S-1-"), "{sid}");
}

fn sid(authority: u8, sub_authorities: &[u32]) -> win::Sid {
    let mut bytes = vec![1, sub_authorities.len() as u8, 0, 0, 0, 0, 0, authority];
    for value in sub_authorities {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    win::Sid::from_bytes(bytes)
}

fn sddl_of(sids: &[win::Sid]) -> Vec<String> {
    sids.iter().map(|sid| sid.to_sddl().unwrap()).collect()
}

/// The process's own server instances (first and additional) must be
/// openable by its own client; error 5 here means the pipe DACL does not
/// admit the token that created it.
#[test]
fn same_process_client_opens_its_own_pipe_instances() {
    let name = PipeName::unique_for_test();
    let first = win::create_server_instance(&name, true, 2).unwrap();
    let second = win::create_server_instance(&name, false, 2);
    let grantees = win::current_restriction_grantees().map(|sids| sids.len());
    assert!(
        second.is_ok(),
        "second instance: {:?}; restriction grantees: {grantees:?}",
        second.as_ref().err()
    );

    let client = win::connect_client(&name, Instant::now() + Duration::from_secs(2));
    assert!(
        client.is_ok(),
        "client open: {:?}; restriction grantees: {grantees:?}",
        client.as_ref().err()
    );
    drop(client);
    drop(second);
    drop(first);
}

#[test]
fn current_token_restriction_grantees_are_queryable() {
    let user = win::current_user_sid().unwrap();
    let grantees = win::current_restriction_grantees().unwrap();
    for grantee in &grantees {
        assert!(grantee != user);
        assert!(grantee.to_sddl().unwrap().starts_with("S-1-5-21-"));
    }
}

#[test]
fn restriction_grantees_keep_only_unheld_account_domain_sids() {
    let user = sid(5, &[21, 10, 20, 30, 1001]);
    let held_domain_group = sid(5, &[21, 10, 20, 30, 513]);
    let everyone = sid(1, &[0]);
    let logon = sid(5, &[5, 0, 123_456]);
    let restricted = sid(5, &[12]);
    let users_alias = sid(5, &[32, 545]);
    let capability = sid(5, &[21, 111, 222, 333, 444]);
    let groups = [held_domain_group.clone(), everyone.clone(), logon.clone(), users_alias.clone()];
    let restricting = [
        capability.clone(),
        logon,
        everyone,
        restricted,
        users_alias,
        held_domain_group,
        user.clone(),
        capability.clone(),
    ];

    let grantees = win::restriction_grantees(&user, &groups, &restricting);
    assert_eq!(sddl_of(&grantees), ["S-1-5-21-111-222-333-444"]);
    assert!(win::restriction_grantees(&user, &groups, &[]).is_empty());
}

#[test]
fn pipe_sddl_denies_network_and_grants_only_user_and_restriction_sids() {
    assert_eq!(
        win::pipe_sddl("S-1-5-21-1-2-3-1001", &[]),
        "O:S-1-5-21-1-2-3-1001D:P(D;;GA;;;NU)(A;;GA;;;S-1-5-21-1-2-3-1001)"
    );
    assert_eq!(
        win::pipe_sddl("S-1-5-21-1-2-3-1001", &["S-1-5-21-9-8-7-6".to_owned()]),
        "O:S-1-5-21-1-2-3-1001D:P(D;;GA;;;NU)(A;;GA;;;S-1-5-21-1-2-3-1001)(A;;GA;;;S-1-5-21-9-8-7-6)"
    );
}

#[test]
fn sid_strings_follow_sddl_format() {
    assert_eq!(
        win::sid_to_string(&[1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0]).as_deref(),
        Some("S-1-5-18")
    );
    let domain_user: [u8; 24] = [
        1, 4, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 0xE9, 0x03, 0, 0,
    ];
    assert_eq!(
        win::sid_to_string(&domain_user).as_deref(),
        Some("S-1-5-21-1-2-1001")
    );
    assert_eq!(
        win::sid_to_string(&[1, 0, 0x01, 0, 0, 0, 0, 0]).as_deref(),
        Some("S-1-0x010000000000")
    );
    assert!(win::sid_to_string(&[2, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0]).is_none());
    assert!(win::sid_to_string(&[1, 2, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0]).is_none());
    assert!(win::sid_to_string(&[]).is_none());
}
