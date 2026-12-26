use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

use reqwest::Url;
use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    Builder, WebviewWindowBuilder,
};

use crate::engine::download_publish::{DownloadPublishError, PublishedDownload};

use super::mvp_create_publish::{create_and_publish, CreatePublishError, STAGE_ID};

const RESOURCE_PATH: &str = "/mvp-create-publish.bin";
const FILE_NAME: &str = "download.bin";
const PAYLOAD: &[u8] = b"\xa4\x00\xff\x12\x5b\x0a\x80\x49";
const ETAG: &str = "\"mvp-create-publish-fixture\"";
const TIMEOUT: Duration = Duration::from_secs(10);
static DIRECTORY_SEQUENCE: AtomicU64 = AtomicU64::new(0);

struct FixtureDirs {
    base: PathBuf,
    stage_root: PathBuf,
    destination_root: PathBuf,
}

impl FixtureDirs {
    fn new() -> Self {
        let builder = fs::DirBuilder::new();
        #[cfg(unix)]
        let builder = {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = builder;
            builder.mode(0o700);
            builder
        };
        let base = loop {
            let seq = DIRECTORY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let base = std::env::temp_dir().join(format!(
                "velocitydm-mvp-create-publish-{}-{seq}",
                std::process::id()
            ));
            match builder.create(&base) {
                Ok(()) => break base,
                Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
                Err(err) => panic!("create private fixture directory: {err}"),
            }
        };
        let dirs = Self {
            stage_root: base.join("stage"),
            destination_root: base.join("destination"),
            base,
        };
        fs::create_dir(&dirs.stage_root).expect("create fixture staging root");
        fs::create_dir(&dirs.destination_root).expect("create fixture destination root");
        dirs
    }

    fn input(&self, url: &Url) -> Value {
        json!({
            "url": url.as_str(),
            "fileName": FILE_NAME,
            "saveDir": self.destination_root.to_str().expect("UTF-8 fixture path"),
            "category": "general",
            "engineKind": "multipart",
            "startImmediately": true
        })
    }

    fn stage_dir(&self) -> PathBuf {
        self.stage_root.join(format!(".velocitydm-{STAGE_ID}"))
    }

    fn destination(&self) -> PathBuf {
        self.destination_root.join(FILE_NAME)
    }

    fn run(&self, json: &Value, url: &Url) -> Result<PublishedDownload, CreatePublishError> {
        let serialized = serde_json::to_vec(json).expect("serialize synthetic create request");
        let input = serde_json::from_slice(&serialized).expect("decode CreateDownloadInput");
        tauri::async_runtime::block_on(create_and_publish(
            input,
            url,
            &self.stage_root,
            &self.destination_root,
        ))
    }

    fn download(&self) -> Result<PublishedDownload, CreatePublishError> {
        let (listener, url) = loopback_fixture();
        let (_stop, server) = spawn_fixture_server(listener);
        let result = self.run(&self.input(&url), &url);
        server.join().expect("fixture served probe and transfer");
        result
    }

    fn assert_no_transfer_or_output(&self, listener: &TcpListener) {
        assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        for root in [&self.stage_root, &self.destination_root] {
            assert!(fs::read_dir(root).unwrap().next().is_none());
        }
    }
}

impl Drop for FixtureDirs {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.destination());
        let _ = fs::remove_file(self.stage_dir().join("payload.vdmpart"));
        let _ = fs::remove_dir(self.stage_dir());
        let _ = fs::remove_dir(&self.stage_root);
        let _ = fs::remove_dir(&self.destination_root);
        let _ = fs::remove_dir(&self.base);
    }
}

fn loopback_fixture() -> (TcpListener, Url) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind IPv4 loopback");
    listener
        .set_nonblocking(true)
        .expect("nonblocking listener");
    let address = listener.local_addr().expect("fixture address");
    let url = Url::parse(&format!("http://{address}{RESOURCE_PATH}")).expect("fixture URL");
    (listener, url)
}

fn spawn_fixture_server(listener: TcpListener) -> (Sender<()>, thread::JoinHandle<()>) {
    let (stop, cancelled) = mpsc::channel();
    let server = thread::spawn(move || {
        for (end, if_match) in [(0, None), (PAYLOAD.len() - 1, Some(ETAG))] {
            let Some(stream) = accept(&listener, &cancelled) else {
                return;
            };
            serve_range(stream, end, if_match);
        }
    });
    (stop, server)
}

fn accept(listener: &TcpListener, cancelled: &Receiver<()>) -> Option<TcpStream> {
    let deadline = Instant::now() + TIMEOUT;
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                stream
                    .set_nonblocking(false)
                    .expect("blocking fixture socket");
                stream
                    .set_read_timeout(Some(TIMEOUT))
                    .expect("fixture read timeout");
                stream
                    .set_write_timeout(Some(TIMEOUT))
                    .expect("fixture write timeout");
                return Some(stream);
            }
            Err(err) if err.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                if cancelled.recv_timeout(Duration::from_millis(5))
                    != Err(RecvTimeoutError::Timeout)
                {
                    return None;
                }
            }
            Err(err) => panic!("accept fixture request: {err}"),
        }
    }
}

fn serve_range(mut stream: TcpStream, end: usize, expected_if_match: Option<&str>) {
    let mut lines = BufReader::new((&stream).take(4096)).lines();
    let request_line = lines
        .next()
        .expect("request line")
        .expect("read request line");
    assert_eq!(request_line, format!("GET {RESOURCE_PATH} HTTP/1.1"));
    let mut range = None;
    let mut if_match = None;
    loop {
        let line = lines.next().expect("end of headers").expect("read header");
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':').expect("HTTP header");
        if name.eq_ignore_ascii_case("range") {
            assert!(range.replace(value.trim().to_owned()).is_none());
        }
        if name.eq_ignore_ascii_case("if-match") {
            assert!(if_match.replace(value.trim().to_owned()).is_none());
        }
    }
    assert_eq!(range, Some(format!("bytes=0-{end}")));
    assert_eq!(if_match.as_deref(), expected_if_match);

    let total = PAYLOAD.len();
    let body = &PAYLOAD[..=end];
    write!(
        stream,
        "HTTP/1.1 206 Partial Content\r\nConnection: close\r\nETag: {ETAG}\r\n\
         Content-Range: bytes 0-{end}/{total}\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .expect("write fixture response headers");
    stream.write_all(body).expect("write fixture bytes");
}

fn registered_fixture_builder(
    fixture_url: &Url,
    stage_root: &Path,
    destination_root: &Path,
) -> Builder<MockRuntime> {
    super::mvp_create_publish::with_fixture_authority(
        super::with_commands(mock_builder()),
        fixture_url,
        stage_root,
        destination_root,
    )
}

fn local_create_request(input: Value) -> InvokeRequest {
    InvokeRequest {
        cmd: "create_download".into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        }
        .parse()
        .expect("parse local IPC origin"),
        body: InvokeBody::Json(json!({ "input": input })),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.into(),
    }
}

#[test]
fn mvp_registered_create_download_publishes_exact_fixture() {
    let dirs = FixtureDirs::new();
    let (listener, url) = loopback_fixture();
    let app = registered_fixture_builder(&url, &dirs.stage_root, &dirs.destination_root)
        .build(mock_context(noop_assets()))
        .expect("build fixture app");
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("build local main webview");
    let (_stop, server) = spawn_fixture_server(listener);
    let response = get_ipc_response(&webview, local_create_request(dirs.input(&url)));

    // On early failure the sender drops, cancelling the listener without joining.
    assert!(
        response.is_ok(),
        "MVP_REGISTERED_CREATE_EXPECTED_SUCCESS: create_download returned {:?}",
        response.err()
    );
    assert_eq!(
        fs::read(dirs.destination()).expect("read published fixture file"),
        PAYLOAD
    );
    server.join().expect("fixture served probe and transfer");

    let item = response
        .expect("successful create_download response")
        .deserialize::<Value>()
        .expect("decode create_download response as JSON");
    let published_path = dirs.destination();
    let file_name = published_path.file_name().unwrap().to_str().unwrap();
    let save_dir = published_path.parent().unwrap().to_str().unwrap();
    assert_eq!(item["status"], "completed");
    assert_eq!(item["totalBytes"], json!(PAYLOAD.len()));
    assert_eq!(item["downloadedBytes"], json!(PAYLOAD.len()));
    assert_eq!(item["url"], url.as_str());
    assert_eq!(item["fileName"], file_name);
    assert_eq!(item["saveDir"], save_dir);
    assert!(!item["id"].as_str().expect("id must be a string").is_empty());
    assert_eq!(item["maxConnections"], 1);
    let created_at = item["createdAt"].as_i64().expect("integer createdAt");
    let completed_at = item["completedAt"].as_i64().expect("integer completedAt");
    assert!(created_at <= completed_at, "{created_at} > {completed_at}");
    let fields = item.as_object().expect("download DTO object");
    for key in ["pageUrl", "expectedChecksum", "computedChecksum"] {
        assert!(!fields.contains_key(key), "{key} must be omitted");
    }
}

#[test]
fn mvp_registered_create_download_rejects_wrong_destination_without_connecting() {
    let dirs = FixtureDirs::new();
    let (listener, url) = loopback_fixture();
    let app = registered_fixture_builder(&url, &dirs.stage_root, &dirs.destination_root)
        .build(mock_context(noop_assets()))
        .expect("build fixture app");
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("build local main webview");
    let mut input = dirs.input(&url);
    input["saveDir"] = json!(dirs.stage_root.to_str().expect("UTF-8 fixture path"));
    let response = get_ipc_response(&webview, local_create_request(input));

    assert_eq!(response.err(), Some(json!("FixturePublishFailed")));
    dirs.assert_no_transfer_or_output(&listener);
}

#[test]
fn mvp_registered_create_download_rejects_other_local_window() {
    let dirs = FixtureDirs::new();
    let (listener, url) = loopback_fixture();
    let app = registered_fixture_builder(&url, &dirs.stage_root, &dirs.destination_root)
        .build(mock_context(noop_assets()))
        .expect("build fixture app");
    let webview = WebviewWindowBuilder::new(&app, "other", Default::default())
        .build()
        .expect("build other local webview");

    let response = get_ipc_response(&webview, local_create_request(dirs.input(&url)));

    assert_eq!(response.err(), Some(json!("Unimplemented")));
    dirs.assert_no_transfer_or_output(&listener);
}

#[test]
fn mvp_registered_create_download_rejects_without_authority() {
    let dirs = FixtureDirs::new();
    let (listener, url) = loopback_fixture();
    let app = super::with_commands(mock_builder())
        .build(mock_context(noop_assets()))
        .expect("build app without fixture authority");
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("build local main webview");

    let response = get_ipc_response(&webview, local_create_request(dirs.input(&url)));

    assert_eq!(response.err(), Some(json!("Unimplemented")));
    dirs.assert_no_transfer_or_output(&listener);
}

#[test]
fn mvp_create_publish_writes_exact_fixture_bytes() {
    let dirs = FixtureDirs::new();
    let result = dirs.download().expect("publish synthetic download");

    assert_eq!(result.path, dirs.destination());
    assert_eq!(result.stage, dirs.stage_dir().join("payload.vdmpart"));
    assert_eq!(fs::read(result.path).expect("read published file"), PAYLOAD);
}

#[test]
fn mvp_create_publish_rejects_unsupported_input_before_transfer() {
    let dirs = FixtureDirs::new();
    let (listener, url) = loopback_fixture();
    for (field, value) in [
        ("engineKind", json!("hls_dash")),
        ("startImmediately", json!(false)),
        ("maxConnections", json!(2)),
        ("headers", json!({"Authorization": "synthetic token"})),
        (
            "cookies",
            json!([{"name": "fixture", "value": "test", "domain": "127.0.0.1", "path": "/"}]),
        ),
    ] {
        let mut input = dirs.input(&url);
        input[field] = value;
        let result = dirs.run(&input, &url);
        assert!(
            matches!(result, Err(CreatePublishError::UnsupportedInput)),
            "{field}: {result:?}"
        );
        dirs.assert_no_transfer_or_output(&listener);
    }
}

#[test]
fn mvp_create_publish_rejects_wrong_url_and_destination_before_transfer() {
    let dirs = FixtureDirs::new();
    let (listener, url) = loopback_fixture();

    let mut input = dirs.input(&url);
    input["url"] = json!(url.join("/other.bin").unwrap().as_str());
    let result = dirs.run(&input, &url);
    assert!(
        matches!(result, Err(CreatePublishError::UrlMismatch)),
        "{result:?}"
    );
    dirs.assert_no_transfer_or_output(&listener);

    let mut input = dirs.input(&url);
    input["saveDir"] = json!(dirs.stage_root.to_str().unwrap());
    let result = dirs.run(&input, &url);
    assert!(
        matches!(result, Err(CreatePublishError::DestinationMismatch)),
        "{result:?}"
    );
    dirs.assert_no_transfer_or_output(&listener);
}

#[test]
fn mvp_create_publish_rejects_invalid_filename_before_transfer() {
    let dirs = FixtureDirs::new();
    let (listener, url) = loopback_fixture();
    let mut input = dirs.input(&url);
    input["fileName"] = json!("CON.bin");

    let result = dirs.run(&input, &url);
    assert!(
        matches!(&result, Err(CreatePublishError::Engine(DownloadPublishError::InvalidFilename(err)))
            if err.kind() == ErrorKind::InvalidInput),
        "{result:?}"
    );
    dirs.assert_no_transfer_or_output(&listener);
}

#[test]
fn mvp_create_publish_does_not_overwrite_existing_file() {
    let dirs = FixtureDirs::new();
    let existing: &[u8] = b"existing synthetic file";
    fs::write(dirs.destination(), existing).expect("create existing destination");

    let result = dirs.download();
    assert!(
        matches!(&result, Err(CreatePublishError::Engine(DownloadPublishError::Publish { source, .. }))
            if source.kind() == ErrorKind::AlreadyExists),
        "{result:?}"
    );
    assert_eq!(
        fs::read(dirs.destination()).expect("read existing file"),
        existing
    );
}
