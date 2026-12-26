use std::io::{self, Read, Write};

const HARD_LIMIT: u32 = 1_048_576;

/// Reads a four-byte little-endian payload length followed by the payload.
///
/// EOF before the header returns `Ok(None)`. EOF within the header or payload
/// returns `UnexpectedEof`. A zero length or a length above the smaller of
/// `max` and 1 MiB (1,048,576 bytes) returns `InvalidData` before any payload
/// allocation or read.
pub fn read_frame(input: &mut impl Read, max: u32) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0; 4];
    let bytes_read = loop {
        match input.read(&mut header) {
            Ok(0) => return Ok(None),
            Ok(bytes_read) => break bytes_read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    };
    if bytes_read < header.len() {
        input.read_exact(&mut header[bytes_read..])?;
    }

    let length = u32::from_le_bytes(header);
    if length == 0 || length > max.min(HARD_LIMIT) {
        return Err(io::Error::from(io::ErrorKind::InvalidData));
    }

    let mut payload = vec![0; length as usize];
    input.read_exact(&mut payload)?;
    Ok(Some(payload))
}

/// Writes a four-byte little-endian payload length followed by the payload.
///
/// An empty payload or one above the smaller of `max` and 1 MiB (1,048,576
/// bytes) returns `InvalidData` before writing any bytes. Success means the
/// writer accepted the complete frame. An I/O error can leave a partial frame.
pub fn write_frame(output: &mut impl Write, payload: &[u8], max: u32) -> io::Result<()> {
    if payload.is_empty() || payload.len() > max.min(HARD_LIMIT) as usize {
        return Err(io::Error::from(io::ErrorKind::InvalidData));
    }

    let length = payload.len() as u32;
    output.write_all(&length.to_le_bytes())?;
    output.write_all(payload)
}
