#[path = "framing.rs"]
mod framing;
#[path = "session_fixture.rs"]
mod session_fixture;

use std::io::{self, Write};

use session_fixture::run_session;

const MAX_FRAME: u32 = 8;
const SECOND_REQUEST: &[u8] = b"\x02\0\0\0yz";
const REQUESTS: &[u8] = b"\x01\0\0\0a\x02\0\0\0yz";

#[derive(Default)]
struct RecordingWriter {
    bytes: Vec<u8>,
    flush_offsets: Vec<usize>,
    fail_flush: bool,
}

impl Write for RecordingWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.bytes.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.flush_offsets.push(self.bytes.len());
        if self.fail_flush {
            return Err(io::Error::from(io::ErrorKind::BrokenPipe));
        }
        Ok(())
    }
}

#[test]
fn relays_multiple_frames_and_flushes_each_response() {
    let mut input = REQUESTS;
    let mut output = RecordingWriter::default();
    let mut handled = Vec::new();

    run_session(&mut input, &mut output, MAX_FRAME, |request| {
        handled.push(request.to_vec());
        Ok(request.to_ascii_uppercase())
    })
    .unwrap();

    assert_eq!(handled, [b"a".to_vec(), b"yz".to_vec()]);
    assert!(input.is_empty());
    assert_eq!(output.bytes.as_slice(), b"\x01\0\0\0A\x02\0\0\0YZ");
    assert_eq!(output.flush_offsets, [5, 11]);
}

#[test]
fn clean_eof_has_no_handler_or_output_activity() {
    let mut input: &[u8] = &[];
    let mut output = RecordingWriter::default();

    run_session(&mut input, &mut output, MAX_FRAME, |_| {
        panic!("handler called at EOF")
    })
    .unwrap();

    assert!(output.bytes.is_empty());
    assert!(output.flush_offsets.is_empty());
}

#[test]
fn rejects_invalid_and_truncated_input() {
    for (mut input, expected_error, remaining) in [
        (
            b"\0\0\0\0\x02\0\0\0yz".as_slice(),
            io::ErrorKind::InvalidData,
            SECOND_REQUEST,
        ),
        (
            b"\x09\0\0\0\x02\0\0\0yz".as_slice(),
            io::ErrorKind::InvalidData,
            SECOND_REQUEST,
        ),
        (
            b"\x01\0".as_slice(),
            io::ErrorKind::UnexpectedEof,
            b"".as_slice(),
        ),
        (
            b"\x02\0\0\0y".as_slice(),
            io::ErrorKind::UnexpectedEof,
            b"".as_slice(),
        ),
    ] {
        let mut output = RecordingWriter::default();

        let error = run_session(&mut input, &mut output, MAX_FRAME, |_| {
            panic!("handler called for rejected input")
        })
        .unwrap_err();

        assert_eq!(error.kind(), expected_error);
        assert_eq!(input, remaining);
        assert!(output.bytes.is_empty());
        assert!(output.flush_offsets.is_empty());
    }
}

#[test]
fn handler_failure_stops_before_writing_a_response() {
    let mut input = REQUESTS;
    let mut output = RecordingWriter::default();

    let error = run_session(&mut input, &mut output, MAX_FRAME, |request| {
        assert_eq!(request, b"a");
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "mock handler failed",
        ))
    })
    .unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
    assert_eq!(error.to_string(), "mock handler failed");
    assert_eq!(input, SECOND_REQUEST);
    assert!(output.bytes.is_empty());
    assert!(output.flush_offsets.is_empty());
}

#[test]
fn flush_failure_stops_after_writing_the_first_response() {
    let mut input = REQUESTS;
    let mut output = RecordingWriter {
        fail_flush: true,
        ..RecordingWriter::default()
    };

    let error = run_session(&mut input, &mut output, MAX_FRAME, |request| {
        assert_eq!(request, b"a");
        Ok(b"abc".to_vec())
    })
    .unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    assert_eq!(input, SECOND_REQUEST);
    assert_eq!(output.bytes.as_slice(), b"\x03\0\0\0abc");
    assert_eq!(output.flush_offsets, [7]);
}

#[derive(Default)]
struct PartialWriter {
    bytes: Vec<u8>,
    failed: bool,
}

impl Write for PartialWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        assert!(!self.failed, "write retried after a fatal error");
        let remaining = 5 - self.bytes.len();
        if remaining == 0 {
            self.failed = true;
            return Err(io::Error::from(io::ErrorKind::BrokenPipe));
        }
        self.bytes.write(&buffer[..buffer.len().min(remaining)])
    }

    fn flush(&mut self) -> io::Result<()> {
        panic!("flush called after a partial response")
    }
}

#[test]
fn partial_write_failure_stops_without_retrying() {
    let mut input = REQUESTS;
    let mut output = PartialWriter::default();

    let error = run_session(&mut input, &mut output, MAX_FRAME, |request| {
        assert_eq!(request, b"a");
        Ok(b"abc".to_vec())
    })
    .unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    assert_eq!(input, SECOND_REQUEST);
    assert_eq!(output.bytes.as_slice(), b"\x03\0\0\0a");
}
