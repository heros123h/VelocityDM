//! Win32 named-pipe primitives used by both ends of the bridge.
//!
//! * Every pipe instance carries a protected DACL that grants access only to
//!   the current user SID (and explicitly denies network logons), is created
//!   with `PIPE_REJECT_REMOTE_CLIENTS`, and the first instance uses
//!   `FILE_FLAG_FIRST_PIPE_INSTANCE`, so binding fails instead of joining a
//!   pipe someone else already created.
//! * When this process runs under a restricted token (`CreateRestrictedToken`,
//!   including `WRITE_RESTRICTED`), Windows performs a second access check
//!   against the token's restricting SIDs only. A user-SID-only DACL then
//!   denies this very process (error 5) when it opens or adds instances of its
//!   own pipe. The DACL therefore also names this token's own restriction-only
//!   SIDs (account-domain SIDs the token does not hold as groups). They cannot
//!   satisfy the first, normal check for any other principal, so effective
//!   access stays limited to the current user.
//! * Clients open with `SECURITY_IDENTIFICATION` (the server cannot act as the
//!   client) and accept only a server process running as the current user.
//!   The server likewise accepts only clients running as the current user.
//! * All I/O is overlapped and every wait has a deadline or a cancel event;
//!   pending operations are always cancelled and drained before their
//!   `OVERLAPPED` leaves scope.

use std::ffi::c_void;
use std::io::{self, Read, Write};
use std::iter;
use std::mem;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::ptr::{null, null_mut};
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{GetLastError, LocalFree, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows_sys::Win32::Security::{
    GetLengthSid, GetTokenInformation, IsValidSid, SECURITY_ATTRIBUTES, SID_AND_ATTRIBUTES,
    TOKEN_GROUPS, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, ReadFile, WriteFile};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
    GetNamedPipeServerProcessId, WaitNamedPipeW,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, OpenProcess, OpenProcessToken, SetEvent,
    WaitForMultipleObjects,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

use crate::endpoint::PipeName;

// Documented Win32 values, kept local so the intent is visible at call sites.
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;
const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
const PIPE_WAIT: u32 = 0x0000_0000;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_USER_CLASS: i32 = 1;
const TOKEN_GROUPS_CLASS: i32 = 2;
const TOKEN_RESTRICTED_SIDS_CLASS: i32 = 11;
const INFINITE: u32 = u32::MAX;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_TIMEOUT: u32 = 0x102;

const ERROR_FILE_NOT_FOUND: u32 = 2;
const ERROR_ACCESS_DENIED: u32 = 5;
const ERROR_BAD_LENGTH: u32 = 24;
const ERROR_BROKEN_PIPE: u32 = 109;
const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
const ERROR_SEM_TIMEOUT: u32 = 121;
const ERROR_PIPE_BUSY: u32 = 231;
const ERROR_NO_DATA: u32 = 232;
const ERROR_PIPE_NOT_CONNECTED: u32 = 233;
const ERROR_PIPE_CONNECTED: u32 = 535;
const ERROR_OPERATION_ABORTED: u32 = 995;
const ERROR_IO_PENDING: u32 = 997;

const PIPE_BUFFER_BYTES: u32 = 64 * 1024;
const MAX_TOKEN_USER_BYTES: u32 = 4 * 1024;
const MAX_TOKEN_GROUPS_BYTES: u32 = 256 * 1024;
const INITIAL_TOKEN_INFO_BYTES: u32 = 512;
/// `SECURITY_NT_AUTHORITY` identifier authority and the `S-1-5-21-…` prefix of
/// machine/domain-relative (non-built-in) SIDs.
const NT_AUTHORITY: [u8; 6] = [0, 0, 0, 0, 0, 5];
const SECURITY_NT_NON_UNIQUE: u32 = 21;

fn raw(handle: &OwnedHandle) -> HANDLE {
    handle.as_raw_handle() as HANDLE
}

fn last_error() -> u32 {
    // SAFETY: GetLastError has no preconditions.
    unsafe { GetLastError() }
}

fn os_error(code: u32) -> io::Error {
    io::Error::from_raw_os_error(code as i32)
}

fn to_wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(iter::once(0)).collect()
}

/// Milliseconds until `deadline`, rounded up, never `INFINITE`.
fn remaining_ms(deadline: Instant) -> u32 {
    let left = deadline.saturating_duration_since(Instant::now());
    let ms = left.as_nanos().div_ceil(1_000_000);
    ms.min(u128::from(INFINITE - 1)) as u32
}

/// A manual-reset Win32 event.
pub(crate) struct Event(OwnedHandle);

impl Event {
    pub(crate) fn new() -> io::Result<Self> {
        // SAFETY: null attributes and name are allowed; the result is checked.
        let handle = unsafe { CreateEventW(null(), 1, 0, null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `handle` is a fresh, valid event handle owned by us.
        Ok(Self(unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) }))
    }

    fn raw(&self) -> HANDLE {
        raw(&self.0)
    }

    pub(crate) fn set(&self) {
        // SAFETY: the handle is a valid event for the lifetime of `self`.
        unsafe { SetEvent(self.raw()) };
    }

    pub(crate) fn is_set(&self) -> bool {
        let handles = [self.raw()];
        // SAFETY: one valid handle, zero timeout.
        unsafe { WaitForMultipleObjects(1, handles.as_ptr(), 0, 0) == WAIT_OBJECT_0 }
    }
}

enum Wait {
    Done(u32),
    TimedOut,
    Cancelled,
}

/// Starts one overlapped operation and waits for it, the deadline, or the
/// cancel event. On timeout or cancel the operation is cancelled and drained
/// before returning, so the stack `OVERLAPPED` is never left in use.
///
/// # Safety
/// `handle` must be a valid overlapped handle, and `start` must issue exactly
/// one I/O call on it using the given `OVERLAPPED` and buffers that outlive
/// this call.
unsafe fn run_overlapped(
    handle: HANDLE,
    event: &Event,
    cancel: Option<&Event>,
    deadline: Option<Instant>,
    start: impl FnOnce(*mut OVERLAPPED) -> i32,
) -> Result<Wait, u32> {
    let mut overlapped: OVERLAPPED = mem::zeroed();
    overlapped.hEvent = event.raw();

    let status = if start(std::ptr::addr_of_mut!(overlapped)) != 0 {
        WAIT_OBJECT_0
    } else {
        let error = last_error();
        if error != ERROR_IO_PENDING {
            return Err(error);
        }
        let handles = [event.raw(), cancel.map_or(null_mut(), Event::raw)];
        let count = if cancel.is_some() { 2 } else { 1 };
        let timeout = deadline.map_or(INFINITE, remaining_ms);
        WaitForMultipleObjects(count, handles.as_ptr(), 0, timeout)
    };
    let wait_error = last_error();

    let mut transferred = 0u32;
    if status == WAIT_OBJECT_0 {
        if GetOverlappedResult(handle, &overlapped, &mut transferred, 0) != 0 {
            return Ok(Wait::Done(transferred));
        }
        return Err(last_error());
    }

    CancelIoEx(handle, &overlapped);
    if GetOverlappedResult(handle, &overlapped, &mut transferred, 1) != 0 {
        // Completed before the cancellation took effect; keep the result.
        return Ok(Wait::Done(transferred));
    }
    let drained = last_error();
    if drained != ERROR_OPERATION_ABORTED {
        return Err(drained);
    }
    match status {
        WAIT_TIMEOUT => Ok(Wait::TimedOut),
        s if s == WAIT_OBJECT_0 + 1 => Ok(Wait::Cancelled),
        _ => Err(wait_error),
    }
}

/// `Read`/`Write` over a connected pipe with an absolute deadline.
///
/// Timeouts surface as `TimedOut`, the cancel event as `ConnectionAborted`
/// (never `Interrupted`, which the framing code retries), and a closed peer
/// as EOF on read or `BrokenPipe` on write.
pub(crate) struct PipeStream<'a> {
    pipe: &'a OwnedHandle,
    event: &'a Event,
    cancel: Option<&'a Event>,
    deadline: Instant,
}

impl<'a> PipeStream<'a> {
    pub(crate) fn new(
        pipe: &'a OwnedHandle,
        event: &'a Event,
        cancel: Option<&'a Event>,
        deadline: Instant,
    ) -> Self {
        Self {
            pipe,
            event,
            cancel,
            deadline,
        }
    }

    pub(crate) fn set_deadline(&mut self, deadline: Instant) {
        self.deadline = deadline;
    }

    fn finish(result: Result<Wait, u32>) -> io::Result<usize> {
        match result {
            Ok(Wait::Done(count)) => Ok(count as usize),
            Ok(Wait::TimedOut) => Err(io::Error::from(io::ErrorKind::TimedOut)),
            Ok(Wait::Cancelled) => Err(io::Error::from(io::ErrorKind::ConnectionAborted)),
            Err(code) => Err(os_error(code)),
        }
    }
}

impl Read for PipeStream<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        let handle = raw(self.pipe);
        let length = buffer.len().min(u32::MAX as usize) as u32;
        let target = buffer.as_mut_ptr();
        // SAFETY: valid overlapped handle; `buffer` outlives the drained call.
        let result = unsafe {
            run_overlapped(handle, self.event, self.cancel, Some(self.deadline), |overlapped| {
                ReadFile(handle, target.cast(), length, null_mut(), overlapped)
            })
        };
        match result {
            Err(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_NO_DATA) => Ok(0),
            other => Self::finish(other),
        }
    }
}

impl Write for PipeStream<'_> {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        let handle = raw(self.pipe);
        let length = buffer.len().min(u32::MAX as usize) as u32;
        let source = buffer.as_ptr();
        // SAFETY: valid overlapped handle; `buffer` outlives the drained call.
        let result = unsafe {
            run_overlapped(handle, self.event, self.cancel, Some(self.deadline), |overlapped| {
                WriteFile(handle, source.cast(), length, null_mut(), overlapped)
            })
        };
        match result {
            Err(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_NO_DATA) => {
                Err(io::Error::from(io::ErrorKind::BrokenPipe))
            }
            other => Self::finish(other),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Binary SID of a Windows account.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Sid(Vec<u8>);

impl Sid {
    /// SDDL string form (`S-1-5-21-...`).
    pub(crate) fn to_sddl(&self) -> Option<String> {
        sid_to_string(&self.0)
    }

    #[cfg(test)]
    pub(crate) fn from_bytes(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }

    /// `S-1-5-21-…`: a machine- or domain-relative SID, as opposed to a
    /// built-in or well-known alias (Everyone, logon session, RESTRICTED,
    /// BUILTIN\…, app-package, integrity, …) that other principals share.
    fn is_account_domain_relative(&self) -> bool {
        let bytes = &self.0;
        bytes.len() >= 12
            && bytes[0] == 1
            && bytes[1] >= 1
            && bytes.len() == 8 + 4 * usize::from(bytes[1])
            && bytes[2..8] == NT_AUTHORITY
            && u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]])
                == SECURITY_NT_NON_UNIQUE
    }
}

pub(crate) fn sid_to_string(bytes: &[u8]) -> Option<String> {
    use std::fmt::Write as _;

    let (&revision, rest) = bytes.split_first()?;
    let (&count, rest) = rest.split_first()?;
    if revision != 1 || rest.len() != 6 + 4 * usize::from(count) {
        return None;
    }
    let (authority_bytes, sub_authorities) = rest.split_at(6);
    let authority = authority_bytes
        .iter()
        .fold(0u64, |value, &byte| (value << 8) | u64::from(byte));
    let mut text = format!("S-{revision}-");
    if authority >> 32 == 0 {
        let _ = write!(text, "{authority}");
    } else {
        let _ = write!(text, "0x{authority:012X}");
    }
    for chunk in sub_authorities.chunks_exact(4) {
        let value = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        let _ = write!(text, "-{value}");
    }
    Some(text)
}

/// User SID from the primary token of `process`.
fn process_token_user(process: HANDLE) -> io::Result<Sid> {
    // SAFETY: out-pointers reference live locals/buffers sized as declared;
    // the token handle is owned and closed by `OwnedHandle`.
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = OwnedHandle::from_raw_handle(token as RawHandle);

        let mut length = 0u32;
        GetTokenInformation(raw(&token), TOKEN_USER_CLASS, null_mut(), 0, &mut length);
        if length == 0 || length > MAX_TOKEN_USER_BYTES {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        let mut buffer = vec![0u64; (length as usize).div_ceil(8)];
        if GetTokenInformation(
            raw(&token),
            TOKEN_USER_CLASS,
            buffer.as_mut_ptr().cast::<c_void>(),
            length,
            &mut length,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let user = &*(buffer.as_ptr().cast::<TOKEN_USER>());
        let sid = user.User.Sid;
        if sid.is_null() || IsValidSid(sid) == 0 {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        let sid_length = GetLengthSid(sid) as usize;
        let bytes = std::slice::from_raw_parts(sid.cast::<u8>(), sid_length).to_vec();
        Ok(Sid(bytes))
    }
}

/// The SID this process runs as (cached).
pub(crate) fn current_user_sid() -> io::Result<&'static Sid> {
    static CURRENT: OnceLock<Option<Sid>> = OnceLock::new();
    CURRENT
        // SAFETY: the pseudo-handle from GetCurrentProcess is always valid.
        .get_or_init(|| process_token_user(unsafe { GetCurrentProcess() }).ok())
        .as_ref()
        .ok_or_else(|| io::Error::from(io::ErrorKind::PermissionDenied))
}

/// Copies a SID out of a token-information buffer.
///
/// # Safety
/// `sid` must be null or point to readable memory holding a SID.
unsafe fn copy_sid(sid: *mut c_void) -> io::Result<Sid> {
    if sid.is_null() || IsValidSid(sid) == 0 {
        return Err(io::Error::from(io::ErrorKind::InvalidData));
    }
    let length = GetLengthSid(sid) as usize;
    Ok(Sid(std::slice::from_raw_parts(sid.cast::<u8>(), length).to_vec()))
}

/// `TOKEN_QUERY` handle to this process's primary token.
fn current_process_token() -> io::Result<OwnedHandle> {
    let mut token: HANDLE = null_mut();
    // SAFETY: pseudo-handle from GetCurrentProcess and a valid out-pointer.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fresh, valid token handle owned by us.
    Ok(unsafe { OwnedHandle::from_raw_handle(token as RawHandle) })
}

/// Reads one token-information class into an 8-byte aligned buffer, growing
/// it (bounded by `max_bytes`) when the token reports a larger size.
fn token_information(token: &OwnedHandle, class: i32, max_bytes: u32) -> io::Result<Vec<u64>> {
    let mut capacity = INITIAL_TOKEN_INFO_BYTES;
    loop {
        let mut buffer = vec![0u64; (capacity as usize).div_ceil(8)];
        let size = (buffer.len() * 8) as u32;
        let mut needed = 0u32;
        // SAFETY: `buffer` is writable for `size` bytes; `needed` is a live local.
        let ok = unsafe {
            GetTokenInformation(raw(token), class, buffer.as_mut_ptr().cast(), size, &mut needed)
        };
        if ok != 0 {
            return Ok(buffer);
        }
        let error = last_error();
        let resizable = error == ERROR_INSUFFICIENT_BUFFER || error == ERROR_BAD_LENGTH;
        if !resizable {
            return Err(os_error(error));
        }
        if needed <= size || needed > max_bytes {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        capacity = needed;
    }
}

/// SIDs of a `TOKEN_GROUPS`-shaped class (`TokenGroups`, `TokenRestrictedSids`).
fn token_group_sids(token: &OwnedHandle, class: i32) -> io::Result<Vec<Sid>> {
    let buffer = token_information(token, class, MAX_TOKEN_GROUPS_BYTES)?;
    let capacity = buffer.len() * 8;
    let base = buffer.as_ptr().cast::<u8>();
    let header = buffer.as_ptr().cast::<TOKEN_GROUPS>();
    // SAFETY: the buffer is 8-byte aligned, at least INITIAL_TOKEN_INFO_BYTES
    // long, and was filled by GetTokenInformation for a TOKEN_GROUPS class.
    // The entry array is bounds-checked against the buffer before it is read.
    unsafe {
        let count = std::ptr::addr_of!((*header).GroupCount).read() as usize;
        let entries = std::ptr::addr_of!((*header).Groups).cast::<SID_AND_ATTRIBUTES>();
        let offset = entries.cast::<u8>() as usize - base as usize;
        let fits = count
            .checked_mul(mem::size_of::<SID_AND_ATTRIBUTES>())
            .and_then(|bytes| bytes.checked_add(offset))
            .is_some_and(|end| end <= capacity);
        if !fits {
            return Err(io::Error::from(io::ErrorKind::InvalidData));
        }
        std::slice::from_raw_parts(entries, count)
            .iter()
            .map(|entry| copy_sid(entry.Sid))
            .collect()
    }
}

/// Restricting SIDs that must also be granted for this token to pass the
/// restricted access check on its own pipe: only account-domain SIDs that are
/// neither the user nor any group the token holds. Shared aliases (Everyone,
/// the logon SID, RESTRICTED, BUILTIN\…) and groups other users may hold are
/// never returned, so granting these cannot admit another principal.
pub(crate) fn restriction_grantees(user: &Sid, groups: &[Sid], restricting: &[Sid]) -> Vec<Sid> {
    let mut grantees: Vec<Sid> = Vec::new();
    for sid in restricting {
        if sid != user
            && sid.is_account_domain_relative()
            && !groups.contains(sid)
            && !grantees.contains(sid)
        {
            grantees.push(sid.clone());
        }
    }
    grantees
}

/// [`restriction_grantees`] for this process's primary token; empty for an
/// unrestricted token. Errors are propagated, never treated as "none".
pub(crate) fn current_restriction_grantees() -> io::Result<Vec<Sid>> {
    let user = current_user_sid()?;
    let token = current_process_token()?;
    let restricting = token_group_sids(&token, TOKEN_RESTRICTED_SIDS_CLASS)?;
    if restricting.is_empty() {
        return Ok(Vec::new());
    }
    let groups = token_group_sids(&token, TOKEN_GROUPS_CLASS)?;
    Ok(restriction_grantees(user, &groups, &restricting))
}

fn process_user_sid(pid: u32) -> io::Result<Sid> {
    // SAFETY: the result is checked and owned immediately.
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fresh, valid process handle.
    let process = unsafe { OwnedHandle::from_raw_handle(process as RawHandle) };
    process_token_user(raw(&process))
}

fn peer_is_current_user(pid: u32) -> bool {
    match (current_user_sid(), process_user_sid(pid)) {
        (Ok(own), Ok(peer)) => *own == peer,
        _ => false,
    }
}

/// `true` if the connected client runs as the current user.
pub(crate) fn client_is_current_user(pipe: &OwnedHandle) -> bool {
    let mut pid = 0u32;
    // SAFETY: valid pipe handle and out-pointer.
    let ok = unsafe { GetNamedPipeClientProcessId(raw(pipe), &mut pid) } != 0;
    ok && pid != 0 && peer_is_current_user(pid)
}

fn server_is_current_user(pipe: &OwnedHandle) -> bool {
    let mut pid = 0u32;
    // SAFETY: valid pipe handle and out-pointer.
    let ok = unsafe { GetNamedPipeServerProcessId(raw(pipe), &mut pid) } != 0;
    ok && pid != 0 && peer_is_current_user(pid)
}

/// Self-relative security descriptor allocated by `LocalAlloc`.
struct SecurityDescriptor(*mut c_void);

impl Drop for SecurityDescriptor {
    fn drop(&mut self) {
        // SAFETY: allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe { LocalFree(self.0 as _) };
    }
}

/// Protected pipe DACL: network logons denied first, the user granted, plus
/// one grant per restriction-only SID of this process's own token (see
/// [`restriction_grantees`]); nothing else.
pub(crate) fn pipe_sddl(user: &str, restriction_grantees: &[String]) -> String {
    use std::fmt::Write as _;

    let mut sddl = format!("O:{user}D:P(D;;GA;;;NU)(A;;GA;;;{user})");
    for sid in restriction_grantees {
        let _ = write!(sddl, "(A;;GA;;;{sid})");
    }
    sddl
}

/// Owner and only principal: the current user. Network logons are denied.
/// Under a restricted token the token's own restriction-only SIDs are also
/// granted so the restricted half of the access check can pass; the normal
/// half still requires the current user SID.
fn current_user_only_descriptor() -> io::Result<SecurityDescriptor> {
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    let sid = current_user_sid()?.to_sddl().ok_or_else(invalid)?;
    let grantees = current_restriction_grantees()?
        .iter()
        .map(|grantee| grantee.to_sddl().ok_or_else(invalid))
        .collect::<io::Result<Vec<_>>>()?;
    let sddl = to_wide(&pipe_sddl(&sid, &grantees));
    let mut descriptor: *mut c_void = null_mut();
    // SAFETY: NUL-terminated SDDL and a valid out-pointer; checked below.
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        )
    };
    if ok == 0 || descriptor.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(SecurityDescriptor(descriptor))
}

/// Creates one server instance. With `first`, fails with `AddrInUse` if any
/// process already owns a pipe of this name.
pub(crate) fn create_server_instance(
    name: &PipeName,
    first: bool,
    max_instances: u32,
) -> io::Result<OwnedHandle> {
    let descriptor = current_user_only_descriptor()?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    };
    let mut open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
    if first {
        open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
    }
    let pipe_mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
    let wide = to_wide(name.as_str());
    // SAFETY: NUL-terminated name; `attributes` and `descriptor` outlive the call.
    let handle = unsafe {
        CreateNamedPipeW(
            wide.as_ptr(),
            open_mode,
            pipe_mode,
            max_instances,
            PIPE_BUFFER_BYTES,
            PIPE_BUFFER_BYTES,
            0,
            &attributes,
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        let error = last_error();
        if first && (error == ERROR_ACCESS_DENIED || error == ERROR_PIPE_BUSY) {
            return Err(io::Error::new(io::ErrorKind::AddrInUse, "pipe_already_bound"));
        }
        return Err(os_error(error));
    }
    // SAFETY: fresh, valid pipe handle.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) })
}

pub(crate) enum Accept {
    Connected,
    Shutdown,
}

/// Waits for a client on a listening instance until `shutdown` is set.
pub(crate) fn accept(pipe: &OwnedHandle, event: &Event, shutdown: &Event) -> io::Result<Accept> {
    let handle = raw(pipe);
    // SAFETY: valid overlapped pipe handle; ConnectNamedPipe uses no buffers.
    let result = unsafe {
        run_overlapped(handle, event, Some(shutdown), None, |overlapped| {
            ConnectNamedPipe(handle, overlapped)
        })
    };
    match result {
        Ok(Wait::Done(_)) | Err(ERROR_PIPE_CONNECTED) => Ok(Accept::Connected),
        Ok(Wait::Cancelled) => Ok(Accept::Shutdown),
        Ok(Wait::TimedOut) => Err(io::Error::from(io::ErrorKind::TimedOut)),
        Err(code) => Err(os_error(code)),
    }
}

/// Ends the current client session so the instance can accept again.
pub(crate) fn disconnect(pipe: &OwnedHandle) {
    // SAFETY: valid pipe handle.
    unsafe { DisconnectNamedPipe(raw(pipe)) };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ConnectFailure {
    /// No pipe of that name exists: no server is running.
    Absent,
    /// All instances stayed busy until the deadline.
    Busy,
    /// The pipe exists but its DACL refused us.
    Denied,
    /// The server process does not run as the current user.
    PeerRejected,
    Os(i32),
}

/// Opens the pipe as a client before `deadline` and verifies the server.
pub(crate) fn connect_client(
    name: &PipeName,
    deadline: Instant,
) -> Result<OwnedHandle, ConnectFailure> {
    let wide = to_wide(name.as_str());
    loop {
        // SAFETY: NUL-terminated name; null attributes/template allowed.
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE && !handle.is_null() {
            // SAFETY: fresh, valid pipe handle.
            let pipe = unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) };
            if !server_is_current_user(&pipe) {
                return Err(ConnectFailure::PeerRejected);
            }
            return Ok(pipe);
        }
        match last_error() {
            ERROR_FILE_NOT_FOUND => return Err(ConnectFailure::Absent),
            ERROR_ACCESS_DENIED => return Err(ConnectFailure::Denied),
            ERROR_PIPE_BUSY => {
                let wait = remaining_ms(deadline);
                if wait == 0 {
                    return Err(ConnectFailure::Busy);
                }
                // SAFETY: NUL-terminated name; `wait` is neither 0 nor INFINITE.
                if unsafe { WaitNamedPipeW(wide.as_ptr(), wait) } == 0 {
                    match last_error() {
                        ERROR_SEM_TIMEOUT => return Err(ConnectFailure::Busy),
                        ERROR_FILE_NOT_FOUND => return Err(ConnectFailure::Absent),
                        _ if remaining_ms(deadline) == 0 => return Err(ConnectFailure::Busy),
                        _ => thread::sleep(Duration::from_millis(10)),
                    }
                }
            }
            code => return Err(ConnectFailure::Os(code as i32)),
        }
    }
}
