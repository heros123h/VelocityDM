use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::num::NonZeroU16;
use std::thread;
use std::time::{Duration, Instant};

use crate::engine::ranged_download::RangedDownloadError;
use crate::engine::segment_transfer::{ProtocolError, SegmentError};

use super::{DownloadPublishError, MvpLocal, PublishedDownload, RESOURCE_PATH};

const PAYLOAD: &[u8] = b"\x03\xa7\x00\x19\xc4\xff\x52\x8b";
const ETAG: &str = "\"mvp-local-fixture\"";
const TIMEOUT: Duration = Duration::from_secs(10);

fn download(
    fixture: &MvpLocal,
    body: &'static [u8],
) -> Result<PublishedDownload, DownloadPublishError> {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind IPv4 loopback fixture");
    let address = listener.local_addr().expect("fixture address");
    let port = NonZeroU16::new(address.port()).expect("bound fixture port");
    listener.set_nonblocking(true).expect("nonblocking listener");

    let server = thread::spawn(move || {
        let probe = accept(&listener);
        expect_request(&probe, "bytes=0-0", None);
        respond(probe, 0, &PAYLOAD[..1]);

        let end = PAYLOAD.len() - 1;
        let segment = accept(&listener);
        expect_request(&segment, &format!("bytes=0-{end}"), Some(ETAG));
        respond(segment, end, body);
    });

    let result = fixture.download(port);
    server.join().expect("loopback fixture finished");
    result
}

fn respond(mut stream: TcpStream, end: usize, body: &[u8]) {
    let total = PAYLOAD.len();
    // Connection-close framing lets the engine detect an early end itself.
    let mut response = format!(
        "HTTP/1.1 206 Partial Content\r\nConnection: close\r\nETag: {ETAG}\r\n\
         Content-Range: bytes 0-{end}/{total}\r\n\r\n"
    )
    .into_bytes();
    response.extend_from_slice(body);
    stream.write_all(&response).expect("write fixture response");
}

fn accept(listener: &TcpListener) -> TcpStream {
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
                return stream;
            }
            Err(err) if err.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(err) => panic!("failed to accept fixture request: {err}"),
        }
    }
}

fn expect_request(stream: &TcpStream, expected_range: &str, expected_etag: Option<&str>) {
    let mut lines = BufReader::new(stream.take(4096)).lines();
    let request_line = lines
        .next()
        .expect("request line")
        .expect("read request line");
    assert_eq!(request_line, format!("GET {RESOURCE_PATH} HTTP/1.1"));

    let mut range = None;
    let mut etag = None;
    loop {
        let line = lines
            .next()
            .expect("end of request head")
            .expect("read header");
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':').expect("header name and value");
        if name.eq_ignore_ascii_case("range") {
            assert!(range.replace(value.trim().to_owned()).is_none());
        }
        if name.eq_ignore_ascii_case("if-match") {
            assert!(etag.replace(value.trim().to_owned()).is_none());
        }
    }
    assert_eq!(range.as_deref(), Some(expected_range));
    assert_eq!(etag.as_deref(), expected_etag);
}

#[test]
fn mvp_local_publishes_exact_fixture_bytes() {
    let fixture = MvpLocal::new().expect("create test download directory");
    let result = download(&fixture, PAYLOAD).expect("publish first download");

    assert_eq!(result.path, fixture.destination());
    assert_eq!(
        fs::read(fixture.destination()).expect("read published file"),
        PAYLOAD
    );
}

#[test]
fn mvp_local_short_transfer_leaves_no_completed_destination() {
    let fixture = MvpLocal::new().expect("create test download directory");
    let short = &PAYLOAD[..PAYLOAD.len() - 1];
    let error = download(&fixture, short).expect_err("short transfer must fail");

    assert!(
        matches!(
            &error,
            DownloadPublishError::Download(RangedDownloadError::Segment {
                source: SegmentError::Protocol(ProtocolError::Truncated { expected, received }),
                ..
            }) if *expected == PAYLOAD.len() as u64 && *received == short.len() as u64
        ),
        "unexpected download error: {error:?}"
    );
    assert_eq!(
        fs::symlink_metadata(fixture.destination())
            .expect_err("destination must be absent")
            .kind(),
        ErrorKind::NotFound
    );
}

#[test]
fn mvp_local_preserves_an_existing_destination() {
    let fixture = MvpLocal::new().expect("create test download directory");
    let existing: &[u8] = b"existing synthetic file";
    fs::write(fixture.destination(), existing).expect("create existing destination");

    let error = download(&fixture, PAYLOAD).expect_err("publication must fail on collision");

    assert!(
        matches!(
            &error,
            DownloadPublishError::Publish { source, .. } if source.kind() == ErrorKind::AlreadyExists
        ),
        "unexpected publication error: {error:?}"
    );
    assert_eq!(
        fs::read(fixture.destination()).expect("read existing file"),
        existing
    );
}
