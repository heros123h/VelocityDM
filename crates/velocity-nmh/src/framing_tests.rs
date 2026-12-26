#[path = "framing.rs"]
mod framing;

use std::io::{self, Cursor, Read, Write};

use framing::{read_frame, write_frame};

const HARD_LIMIT: u32 = 1_048_576;

#[test]
fn frame_roundtrip() {
    let payload = b"\x00frame\xff";
    let max = payload.len() as u32;
    let mut encoded = Vec::new();

    write_frame(&mut encoded, payload, max).unwrap();

    assert_eq!(
        read_frame(&mut encoded.as_slice(), max).unwrap().as_deref(),
        Some(payload.as_slice())
    );
}

#[test]
fn clean_eof_before_header_returns_none() {
    let mut input: &[u8] = &[];
    assert_eq!(read_frame(&mut input, 8).unwrap(), None);
}

#[test]
fn partial_header_returns_unexpected_eof() {
    let header = [2_u8, 0, 0, 0];

    for bytes_read in 1..header.len() {
        let mut input = &header[..bytes_read];
        let error = read_frame(&mut input, 8).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
    }
}

#[test]
fn partial_payload_returns_unexpected_eof() {
    for mut input in [b"\x02\0\0\0".as_slice(), b"\x02\0\0\0a".as_slice()] {
        let error = read_frame(&mut input, 8).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
    }
}

struct OneByteReader<'a>(&'a [u8]);

impl Read for OneByteReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let limit = buffer.len().min(1);
        self.0.read(&mut buffer[..limit])
    }
}

#[derive(Default)]
struct OneByteWriter(Vec<u8>);

impl Write for OneByteWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        let limit = buffer.len().min(1);
        self.0.write(&buffer[..limit])
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn reads_and_writes_little_endian_frames_with_short_io() {
    let payload = vec![0xA5; 258];
    let mut wire = vec![0x02, 0x01, 0x00, 0x00];
    wire.extend_from_slice(&payload);

    let mut input = OneByteReader(&wire);
    assert_eq!(read_frame(&mut input, 512).unwrap(), Some(payload.clone()));

    let mut output = OneByteWriter::default();
    write_frame(&mut output, &payload, 512).unwrap();
    assert_eq!(output.0, wire);
}

struct HeaderOnly(Cursor<[u8; 4]>);

impl Read for HeaderOnly {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let remaining = 4 - self.0.position() as usize;
        assert!(
            remaining > 0 && buffer.len() <= remaining,
            "attempted to read the payload"
        );
        self.0.read(buffer)
    }
}

#[test]
fn oversized_header_is_rejected_before_payload_read() {
    for (length, max) in [(9_u32, 8), (1, 0), (HARD_LIMIT + 1, u32::MAX)] {
        let mut input = HeaderOnly(Cursor::new(length.to_le_bytes()));
        let error = read_frame(&mut input, max).unwrap_err();

        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert_eq!(input.0.position(), 4);
    }
}

#[test]
fn zero_length_header_is_rejected_before_payload_read() {
    let mut input = HeaderOnly(Cursor::new([0; 4]));
    let error = read_frame(&mut input, 8).unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert_eq!(input.0.position(), 4);
}

#[test]
fn invalid_payload_lengths_emit_no_header() {
    let over_hard_limit = vec![0xA5; HARD_LIMIT as usize + 1];

    for (payload, max) in [
        (b"".as_slice(), 8),
        (b"abc".as_slice(), 2),
        (b"a".as_slice(), 0),
        (over_hard_limit.as_slice(), u32::MAX),
    ] {
        let mut output = Vec::new();
        let error = write_frame(&mut output, payload, max).unwrap_err();

        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(output.is_empty(), "invalid payload emitted frame bytes");
    }
}

#[test]
fn concatenated_frames_are_read_one_at_a_time() {
    let wire = b"\x01\0\0\0a\x03\0\0\0xyz";
    let mut output = Vec::new();
    write_frame(&mut output, b"a", 8).unwrap();
    write_frame(&mut output, b"xyz", 8).unwrap();
    assert_eq!(output.as_slice(), wire.as_slice());

    let mut input = wire.as_slice();
    assert_eq!(read_frame(&mut input, 8).unwrap(), Some(b"a".to_vec()));
    assert_eq!(input, b"\x03\0\0\0xyz");
    assert_eq!(read_frame(&mut input, 8).unwrap(), Some(b"xyz".to_vec()));
    assert_eq!(read_frame(&mut input, 8).unwrap(), None);
}

#[derive(Default)]
struct FailingWriter(Vec<u8>);

impl Write for FailingWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        const ACCEPTED_BYTES: usize = 5;
        let remaining = ACCEPTED_BYTES - self.0.len();
        if remaining == 0 {
            return Err(io::Error::from(io::ErrorKind::BrokenPipe));
        }
        self.0.write(&buffer[..buffer.len().min(remaining)])
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn write_frame_propagates_output_failure_after_partial_write() {
    let mut output = FailingWriter::default();
    let error = write_frame(&mut output, b"abc", 8).unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    assert_eq!(output.0.as_slice(), b"\x03\0\0\0a");
}
