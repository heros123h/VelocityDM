use std::io::{self, Read, Write};

use crate::framing::{read_frame, write_frame};

/// Relays one framed response per request until EOF at a frame boundary.
/// Any error ends the session, and a write error may leave a partial response.
pub fn run_session(
    input: &mut impl Read,
    output: &mut impl Write,
    max: u32,
    mut handle_request: impl FnMut(&[u8]) -> io::Result<Vec<u8>>,
) -> io::Result<()> {
    while let Some(request) = read_frame(input, max)? {
        let response = handle_request(&request)?;
        write_frame(output, &response, max)?;
        output.flush()?;
    }
    Ok(())
}
