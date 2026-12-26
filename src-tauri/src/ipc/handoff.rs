//! Browser hand-off into the local main webview (SPEC 3.3 / 4.3).
//!
//! The production pipe server from `velocity-nmh`
//! ([`velocity_nmh::server::PipeServer`]) is bound once at process start and
//! calls [`HandoffHub::handle`] on its worker threads (at most four at a
//! time, bounded by the crate). The hub answers the browser:
//!
//! * `accepted: true` **only** after the local `main` webview reported, through
//!   `bridge_settle_handoff`, that it shows the populated Add dialog for that
//!   exact `requestId`, and the commit operation (see "Commit linearization")
//!   still finds the hub open, that same view registration current, its
//!   browser authorization (if any) not revoked, the budget not exhausted and
//!   the main window visible and not minimized. Reading the pipe, queuing,
//!   emitting the event or showing the window is never acceptance; neither
//!   is the view's settle alone.
//! * `accepted: false` for everything else: invalid or unsupported input, no
//!   registered main view, a busy or duplicate request, a decline, a reload of
//!   the view, shutdown, or no answer within [`HubConfig::handler_budget`]
//!   (kept below the host's two-second reply deadline). The browser then keeps
//!   its own download (fail open).
//! * `PING` is independent: accepted while the main view is registered, never
//!   opens anything and never creates an entry.
//!
//! Input policy (every rejection happens before anything is shown):
//! * `url` / `pageUrl`: HTTP(S), host required, no userinfo
//!   (`CredentialsNotSupported`), no whitespace, backslash or invisible
//!   characters (the same rules as the dialog's URL field, so the URL it shows
//!   is exactly the one requested). The fragment is dropped (never sent).
//! * `cookies` (sent by the extension only in the user's explicitly opted-in
//!   browser flow): every element's `domain` / `path` must be well formed
//!   (otherwise `CookiesNotSupported`: a scope that can't be judged is never
//!   guessed). Only cookies scoped to the selected URL itself (RFC 6265
//!   domain-match on its host, path-match on its path) matter; cookies for
//!   other hosts or paths are discarded unread, so nothing is ever forwarded
//!   cross-origin. Applicable cookies are honoured (QA-02) only for a
//!   first-party file download (`INTERCEPT_DOWNLOAD` that routes to the
//!   multipart engine) to an `https` URL or a loopback `http` URL, with
//!   RFC 6265 names/values, no duplicates and bounded count/size; anything
//!   else (media kinds, media routes, plain-`http` remote hosts, malformed
//!   or oversized cookies) is `CookiesNotSupported` and the browser keeps its
//!   own download (fail open). Honoured cookies become one memory-only
//!   [`SessionCookies`] capability (see "Browser authorization" below).
//! * `headers`: only `User-Agent`, `Accept`, `Accept-Language` and `Referer`
//!   are tolerated, and they are not used (the engine never sends a Referer;
//!   see `downloads.rs`). Any other header (`Authorization`, `Cookie`, custom
//!   tokens, ...) is `RequestHeadersNotSupported`.
//! * `mimeType` must be a `type/subtype` token pair (`InvalidMetadata`).
//!   `suggestedFileName` is kept only when it passes the engine's file-name
//!   rule and `pageTitle` only when it is display-safe; otherwise they are
//!   omitted (display hints only).
//!
//! Header values never leave this module, and cookie values leave it only
//! inside a [`SessionCookies`] handed to the Rust download engine: the event,
//! the cache, diagnostics, error codes and the database never see them. The
//! proposal cache is memory only, keyed by `requestId`, bounded, scoped to
//! the `main` caller and the current view registration, and purged on every
//! operation (pending entries expire with the handler budget, settled ones
//! after [`HubConfig::settled_ttl`]). Nothing here does network I/O; the
//! dialog uses the existing `probe_url` / `create_download` commands.
//!
//! Browser authorization (QA-02). A hand-off with honoured cookies stores
//! one ticket next to its entry: the [`SessionCookies`] (bound to the exact
//! selected URL), the view registration it was delivered to, and an expiry
//! of [`HubConfig::ticket_ttl`] from the browser request. The event carries
//! only `authorization: "browser_session"`. The ticket becomes usable only
//! once the same `main` view accepted that exact `requestId`
//! (`bridge_settle_handoff`); a decline, timeout, reload, view loss,
//! shutdown, expiry, restart or a failed final check before the browser is
//! answered (even after the view's acceptance) drops it, so a fresh browser
//! hand-off is needed. `probe_url` / `create_download` use it only when the `main`
//! webview passes that `requestId` explicitly as the separate
//! `handoffRequestId` argument, for exactly the bound URL
//! ([`HandoffAuthority`]); everything else is `HandoffAuthorizationRequired`
//! and never falls back to an unauthenticated request. The DTO `cookies` /
//! `headers` fields stay rejected as before. A successful create consumes
//! the ticket (one download per hand-off); the engine then holds the cookies
//! in memory for that download only. Tickets are bounded by
//! [`HubConfig::max_tickets`].
//!
//! Commit linearization. The positive browser answer is decided by one
//! operation ([`UiCommitOp`]) that the presenter runs on the thread owning
//! the main window ([`Presenter::linearize`]; for Tauri, one
//! `run_on_main_thread` task). Inside that single task it takes one
//! window-state sample (visible and not minimized, read synchronously on the
//! UI thread, so no window message is processed between the sample and the
//! commit), then `try_lock`s the hub and, in that same critical section,
//! re-checks the commit attempt token, lifecycle, generation, ticket and
//! deadline before marking the entry answered. Its linearization point is
//! therefore the moment it sets `responded` under the hub lock while the UI
//! thread is still inside the task that sampled the window. Rules:
//! * The worker never holds the hub lock while dispatching or waiting; it
//!   waits for the task's outcome with a timeout ending at the deadline.
//! * The UI task never blocks on the hub: a contended `try_lock` commits
//!   nothing and the worker may re-dispatch (bounded by the deadline and a
//!   small attempt cap); otherwise it fails open.
//! * A task that was not dispatched, was dropped unrun, or did not report
//!   back in time is uncertainty: the worker cancels the attempt token and
//!   revokes the entry and its ticket under the lock. A task that runs
//!   later finds its token cancelled (and the entry declined) and commits
//!   nothing; it also checks the deadline itself.
//!
//! What this does and does not guarantee. A hide/minimize processed *before*
//! the linearization point (including after any earlier sample, such as the
//! settle's early check) fails open and revokes the ticket. A hide/minimize
//! *after* the linearization point is a post-commit change: the browser is
//! still told `accepted: true`, because the decision was made while the
//! dialog was displayable. The reply itself crosses processes (worker ->
//! pipe -> host -> extension) after the commit and cannot be atomic with it.
//!
//! Withdrawal before the commit. When the user closes the hand-off dialog
//! (Escape/Cancel, also while the view's acceptance is still in flight) the
//! view sends `bridge_settle_handoff(accepted: false)` for that exact
//! `requestId`. For an entry the current view registration accepted but
//! whose `accepted: true` was not committed yet, that decline cancels the
//! armed commit token, declines the entry, drops its ticket and wakes the
//! worker, all under the hub lock, so a queued UI-thread commit operation
//! commits nothing and the browser keeps its download (fail open). It is a
//! race on the hub lock with that operation: whichever takes it first wins.
//! After the commit a decline changes nothing (the delivered reply can't be
//! revoked; the ticket and an authorized download already started are not
//! touched), but it is still a positive `Ok(())`: the view's only use of
//! the answer is to know that the browser's disposition is final, so the
//! dialog may close. The same confirmation (no mutation) is given for a
//! repeated decline of an entry of the current registration that is
//! already declined or expired, and for one whose settled entry was purged
//! but is still remembered as retired for that registration (bounded,
//! memory only, IDs and generations only). A decline for another or an
//! unknown `requestId` (`UnknownHandoff`), from an earlier registration
//! (`StaleView`), or from another webview (`Forbidden`) is refused and
//! never withdraws or confirms anything.
//!
//! Registration binding (candidate-10). The `main` label survives a page
//! reload, so the label alone can't tell which page a hand-off belongs to.
//! Every hand-off is therefore bound end-to-end to the view registration
//! (generation) it was admitted under:
//! * `bridge_handoff_ready` ([`HandoffHub::register`]) returns the new
//!   registration as `{ registration }`; registering revokes every in-flight
//!   entry of earlier registrations under the hub lock (as before).
//! * The event carries `registration`: the generation under which the entry
//!   was admitted (set under the admission lock, before anything is shown).
//!   A reload between admission and the emit, or between the emit and the
//!   page's delivery, therefore produces an event whose `registration` is
//!   not the receiving page's own; the client drops it before the view sees
//!   it (so it never takes the dialog), and the worker, whose entry the
//!   reload revoked, answers `accepted: false` (fail open).
//! * The page's listener learns its own registration only from the ready
//!   reply. Events arriving before that reply are held (bounded) and then
//!   delivered only if they carry exactly that registration; if the reply
//!   fails or is malformed, the registration is unknown and every event is
//!   dropped (never guessed).
//! * `bridge_settle_handoff` takes the `registration` the proposal arrived
//!   with ([`HandoffHub::settle_bound`]). It is refused (`StaleView`, no
//!   mutation) unless that is the current registration and, for an existing
//!   entry, the entry's own. A missing registration is
//!   `RegistrationRequired`. Success returns a receipt echoing `requestId`
//!   and `registration` with `disposition`: `recorded` (the view's
//!   acceptance; still not the browser answer) or `final` (decline: no live
//!   acceptance remains, so the browser's disposition can't change any
//!   more). For a decline in the current registration whose `requestId` is
//!   neither a live nor a retired entry, `final` is authoritative: entries
//!   leave the map only once settled (purge, eviction), and an entry of
//!   another registration with that ID would be refused, so nothing in
//!   flight exists for it. The view treats only that exact receipt as
//!   confirmation, never a transport failure or any other value.

use std::collections::{HashMap, VecDeque};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError, TryLockError};
use std::time::{Duration, Instant};

use reqwest::header::HeaderValue;
use reqwest::Url;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use velocity_nmh::protocol::{BridgeRequest, Cookie, HandoffPayload, MessageKind, RequestId};

use super::downloads::MAIN_WEBVIEW;
use super::probe_adapter::{checked_url, ProbeError};
use crate::engine::finalize::validate_filename;
use crate::engine::session_cookies::SessionCookies;
use crate::media::router::{self, Route};

/// SPEC 4.2 event, emitted to the local `main` webview only.
pub(crate) const OPEN_ADD_DIALOG_EVENT: &str = "bridge://open-add-dialog";
/// Argument `velocity-nmh.exe` passes when it starts the desktop.
pub(crate) const BACKGROUND_ARG: &str = "--background";

pub(crate) const BRIDGE_UNAVAILABLE: &str = "BridgeUnavailable";
/// QA-02: missing, unknown, unaccepted, expired, consumed, other-view or
/// other-URL browser authorization. One code for all of them (no oracle).
pub(crate) const HANDOFF_AUTHORIZATION_REQUIRED: &str = "HandoffAuthorizationRequired";
/// The only `authorization` value the event ever carries (no secret).
const BROWSER_SESSION: &str = "browser_session";

/// Cookie bounds for one honoured hand-off.
const MAX_SESSION_COOKIES: usize = 64;
const MAX_COOKIE_NAME: usize = 256;
const MAX_COOKIE_VALUE: usize = 4_096;
const MAX_COOKIE_DOMAIN: usize = 253;
const MAX_COOKIE_PATH: usize = 1_024;
const MAX_COOKIE_HEADER: usize = 8_192;

/// Headers a browser routinely attaches that carry no credentials. They are
/// accepted and ignored; anything else rejects the hand-off.
const IGNORABLE_HEADERS: [&str; 4] = ["user-agent", "accept", "accept-language", "referer"];
const MAX_MIME_PART: usize = 64;

/// How the process was started.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct LaunchMode {
    /// Started by the Native Messaging host: keep the main window hidden
    /// until a hand-off shows it.
    pub(crate) background: bool,
}

impl LaunchMode {
    /// Only the exact `--background` argument is recognised; everything else
    /// is ignored (never interpreted as a path, URL or option value).
    pub(crate) fn from_args<I, S>(args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        Self {
            background: args.into_iter().any(|arg| arg.as_ref() == BACKGROUND_ARG),
        }
    }
}

/// Hub limits. Production values come from [`HubConfig::production`].
#[derive(Clone, Copy, Debug)]
pub(crate) struct HubConfig {
    /// Total time a pipe request may wait for a registered view and the
    /// view's acceptance. Must stay below the host's 2 s reply deadline.
    pub(crate) handler_budget: Duration,
    /// How long a settled entry is remembered (duplicate-ID detection).
    pub(crate) settled_ttl: Duration,
    /// Hand-offs waiting for the view at the same time.
    pub(crate) max_pending: usize,
    /// Entries (pending + settled) kept in memory.
    pub(crate) max_entries: usize,
    /// QA-02: how long the browser authorization of a hand-off may be used
    /// (from the browser request) to probe and create its download.
    pub(crate) ticket_ttl: Duration,
    /// QA-02: browser authorizations (pending + accepted) kept in memory.
    pub(crate) max_tickets: usize,
}

impl HubConfig {
    pub(crate) const fn production() -> Self {
        Self {
            handler_budget: Duration::from_millis(1_500),
            settled_ttl: Duration::from_secs(60),
            max_pending: 2,
            max_entries: 32,
            ticket_ttl: Duration::from_secs(5 * 60),
            max_tickets: 4,
        }
    }
}

// ---------------------------------------------------------------------------
// Event payload (safe metadata only)
// ---------------------------------------------------------------------------

/// `bridge://open-add-dialog` payload: SPEC `{ probeRequest }` plus the
/// additive `requestId`, display-only `source` and, for an honoured browser
/// session (QA-02), `authorization: "browser_session"`. Never contains
/// headers, cookies, cookie names or URL credentials.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenAddDialogEvent {
    probe_request: HandoffProbeRequest,
    request_id: String,
    source: HandoffSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    authorization: Option<&'static str>,
    /// View registration the hand-off was admitted under (candidate-10).
    /// Set under the admission lock; the receiving page drops the event
    /// unless this is its own registration.
    registration: u64,
}

#[cfg(test)]
impl OpenAddDialogEvent {
    pub(crate) fn request_id(&self) -> &str {
        &self.request_id
    }

    pub(crate) fn registration(&self) -> u64 {
        self.registration
    }
}

/// `bridge_handoff_ready` reply: the registration this page now holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandoffRegistration {
    pub(crate) registration: u64,
}

/// What a successful `bridge_settle_handoff` established.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SettleDisposition {
    /// The view's acceptance was recorded (not yet the browser answer).
    Recorded,
    /// Decline: no live acceptance remains for this request in this
    /// registration; the browser's disposition is final.
    Final,
}

/// `bridge_settle_handoff` reply: echoes the exact request and registration
/// so the view never mistakes another answer (or none) for confirmation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandoffSettleReceipt {
    pub(crate) request_id: String,
    pub(crate) registration: u64,
    pub(crate) disposition: SettleDisposition,
}

/// Registrations stay exact JavaScript numbers (`Number.MAX_SAFE_INTEGER`).
const MAX_REGISTRATION: u64 = (1 << 53) - 1;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HandoffProbeRequest {
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    suggested_file_name: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HandoffSource {
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_size: Option<u64>,
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/// A validated hand-off. Only `session` (memory only, redacted `Debug`)
/// carries browser cookies; the event never does.
struct Proposal {
    request_id: RequestId,
    url: String,
    event: OpenAddDialogEvent,
    session: Option<SessionCookies>,
}

impl Proposal {
    /// Consumes the request; headers and non-applicable cookies are dropped
    /// here whatever the outcome. Errors are fixed codes without request data.
    fn from_request(request: BridgeRequest) -> Result<Self, &'static str> {
        let BridgeRequest {
            request_id,
            kind,
            payload,
        } = request;
        let HandoffPayload {
            url,
            page_url,
            page_title,
            suggested_file_name,
            mime_type,
            file_size,
            headers,
            cookies,
        } = payload;

        let message_kind = kind;
        let kind = match kind {
            MessageKind::InterceptDownload => "download",
            MessageKind::DownloadMediaStream => "media_stream",
            MessageKind::DownloadSocialVideo => "social_video",
            MessageKind::Ping => return Err("UnsupportedType"),
        };
        let url = without_fragment(url.as_deref().ok_or(ProbeError::InvalidUrl.code())?);
        let parsed = validated_url(url, ProbeError::InvalidUrl)?;
        let page_url = match page_url.as_deref() {
            Some(raw) => {
                let page = without_fragment(raw);
                validated_url(page, ProbeError::InvalidPageUrl)?;
                Some(page.to_owned())
            }
            None => None,
        };
        if headers
            .keys()
            .any(|name| !IGNORABLE_HEADERS.iter().any(|ok| name.eq_ignore_ascii_case(ok)))
        {
            return Err(ProbeError::RequestHeadersNotSupported.code());
        }
        drop(headers);
        let session = session_cookies(&cookies, &parsed, message_kind)?;
        drop(cookies);
        let mime_type = match mime_type.as_deref() {
            Some(raw) => Some(normalized_mime(raw).ok_or("InvalidMetadata")?),
            None => None,
        };
        let suggested_file_name = suggested_file_name.filter(|name| validate_filename(name).is_ok());
        let page_title = page_title
            .map(|title| title.trim().to_owned())
            .filter(|title| !title.is_empty() && is_display_safe(title));

        let url = url.to_owned();
        let event = OpenAddDialogEvent {
            probe_request: HandoffProbeRequest {
                url: url.clone(),
                page_url,
                suggested_file_name,
            },
            request_id: request_id.as_str().to_owned(),
            source: HandoffSource {
                kind,
                page_title,
                mime_type,
                file_size,
            },
            authorization: session.as_ref().map(|_| BROWSER_SESSION),
            // Bound at admission (`HandoffHub::handle`); 0 is never a
            // registration, so an unbound event is dropped by any page.
            registration: 0,
        };
        Ok(Self {
            request_id,
            url,
            event,
            session,
        })
    }
}

fn without_fragment(raw: &str) -> &str {
    raw.split('#').next().unwrap_or(raw)
}

/// Zero-width, bidi embedding/override/isolate and invisible operator
/// characters, BOM, and C0/C1 controls.
fn is_invisible_or_control(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
}

fn is_display_safe(text: &str) -> bool {
    !text.chars().any(is_invisible_or_control)
}

/// The dialog's URL rules (see `add-download-model.ts`) plus the engine's
/// `checked_url` policy, on the exact string that will be shown.
fn validated_url(text: &str, invalid: ProbeError) -> Result<Url, &'static str> {
    if text.is_empty()
        || text.contains('\\')
        || text.chars().any(|c| c.is_whitespace() || is_invisible_or_control(c))
    {
        return Err(invalid.code());
    }
    let after_scheme = text.split_once("://").map_or("", |(_, rest)| rest);
    let authority = after_scheme.split(['/', '?']).next().unwrap_or("");
    if authority.contains('@') {
        return Err(ProbeError::CredentialsNotSupported.code());
    }
    checked_url(text, invalid).map_err(ProbeError::code)
}

/// QA-02: the browser cookies that apply to exactly `url`, as one sensitive
/// `Cookie` header bound to it, or `None` when none applies.
///
/// 1. Every element's scope must be well formed ([`cookie_scope`]); one that
///    can't be judged rejects the hand-off (never guessed either way).
/// 2. Cookies whose scope does not cover `url` (other host, sibling or
///    parent-suffix trick, other path) are discarded unread.
/// 3. Applicable cookies are honoured only for a first-party file download:
///    `INTERCEPT_DOWNLOAD`, multipart route, `https` or loopback `http` (the
///    `Secure` attribute is not transmitted, so a remote plain-`http` target
///    could leak secure cookies). Media kinds and routes stay unsupported.
/// 4. Names must be RFC 6265 tokens and values cookie-octets (optionally in
///    `"..."`), each bounded; an exact duplicate (name, domain, path) or more
///    than [`MAX_SESSION_COOKIES`] / [`MAX_COOKIE_HEADER`] bytes rejects.
/// 5. Order: longer paths first (RFC 6265 5.4), otherwise as received.
///
/// Every rejection is `CookiesNotSupported` (fail open: the browser keeps its
/// download); the error never carries cookie data.
fn session_cookies(
    cookies: &[Cookie],
    url: &Url,
    kind: MessageKind,
) -> Result<Option<SessionCookies>, &'static str> {
    const UNSUPPORTED: ProbeError = ProbeError::CookiesNotSupported;
    let mut applicable: Vec<(&Cookie, CookieScope)> = Vec::new();
    for cookie in cookies {
        let scope = cookie_scope(cookie).ok_or(UNSUPPORTED.code())?;
        if scope.applies_to(url) {
            applicable.push((cookie, scope));
        }
    }
    if applicable.is_empty() {
        return Ok(None);
    }
    if kind != MessageKind::InterceptDownload
        || router::route(url, None) != Route::Multipart
        || !is_trustworthy_target(url)
        || applicable.len() > MAX_SESSION_COOKIES
    {
        return Err(UNSUPPORTED.code());
    }
    for (index, (cookie, scope)) in applicable.iter().enumerate() {
        if !is_cookie_name(&cookie.name) || !is_cookie_value(&cookie.value) {
            return Err(UNSUPPORTED.code());
        }
        let duplicate = applicable[..index]
            .iter()
            .any(|(other, other_scope)| other.name == cookie.name && other_scope == scope);
        if duplicate {
            return Err(UNSUPPORTED.code());
        }
    }
    // Stable: equal path lengths keep the browser's order.
    applicable.sort_by(|(_, a), (_, b)| b.path.len().cmp(&a.path.len()));
    let mut header = String::new();
    for (cookie, _) in &applicable {
        if !header.is_empty() {
            header.push_str("; ");
        }
        header.push_str(&cookie.name);
        header.push('=');
        header.push_str(&cookie.value);
        if header.len() > MAX_COOKIE_HEADER {
            return Err(UNSUPPORTED.code());
        }
    }
    let value = HeaderValue::from_str(&header).map_err(|_| UNSUPPORTED.code())?;
    drop(header);
    Ok(Some(SessionCookies::new(url.clone(), value)))
}

/// A validated cookie scope: lower-case ASCII domain without the leading dot
/// (IPv6 without brackets) and an absolute path.
#[derive(Debug, PartialEq, Eq)]
struct CookieScope {
    domain: String,
    path: String,
}

impl CookieScope {
    /// RFC 6265 5.1.3 domain-match and 5.1.4 path-match against `url` only.
    /// IP-literal hosts match only exactly, never as a suffix.
    fn applies_to(&self, url: &Url) -> bool {
        let Some(host) = UrlHost::of(url) else {
            return false;
        };
        let (host, is_domain_name) = match host {
            UrlHost::Domain(host) => (host, true),
            UrlHost::Ip(ip) => (ip.to_string(), false),
        };
        let domain = self.domain.as_str();
        let domain_match = host == domain
            || (is_domain_name
                && host.len() > domain.len()
                && host.ends_with(domain)
                && host.as_bytes()[host.len() - domain.len() - 1] == b'.');
        domain_match && path_matches(&self.path, url.path())
    }
}

/// `None` when the domain or path is malformed: domain = optional single
/// leading `.`, then dot-separated non-empty labels of `[a-z0-9_-]`
/// (ASCII, case-insensitive) or an IPv6 literal (optionally bracketed);
/// path = `/` followed by visible ASCII without `;`. Both bounded; no
/// whitespace or control characters anywhere.
fn cookie_scope(cookie: &Cookie) -> Option<CookieScope> {
    let raw = cookie.domain.as_str();
    if raw.is_empty() || raw.len() > MAX_COOKIE_DOMAIN + 1 || !raw.is_ascii() {
        return None;
    }
    let raw = raw.strip_prefix('.').unwrap_or(raw);
    let unbracketed = raw
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(raw);
    let domain = if let Ok(ip) = unbracketed.parse::<std::net::Ipv6Addr>() {
        ip.to_string()
    } else {
        let lower = raw.to_ascii_lowercase();
        let labels_ok = !lower.is_empty()
            && lower.split('.').all(|label| {
                !label.is_empty()
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            });
        if !labels_ok {
            return None;
        }
        lower
    };
    let path = cookie.path.as_str();
    let path_ok = path.starts_with('/')
        && path.len() <= MAX_COOKIE_PATH
        && path.bytes().all(|b| b.is_ascii_graphic() && b != b';');
    path_ok.then(|| CookieScope {
        domain,
        path: path.to_owned(),
    })
}

/// RFC 7230 `token` (RFC 6265 `cookie-name`), bounded.
fn is_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_COOKIE_NAME
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// RFC 6265 `cookie-value`: `*cookie-octet` or `DQUOTE *cookie-octet DQUOTE`,
/// bounded. Excludes controls, whitespace, `"`, `,`, `;` and `\`.
fn is_cookie_value(value: &str) -> bool {
    if value.len() > MAX_COOKIE_VALUE {
        return false;
    }
    let inner = match value.strip_prefix('"') {
        Some(rest) => match rest.strip_suffix('"') {
            Some(inner) => inner,
            None => return false,
        },
        None => value,
    };
    inner.bytes().all(|b| {
        matches!(b, 0x21 | 0x23..=0x2B | 0x2D..=0x3A | 0x3C..=0x5B | 0x5D..=0x7E)
    })
}

/// The parsed URL's host: a lower-case domain name or an IP literal (the
/// URL parser already normalized IPv4 forms; IPv6 is bracketed).
enum UrlHost {
    Domain(String),
    Ip(std::net::IpAddr),
}

impl UrlHost {
    fn of(url: &Url) -> Option<Self> {
        let host = url.host_str()?;
        if host.is_empty() {
            return None;
        }
        if let Some(inner) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
            return inner
                .parse::<std::net::Ipv6Addr>()
                .ok()
                .map(|ip| Self::Ip(ip.into()));
        }
        Some(match host.parse::<std::net::Ipv4Addr>() {
            Ok(ip) => Self::Ip(ip.into()),
            Err(_) => Self::Domain(host.to_ascii_lowercase()),
        })
    }
}

/// `https`, or `http` to a loopback host (`localhost`, `127.0.0.0/8`, `::1`).
fn is_trustworthy_target(url: &Url) -> bool {
    match url.scheme() {
        "https" => true,
        "http" => match UrlHost::of(url) {
            Some(UrlHost::Domain(host)) => host == "localhost",
            Some(UrlHost::Ip(ip)) => ip.is_loopback(),
            None => false,
        },
        _ => false,
    }
}

fn path_matches(cookie_path: &str, request_path: &str) -> bool {
    let request_path = if request_path.is_empty() { "/" } else { request_path };
    if cookie_path == request_path {
        return true;
    }
    request_path.starts_with(cookie_path)
        && (cookie_path.ends_with('/')
            || request_path.as_bytes().get(cookie_path.len()) == Some(&b'/'))
}

/// `type/subtype` (parameters dropped), lower-cased, RFC 7230 token chars.
fn normalized_mime(raw: &str) -> Option<String> {
    let essence = raw.split(';').next().unwrap_or("").trim();
    let (kind, subtype) = essence.split_once('/')?;
    let token = |part: &str| {
        !part.is_empty()
            && part.len() <= MAX_MIME_PART
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b))
    };
    (token(kind) && token(subtype)).then(|| essence.to_ascii_lowercase())
}

// ---------------------------------------------------------------------------
// Presenter (the real Tauri main window, or a test double)
// ---------------------------------------------------------------------------

/// The hub's commit operation, handed to [`Presenter::linearize`]. Called at
/// most once with the window-state sample (`true` = main window exists, is
/// visible and not minimized); returns whether it committed `accepted: true`.
/// It never blocks: it only `try_lock`s the hub.
pub(crate) type UiCommit = Box<dyn FnOnce(bool) -> bool + Send + 'static>;

/// Shows hand-offs in the local main view.
pub(crate) trait Presenter: Send + Sync + 'static {
    /// Makes sure the main window is shown (no elevation) and emits the event
    /// to the `main` webview only (see [`present_in`] for the order). `false`
    /// when there is no main view or the event could not be emitted. `true`
    /// is never acceptance: only the view's matching settle is.
    fn present(&self, event: &OpenAddDialogEvent) -> bool;
    /// `true` while the main window exists, is visible and not minimized.
    /// Called without the hub lock held. Used for the settle's early refusal
    /// only; the definitive sample is the one passed to a [`UiCommit`].
    fn can_display(&self) -> bool;
    /// Runs `commit` once, serialized with the main window's state changes:
    /// take exactly one window-state sample and pass it to `commit` within
    /// the same uninterrupted step, without processing window messages in
    /// between. Must not block on the commit's completion. `false` when it
    /// could not be dispatched (then `commit` is dropped without running).
    ///
    /// The default runs inline on the caller's thread (test doubles and
    /// windowless presenters); [`TauriPresenter`] posts it to the UI thread.
    fn linearize(&self, commit: UiCommit) -> bool {
        let displayable = self.can_display();
        let _ = commit(displayable);
        true
    }
}

/// The main-window operations a presentation uses. Abstracted so the order
/// of window operations versus the event is testable without a real window.
pub(crate) trait MainWindow {
    /// `None` when the state can't be read (treated as not visible).
    fn is_visible(&self) -> Option<bool>;
    /// `None` when the state can't be read (treated as minimized).
    fn is_minimized(&self) -> Option<bool>;
    /// `false` when the window could not be asked to show.
    fn show(&self) -> bool;
    fn unminimize(&self);
    /// One focus request. Never waited on and never retried.
    fn set_focus(&self);
}

/// How [`present_in`] handles the main window for one hand-off.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowPath {
    /// Known visible and known not minimized: emit first, then one deferred
    /// focus request (the window needs no show/restore to be displayable).
    Warm,
    /// Hidden, minimized or unknown state: show, restore and focus first,
    /// then emit (unchanged cold/background behaviour).
    Restore,
}

/// Only a positively known visible, non-minimized window takes the warm
/// path; every error or unknown state falls back to the full restore.
pub(crate) fn window_path(visible: Option<bool>, minimized: Option<bool>) -> WindowPath {
    match (visible, minimized) {
        (Some(true), Some(false)) => WindowPath::Warm,
        _ => WindowPath::Restore,
    }
}

/// Presents one hand-off in `window`; `emit` sends the event to the `main`
/// webview and reports whether it was sent.
///
/// Why the warm path: from a pipe worker, Tauri's show / unminimize /
/// set_focus are posted to the main thread and run there, in order, *before*
/// the event's script evaluation. `set_focus` (tao) activates the window
/// when it is not in the foreground, which is the normal case right after a
/// click in the browser, so that activation sat in front of the event even
/// though the window was already displayable. On the warm path the event is
/// queued first and the focus request right after it, so the user still gets
/// the window brought forward (same single request as before, no wait, no
/// retry), and only when the event was actually emitted.
///
/// Safety is unchanged on both paths: presenting is never acceptance; the
/// hub accepts only the view's settle for the exact `requestId`, and only
/// while the window is visible and not minimized both at the settle
/// ([`Presenter::can_display`]) and in the UI-thread commit operation
/// ([`Presenter::linearize`]). A window hidden or minimized before that
/// commit's linearization point therefore fails open.
pub(crate) fn present_in<W: MainWindow + ?Sized>(window: &W, emit: impl FnOnce() -> bool) -> bool {
    let visible = window.is_visible();
    // A hidden or unreadable window restores anyway: skip the second query.
    let minimized = if visible == Some(true) {
        window.is_minimized()
    } else {
        None
    };
    match window_path(visible, minimized) {
        WindowPath::Warm => {
            if !emit() {
                return false;
            }
            window.set_focus();
            true
        }
        WindowPath::Restore => {
            if !window.show() {
                return false;
            }
            window.unminimize();
            window.set_focus();
            emit()
        }
    }
}

pub(crate) struct TauriPresenter<R: Runtime> {
    app: AppHandle<R>,
}

impl<R: Runtime> TauriPresenter<R> {
    pub(crate) fn new(app: AppHandle<R>) -> Self {
        Self { app }
    }
}

/// The real `main` window. Plain show/restore/focus of our own window, no
/// elevation. Windows may still flash the taskbar instead of activating;
/// `can_display` only requires visibility. The getters wait for the main
/// thread; the setters are posted to it and return immediately.
struct TauriMainWindow<R: Runtime>(tauri::WebviewWindow<R>);

impl<R: Runtime> MainWindow for TauriMainWindow<R> {
    fn is_visible(&self) -> Option<bool> {
        self.0.is_visible().ok()
    }
    fn is_minimized(&self) -> Option<bool> {
        self.0.is_minimized().ok()
    }
    fn show(&self) -> bool {
        self.0.show().is_ok()
    }
    fn unminimize(&self) {
        let _ = self.0.unminimize();
    }
    fn set_focus(&self) {
        let _ = self.0.set_focus();
    }
}

impl<R: Runtime> Presenter for TauriPresenter<R> {
    fn present(&self, event: &OpenAddDialogEvent) -> bool {
        let Some(window) = self.app.get_webview_window(MAIN_WEBVIEW) else {
            return false;
        };
        present_in(&TauriMainWindow(window), || {
            self.app
                .emit_to(MAIN_WEBVIEW, OPEN_ADD_DIALOG_EVENT, event)
                .is_ok()
        })
    }

    fn can_display(&self) -> bool {
        displayable_now(&self.app)
    }

    /// One `run_on_main_thread` task: posted without waiting. On the main
    /// thread the Tauri window getters are answered synchronously (the
    /// runtime handles the message in place instead of posting it), so the
    /// sample and the commit run back to back with no window message
    /// processed in between. A task dropped unrun (event loop gone) drops
    /// `commit`, which the worker observes as a disconnected reply.
    fn linearize(&self, commit: UiCommit) -> bool {
        let app = self.app.clone();
        self.app
            .run_on_main_thread(move || {
                let displayable = displayable_now(&app);
                let _ = commit(displayable);
            })
            .is_ok()
    }
}

/// Main window exists, is visible and not minimized; unreadable state counts
/// as not displayable.
fn displayable_now<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.get_webview_window(MAIN_WEBVIEW).is_some_and(|window| {
        window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
    })
}

// ---------------------------------------------------------------------------
// Hub
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EntryState {
    Pending,
    Accepted,
    Declined,
    Expired,
}

/// What happened to the browser authorization stored with an entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TicketLink {
    /// The hand-off carried no honoured cookies.
    None,
    /// A ticket was stored; it must still exist when the browser is answered.
    Held,
    /// A `create_download` consumed it (legitimate end of the ticket).
    Consumed,
}

struct Entry {
    url: String,
    /// View registration the event was delivered to.
    generation: u64,
    state: EntryState,
    deadline: Instant,
    inserted: Instant,
    settled_at: Option<Instant>,
    /// The pipe worker committed `accepted: true` for this entry. Until
    /// then an `Accepted` entry is only the view's answer and is still
    /// revoked by shutdown, view loss/replacement or a failed final check.
    responded: bool,
    ticket: TicketLink,
    /// Token of the one UI-thread commit operation allowed to answer this
    /// entry (0 = none armed). Cancelled by the worker when it stops waiting.
    commit_attempt: u64,
    /// Reply channel of the armed attempt, kept so a view withdrawal can
    /// wake the worker at once instead of letting it wait for the queued
    /// UI-thread operation (capacity 1, `try_send` only: never blocks).
    commit_waker: Option<SyncSender<CommitOutcome>>,
    /// The view registration it was delivered to accepted it (its dialog was
    /// shown). Kept after a later revocation; only used to prefer keeping
    /// such IDs in the bounded retired record.
    view_accepted: bool,
}

/// A purged (settled) entry, remembered only so a late decline from the
/// same registration's still-open dialog can be confirmed (no mutation).
/// Holds no URL, metadata or authorization.
struct Retired {
    id: String,
    generation: u64,
    view_accepted: bool,
}

/// Bound on [`State::retired`]. Only one hand-off dialog is open at a time;
/// IDs the view accepted are evicted last.
const MAX_RETIRED: usize = 32;

impl Entry {
    fn settle(&mut self, state: EntryState, now: Instant) {
        if self.state == EntryState::Pending {
            self.state = state;
            self.settled_at = Some(now);
        }
    }

    /// Still waiting for its browser answer: pending, or accepted by the
    /// view but not yet answered `accepted: true` by the worker.
    fn in_flight(&self) -> bool {
        match self.state {
            EntryState::Pending => true,
            EntryState::Accepted => !self.responded,
            EntryState::Declined | EntryState::Expired => false,
        }
    }

    /// Withdraws an in-flight entry (pending or accepted-but-unanswered):
    /// the browser will be told `accepted: false`. No effect once answered.
    fn revoke(&mut self, now: Instant) {
        if self.in_flight() {
            self.state = EntryState::Declined;
            if self.settled_at.is_none() {
                self.settled_at = Some(now);
            }
        }
    }
}

/// QA-02 browser authorization of one hand-off (memory only).
struct Ticket {
    cookies: SessionCookies,
    /// View registration the hand-off was delivered to.
    generation: u64,
    /// `ticket_ttl` after the browser request.
    expires: Instant,
    /// The same view accepted the exact `requestId`.
    accepted: bool,
    /// A `create_download` is using it right now.
    claimed: bool,
}

#[derive(Default)]
struct State {
    closed: bool,
    /// Generation of the currently registered main view, if any.
    ready: Option<u64>,
    next_generation: u64,
    /// Source of [`Entry::commit_attempt`] tokens (never reused).
    next_commit_attempt: u64,
    entries: HashMap<String, Entry>,
    tickets: HashMap<String, Ticket>,
    /// Purged settled entries of live registrations (oldest first, bounded
    /// by [`MAX_RETIRED`], dropped on every lifecycle change).
    retired: VecDeque<Retired>,
}

impl State {
    fn purge(&mut self, now: Instant, ttl: Duration) {
        for entry in self.entries.values_mut() {
            if entry.state == EntryState::Pending && now >= entry.deadline {
                entry.settle(EntryState::Expired, now);
            }
        }
        let stale: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, entry)| {
                entry
                    .settled_at
                    .is_some_and(|settled| now.saturating_duration_since(settled) >= ttl)
            })
            .map(|(key, _)| key.clone())
            .collect();
        for key in stale {
            if let Some(entry) = self.entries.remove(&key) {
                self.retire(key, &entry);
            }
        }
        self.prune_tickets(now);
    }

    /// Remembers a removed settled entry (ID and registration only).
    fn retire(&mut self, id: String, entry: &Entry) {
        if Some(entry.generation) != self.ready {
            return;
        }
        self.retired.retain(|retired| retired.id != id);
        self.retired.push_back(Retired {
            id,
            generation: entry.generation,
            view_accepted: entry.view_accepted,
        });
        while self.retired.len() > MAX_RETIRED {
            let victim = self
                .retired
                .iter()
                .position(|retired| !retired.view_accepted)
                .unwrap_or(0);
            self.retired.remove(victim);
        }
    }

    /// `bridge_settle_handoff(accepted: false)` from the current `main`
    /// caller, under the hub lock. Returns the answer and whether anything
    /// changed (tickets must be pruned and waiters woken).
    ///
    /// * Pending, current registration: declined, `Ok`.
    /// * Accepted by the current registration, not committed: withdrawn
    ///   ([`State::withdraw_acceptance`]), `Ok`.
    /// * Accepted and committed, or already declined/expired, current
    ///   registration: positive confirmation `Ok` with **no** mutation (no
    ///   ticket revocation, no wake-up): the browser's disposition is final.
    /// * Retired (purged) for the current registration: same confirmation.
    /// * Any entry of an earlier registration: `StaleView` (a pending one is
    ///   still declined, as before); unknown: `UnknownHandoff`.
    fn decline(&mut self, id: &str, now: Instant) -> (Result<(), &'static str>, bool) {
        let ready = self.ready;
        let Some(entry) = self.entries.get_mut(id) else {
            let outcome = match self.retired.iter().find(|retired| retired.id == id) {
                Some(retired) if Some(retired.generation) == ready => Ok(()),
                Some(_) => Err("StaleView"),
                None => Err("UnknownHandoff"),
            };
            return (outcome, false);
        };
        if Some(entry.generation) != ready {
            if entry.state == EntryState::Pending {
                entry.settle(EntryState::Declined, now);
                return (Err("StaleView"), true);
            }
            return (Err("StaleView"), false);
        }
        match (entry.state, entry.responded) {
            (EntryState::Pending, _) => {
                entry.settle(EntryState::Declined, now);
                (Ok(()), true)
            }
            (EntryState::Accepted, false) => {
                let outcome = self.withdraw_acceptance(id, now);
                let changed = outcome.is_ok();
                (outcome, changed)
            }
            (EntryState::Accepted, true) | (EntryState::Declined | EntryState::Expired, _) => {
                (Ok(()), false)
            }
        }
    }

    /// [`State::decline`] for a registration-bound caller (candidate-10).
    /// The caller already checked that `registration` is the current one.
    ///
    /// * An entry of another registration: `StaleView`, no mutation (never
    ///   declines or confirms across registrations).
    /// * An entry of this registration: exactly [`State::decline`].
    /// * No entry: retired for another registration is `StaleView`;
    ///   otherwise the authoritative no-live-acceptance disposition `Ok`
    ///   (no mutation). Entries leave the map only once settled, so nothing
    ///   for this ID is in flight in this registration.
    fn decline_bound(
        &mut self,
        id: &str,
        registration: u64,
        now: Instant,
    ) -> (Result<(), &'static str>, bool) {
        match self.entries.get(id).map(|entry| entry.generation) {
            Some(generation) if generation != registration => (Err("StaleView"), false),
            Some(_) => self.decline(id, now),
            None => match self.retired.iter().find(|retired| retired.id == id) {
                Some(retired) if retired.generation != registration => (Err("StaleView"), false),
                _ => (Ok(()), false),
            },
        }
    }

    /// A ticket survives only while unexpired, for the registered view, on a
    /// hub that is open, and while its hand-off is pending or accepted (an
    /// accepted ticket outlives its purged entry until it expires).
    fn prune_tickets(&mut self, now: Instant) {
        let (ready, closed, entries) = (self.ready, self.closed, &self.entries);
        self.tickets.retain(|id, ticket| {
            let alive = !closed && now < ticket.expires && Some(ticket.generation) == ready;
            let state_ok = match entries.get(id).map(|entry| entry.state) {
                Some(EntryState::Pending) => !ticket.accepted,
                Some(EntryState::Accepted) => ticket.accepted,
                Some(EntryState::Declined | EntryState::Expired) => false,
                None => ticket.accepted,
            };
            alive && state_ok
        });
    }

    /// Lifecycle change (reload, view loss, shutdown): every in-flight entry
    /// of another registration is declined, including ones the view already
    /// accepted whose browser answer has not been committed yet.
    fn decline_pending(&mut self, now: Instant, keep: Option<u64>) {
        for entry in self.entries.values_mut() {
            if Some(entry.generation) != keep {
                entry.revoke(now);
            }
        }
        self.retired.retain(|retired| Some(retired.generation) == keep);
        self.prune_tickets(now);
    }

    /// Final gate before the worker answers `accepted: true`, evaluated
    /// under the lock right before returning: the hub is open, the entry is
    /// the view's unanswered acceptance, its registration is still the
    /// current one, and its browser authorization (if any) was neither
    /// revoked nor expired (consumption by a create is fine).
    fn final_acceptance(&self, id: &str, now: Instant) -> Result<(), &'static str> {
        if self.closed {
            return Err(BRIDGE_UNAVAILABLE);
        }
        let entry = self.entries.get(id).ok_or("UnknownHandoff")?;
        if entry.state != EntryState::Accepted || entry.responded {
            return Err("HandoffSettled");
        }
        if Some(entry.generation) != self.ready {
            return Err("StaleView");
        }
        if entry.ticket == TicketLink::Held {
            let live = self.tickets.get(id).is_some_and(|ticket| {
                ticket.accepted && ticket.generation == entry.generation && now < ticket.expires
            });
            if !live {
                return Err("AuthorizationRevoked");
            }
        }
        Ok(())
    }

    /// The final gate failed: decline the entry and drop its ticket so the
    /// view can no longer use a browser authorization the browser was not
    /// told about.
    fn revoke_acceptance(&mut self, id: &str, now: Instant) {
        if let Some(entry) = self.entries.get_mut(id) {
            entry.commit_attempt = 0;
            entry.commit_waker = None;
            entry.revoke(now);
        }
        self.tickets.remove(id);
        self.prune_tickets(now);
    }

    /// `bridge_settle_handoff(accepted: false)` for an entry the view had
    /// already accepted: the user closed that exact dialog (Escape/Cancel)
    /// before the browser was answered. Withdrawn only when all of these
    /// hold under the hub lock:
    /// * the entry for this exact `requestId` (bound to its one URL) is the
    ///   view's acceptance whose `accepted: true` was **not** committed yet;
    /// * it was delivered to the currently registered view (a decline from
    ///   or for an earlier registration is `StaleView` and changes nothing).
    ///
    /// Then, in this same critical section, the armed commit token is
    /// cancelled (a queued UI-thread operation finds it gone and commits
    /// nothing), the entry is declined and its ticket dropped (no probe or
    /// create can use the browser authorization afterwards), and the waiting
    /// worker is woken through the armed attempt's reply channel. The browser
    /// is then told `accepted: false` and keeps its download (fail open).
    ///
    /// Once committed (`responded`) nothing changes here: a delivered browser
    /// reply can't be revoked, and the ticket or a download already started
    /// with it stays as it is (`HandoffSettled`; [`State::decline`] routes a
    /// committed entry to its no-mutation confirmation instead). A download the dialog
    /// already created before the withdrawal keeps its own in-memory copy
    /// of the cookies; the withdrawal never touches the engine.
    fn withdraw_acceptance(&mut self, id: &str, now: Instant) -> Result<(), &'static str> {
        let ready = self.ready;
        let entry = self.entries.get_mut(id).ok_or("UnknownHandoff")?;
        if entry.state != EntryState::Accepted || entry.responded {
            return Err("HandoffSettled");
        }
        if Some(entry.generation) != ready {
            return Err("StaleView");
        }
        let generation = entry.generation;
        entry.commit_attempt = 0;
        let waker = entry.commit_waker.take();
        entry.revoke(now);
        // Only this hand-off's own ticket (same ID, same registration).
        if self
            .tickets
            .get(id)
            .is_some_and(|ticket| ticket.generation == generation)
        {
            self.tickets.remove(id);
        }
        self.prune_tickets(now);
        if let Some(waker) = waker {
            // Full (the operation already reported) or disconnected (the
            // worker stopped listening): either way it re-checks or is done.
            let _ = waker.try_send(CommitOutcome::Rejected("HandoffWithdrawn"));
        }
        Ok(())
    }

    /// Worker side, before dispatching a commit operation: cheap pre-check
    /// (not the definitive one) and a fresh token that supersedes any
    /// earlier attempt for `id`. `waker` is that attempt's reply channel
    /// (see [`State::withdraw_acceptance`]).
    fn arm_commit(
        &mut self,
        id: &str,
        now: Instant,
        deadline: Instant,
        waker: SyncSender<CommitOutcome>,
    ) -> Result<u64, &'static str> {
        if now >= deadline {
            return Err("HandoffExpired");
        }
        self.final_acceptance(id, now)?;
        self.next_commit_attempt += 1;
        let attempt = self.next_commit_attempt;
        let entry = self.entries.get_mut(id).ok_or("UnknownHandoff")?;
        entry.commit_attempt = attempt;
        entry.commit_waker = Some(waker);
        Ok(attempt)
    }

    /// The definitive gate and commit, run by [`UiCommitOp`] under the hub
    /// lock with the window sample it took on the UI thread. On success the
    /// entry is answered (`responded`); that assignment is the
    /// linearization point.
    fn linearize_commit(
        &mut self,
        id: &str,
        attempt: u64,
        deadline: Instant,
        displayable: bool,
        now: Instant,
    ) -> CommitOutcome {
        let current = attempt != 0
            && self
                .entries
                .get(id)
                .is_some_and(|entry| entry.commit_attempt == attempt);
        if !current {
            // Cancelled (the worker stopped waiting and already revoked) or
            // superseded: this late operation must not touch the entry.
            return CommitOutcome::Rejected("CommitCancelled");
        }
        let verdict = if !displayable {
            Err("ViewUnavailable")
        } else if now >= deadline {
            // Never commit after the budget the host deadline relies on.
            Err("HandoffExpired")
        } else {
            self.final_acceptance(id, now)
        };
        match verdict {
            Ok(()) => {
                if let Some(entry) = self.entries.get_mut(id) {
                    entry.responded = true;
                    entry.commit_waker = None;
                }
                CommitOutcome::Committed
            }
            Err(code) => {
                self.revoke_acceptance(id, now);
                CommitOutcome::Rejected(code)
            }
        }
    }

    /// Worker side, when it stops waiting without a definite answer from
    /// its operation (not dispatched, dropped unrun, timed out, contended
    /// until the deadline). If that operation did commit before the worker
    /// got here, the commit stands (it happened before the deadline with a
    /// displayable window). Otherwise the token is cancelled and the entry
    /// and its ticket are revoked, so the operation can no longer commit
    /// whenever it runs.
    fn abandon_commit(&mut self, id: &str, attempt: u64, now: Instant) -> bool {
        let committed = attempt != 0
            && self
                .entries
                .get(id)
                .is_some_and(|entry| entry.responded && entry.commit_attempt == attempt);
        if !committed {
            self.revoke_acceptance(id, now);
        }
        committed
    }

    fn admit(
        &mut self,
        proposal: &Proposal,
        session: Option<SessionCookies>,
        generation: u64,
        deadline: Instant,
        config: &HubConfig,
        now: Instant,
    ) -> Result<(), &'static str> {
        let id = proposal.request_id.as_str();
        if self.entries.contains_key(id) || self.tickets.contains_key(id) {
            return Err("DuplicateRequest");
        }
        if session.is_some() && self.tickets.len() >= config.max_tickets {
            return Err("HandoffBusy");
        }
        let pending = || {
            self.entries
                .values()
                .filter(|entry| entry.state == EntryState::Pending)
        };
        if pending().any(|entry| entry.url == proposal.url) {
            return Err("DuplicateRequest");
        }
        if pending().count() >= config.max_pending {
            return Err("HandoffBusy");
        }
        while self.entries.len() >= config.max_entries {
            // Never evict an entry still waiting for its browser answer
            // (including an accepted one the worker has not answered yet).
            let oldest_settled = self
                .entries
                .iter()
                .filter(|(_, entry)| !entry.in_flight())
                .min_by_key(|(_, entry)| entry.inserted)
                .map(|(key, _)| key.clone());
            match oldest_settled {
                Some(key) => {
                    if let Some(entry) = self.entries.remove(&key) {
                        self.retire(key, &entry);
                    }
                }
                None => return Err("HandoffBusy"),
            }
        }
        // A reused ID is a new hand-off: its live entry answers from now on.
        self.retired.retain(|retired| retired.id != id);
        self.entries.insert(
            id.to_owned(),
            Entry {
                url: proposal.url.clone(),
                generation,
                state: EntryState::Pending,
                deadline,
                inserted: now,
                settled_at: None,
                responded: false,
                ticket: if session.is_some() {
                    TicketLink::Held
                } else {
                    TicketLink::None
                },
                commit_attempt: 0,
                commit_waker: None,
                view_accepted: false,
            },
        );
        if let Some(cookies) = session {
            self.tickets.insert(
                id.to_owned(),
                Ticket {
                    cookies,
                    generation,
                    expires: now + config.ticket_ttl,
                    accepted: false,
                    claimed: false,
                },
            );
        }
        Ok(())
    }

    /// The usable ticket for `id` and `url`: accepted by the registered view,
    /// unexpired, bound to exactly `url`. One error code for every miss.
    fn usable_ticket(
        &mut self,
        id: &str,
        url: &Url,
        now: Instant,
    ) -> Result<&mut Ticket, &'static str> {
        let ready = self.ready;
        match self.tickets.get_mut(id) {
            Some(ticket)
                if ticket.accepted
                    && now < ticket.expires
                    && Some(ticket.generation) == ready
                    && ticket.cookies.header_for(url).is_some() =>
            {
                Ok(ticket)
            }
            _ => Err(HANDOFF_AUTHORIZATION_REQUIRED),
        }
    }
}

/// Shared between the pipe workers, the commands and app lifecycle hooks.
pub(crate) struct HandoffHub {
    config: HubConfig,
    /// Shared (`Arc`) with the UI-thread commit operations, which may run
    /// on another thread after the worker stopped waiting for them.
    state: Arc<Mutex<State>>,
    changed: Arc<Condvar>,
    presenter: OnceLock<Box<dyn Presenter>>,
}

/// Result of one [`UiCommitOp`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CommitOutcome {
    /// `accepted: true` committed (entry answered).
    Committed,
    /// Definitively refused; the entry and its ticket were revoked (or the
    /// operation was already cancelled). Carries the diagnostic code.
    Rejected(&'static str),
    /// The hub lock was busy: nothing was checked or changed.
    Contended,
    /// A pending UI operation was dropped before running.
    Dropped,
}

/// Upper bound on commit operations dispatched for one hand-off (contended
/// `try_lock` only); the deadline bounds them as well.
const MAX_COMMIT_ATTEMPTS: u32 = 8;
/// Worker-side pause before re-dispatching after a contended attempt.
const COMMIT_RETRY_PAUSE: Duration = Duration::from_millis(2);

/// The commit operation run by [`Presenter::linearize`] on the UI thread.
/// Owns everything it needs, so it is safe to run after the worker gave up:
/// its token is then cancelled and it commits nothing.
struct UiCommitOp {
    state: Arc<Mutex<State>>,
    changed: Arc<Condvar>,
    settled_ttl: Duration,
    id: String,
    attempt: u64,
    deadline: Instant,
    /// Capacity 1, one send: never blocks the UI thread.
    reply: SyncSender<CommitOutcome>,
}

// The armed hub entry retains a sender for explicit withdrawal, so dropping
// the queued closure alone no longer disconnects the channel. Notify the
// worker without acquiring a hub lock; only the worker revokes the attempt.
struct UiCommitDropWake(Option<SyncSender<CommitOutcome>>);

impl Drop for UiCommitDropWake {
    fn drop(&mut self) {
        if let Some(reply) = self.0.take() {
            let _ = reply.try_send(CommitOutcome::Dropped);
        }
    }
}

impl UiCommitOp {
    fn into_commit(self) -> UiCommit {
        let wake = UiCommitDropWake(Some(self.reply.clone()));
        Box::new(move |displayable| {
            let mut wake = wake;
            wake.0.take();
            self.run(displayable)
        })
    }

    fn run(self, displayable: bool) -> bool {
        let outcome = match self.state.try_lock() {
            Ok(guard) => self.decide(guard, displayable),
            Err(TryLockError::Poisoned(poisoned)) => self.decide(poisoned.into_inner(), displayable),
            Err(TryLockError::WouldBlock) => CommitOutcome::Contended,
        };
        if matches!(outcome, CommitOutcome::Rejected(_)) {
            self.changed.notify_all();
        }
        // The worker may have stopped listening: a failed send is fine.
        let _ = self.reply.try_send(outcome);
        outcome == CommitOutcome::Committed
    }

    fn decide(&self, mut state: MutexGuard<'_, State>, displayable: bool) -> CommitOutcome {
        let now = Instant::now();
        state.purge(now, self.settled_ttl);
        state.linearize_commit(&self.id, self.attempt, self.deadline, displayable, now)
    }
}

impl HandoffHub {
    pub(crate) fn new(config: HubConfig) -> Self {
        Self {
            config,
            state: Arc::new(Mutex::new(State::default())),
            changed: Arc::new(Condvar::new()),
            presenter: OnceLock::new(),
        }
    }

    /// Installs the presenter once (Tauri setup). Later calls are ignored.
    pub(crate) fn attach(&self, presenter: Box<dyn Presenter>) {
        let _ = self.presenter.set(presenter);
        self.changed.notify_all();
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn wait<'a>(&self, guard: MutexGuard<'a, State>, timeout: Duration) -> MutexGuard<'a, State> {
        match self.changed.wait_timeout(guard, timeout) {
            Ok((guard, _)) => guard,
            Err(poisoned) => poisoned.into_inner().0,
        }
    }

    /// `true` while a main view is registered and the hub is open.
    pub(crate) fn is_ready(&self) -> bool {
        let state = self.lock();
        !state.closed && state.ready.is_some() && self.presenter.get().is_some()
    }

    /// Pipe worker entry point. `true` means the browser may cancel its own
    /// download; see the module contract for when that happens.
    pub(crate) fn handle(&self, request: BridgeRequest) -> bool {
        let deadline = Instant::now() + self.config.handler_budget;
        if request.kind == MessageKind::Ping {
            return self.is_ready();
        }
        let mut proposal = match Proposal::from_request(request) {
            Ok(proposal) => proposal,
            Err(code) => {
                diagnostic(code);
                return false;
            }
        };
        let id = proposal.request_id.as_str().to_owned();
        let session = proposal.session.take();

        // A freshly started (`--background`) app may still be loading its
        // view: wait for the registration within the same budget.
        let mut state = self.lock();
        let generation = loop {
            let now = Instant::now();
            state.purge(now, self.config.settled_ttl);
            if state.closed {
                return false;
            }
            if let (Some(generation), Some(_)) = (state.ready, self.presenter.get()) {
                break generation;
            }
            if now >= deadline {
                diagnostic("ViewUnavailable");
                return false;
            }
            state = self.wait(state, deadline - now);
        };
        let admitted = state.admit(
            &proposal,
            session,
            generation,
            deadline,
            &self.config,
            Instant::now(),
        );
        if let Err(code) = admitted {
            diagnostic(code);
            return false;
        }
        // Bound under the admission lock: the event names the registration
        // whose entry it is, whatever page is behind `main` when it arrives.
        proposal.event.registration = generation;
        drop(state);

        let presented = self
            .presenter
            .get()
            .is_some_and(|presenter| presenter.present(&proposal.event));
        drop(proposal);

        let mut state = self.lock();
        if !presented {
            // Also withdraws an acceptance that raced a failed presentation.
            state.revoke_acceptance(&id, Instant::now());
            diagnostic("ViewUnavailable");
            return false;
        }
        loop {
            let now = Instant::now();
            state.purge(now, self.config.settled_ttl);
            let current = state.entries.get(&id).map(|entry| entry.state);
            match current {
                Some(EntryState::Accepted) => break,
                Some(EntryState::Pending) if !state.closed => {
                    state = self.wait(state, deadline.saturating_duration_since(now));
                }
                Some(EntryState::Pending) => {
                    if let Some(entry) = state.entries.get_mut(&id) {
                        entry.settle(EntryState::Declined, now);
                    }
                    state.prune_tickets(now);
                    return false;
                }
                Some(EntryState::Expired) => {
                    diagnostic("HandoffExpired");
                    return false;
                }
                Some(EntryState::Declined) | None => return false,
            }
        }
        drop(state);
        self.commit_acceptance(&id, deadline)
    }

    /// The view accepted `id`; decide the browser answer through one
    /// serialized UI-thread commit operation (module doc, "Commit
    /// linearization"). The worker arms a fresh attempt token under the hub
    /// lock, releases the lock, dispatches the operation without waiting on
    /// the UI thread, then waits for its outcome with a timeout ending at
    /// `deadline` (no hub lock held). The operation takes the single window
    /// sample and checks token, lifecycle, generation, ticket and deadline
    /// in the same critical section in which it commits.
    ///
    /// Anything that went away before the linearization point (shutdown,
    /// view loss or replacement, revoked or expired ticket, hidden or
    /// minimized window, exhausted budget), and any uncertainty (operation
    /// not dispatched, dropped unrun, late, or contended until the end)
    /// declines the entry and drops its ticket: the browser keeps its
    /// download (fail open).
    fn commit_acceptance(&self, id: &str, deadline: Instant) -> bool {
        let Some(presenter) = self.presenter.get() else {
            return self.abandon_commit(id, 0, "ViewUnavailable");
        };
        let mut attempt = 0;
        for round in 0..MAX_COMMIT_ATTEMPTS {
            if round > 0 {
                let left = deadline.saturating_duration_since(Instant::now());
                std::thread::sleep(COMMIT_RETRY_PAUSE.min(left));
            }
            // Created before arming so the armed entry holds the waker: a
            // view withdrawal answers this attempt directly.
            let (reply, outcome) = mpsc::sync_channel(1);
            let armed = {
                let mut state = self.lock();
                let now = Instant::now();
                state.purge(now, self.config.settled_ttl);
                let armed = state.arm_commit(id, now, deadline, reply.clone());
                if armed.is_err() {
                    state.revoke_acceptance(id, now);
                }
                armed
            };
            attempt = match armed {
                Ok(attempt) => attempt,
                Err(code) => {
                    self.changed.notify_all();
                    diagnostic(code);
                    return false;
                }
            };

            let op = UiCommitOp {
                state: Arc::clone(&self.state),
                changed: Arc::clone(&self.changed),
                settled_ttl: self.config.settled_ttl,
                id: id.to_owned(),
                attempt,
                deadline,
                reply,
            };
            if !presenter.linearize(op.into_commit()) {
                return self.abandon_commit(id, attempt, "UiDispatchFailed");
            }
            let wait = deadline.saturating_duration_since(Instant::now());
            match outcome.recv_timeout(wait) {
                Ok(CommitOutcome::Committed) => return true,
                Ok(CommitOutcome::Rejected(code)) => {
                    // Already revoked under the lock, by the operation or
                    // by a view withdrawal (`HandoffWithdrawn`).
                    diagnostic(code);
                    return false;
                }
                Ok(CommitOutcome::Contended) => continue,
                Err(RecvTimeoutError::Timeout) => {
                    return self.abandon_commit(id, attempt, "UiCommitTimeout");
                }
                Ok(CommitOutcome::Dropped) | Err(RecvTimeoutError::Disconnected) => {
                    return self.abandon_commit(id, attempt, "UiCommitDropped");
                }
            }
        }
        self.abandon_commit(id, attempt, "UiCommitContended")
    }

    /// See [`State::abandon_commit`]. Blocking lock: worker thread only.
    fn abandon_commit(&self, id: &str, attempt: u64, code: &'static str) -> bool {
        let mut state = self.lock();
        let committed = state.abandon_commit(id, attempt, Instant::now());
        drop(state);
        if !committed {
            self.changed.notify_all();
            diagnostic(code);
        }
        committed
    }

    /// `bridge_handoff_ready`: the caller's listener for
    /// `bridge://open-add-dialog` is registered. A new registration (page
    /// reload) declines everything delivered to the previous one. Returns
    /// the new registration; the page accepts only events carrying it and
    /// passes it back with every settle (module doc, "Registration binding").
    pub(crate) fn register(&self, caller: &str) -> Result<HandoffRegistration, &'static str> {
        if caller != MAIN_WEBVIEW {
            return Err("Forbidden");
        }
        let mut state = self.lock();
        if state.closed || state.next_generation >= MAX_REGISTRATION {
            return Err(BRIDGE_UNAVAILABLE);
        }
        state.next_generation += 1;
        let generation = state.next_generation;
        state.ready = Some(generation);
        state.decline_pending(Instant::now(), Some(generation));
        drop(state);
        self.changed.notify_all();
        Ok(HandoffRegistration {
            registration: generation,
        })
    }

    /// [`HandoffHub::register`] without the reply (tests).
    #[cfg(test)]
    pub(crate) fn mark_ready(&self, caller: &str) -> Result<(), &'static str> {
        self.register(caller).map(|_| ())
    }

    /// The main webview went away: decline everything still pending.
    pub(crate) fn mark_unready(&self) {
        let mut state = self.lock();
        state.ready = None;
        state.decline_pending(Instant::now(), None);
        drop(state);
        self.changed.notify_all();
    }

    /// `bridge_settle_handoff`: the caller's answer for one delivered
    /// hand-off. `Ok(())` for an acceptance records the view's answer; it is
    /// not yet the browser answer. `accepted: true` is committed only by the
    /// UI-thread commit operation ([`HandoffHub::commit_acceptance`]);
    /// a shutdown, view loss/replacement, hidden or minimized window or
    /// revoked ticket before that still declines it (fail open) and drops
    /// the ticket.
    ///
    /// `accepted: false` for an entry the same current view already accepted
    /// is a withdrawal (the dialog was closed): honoured only until the
    /// browser answer is committed ([`State::withdraw_acceptance`]). Whichever
    /// of the withdrawal and the UI-thread commit takes the hub lock first
    /// decides. After the commit (or for an entry of the current
    /// registration that is already declined, expired or retired) the
    /// decline changes nothing and is confirmed with `Ok(())`, so the view
    /// can close its dialog knowing the browser's disposition is final
    /// ([`State::decline`]). Stale registrations and unknown IDs are refused.
    ///
    /// Unbound (label-only) form, kept for the existing hub suites; the
    /// command uses [`HandoffHub::settle_bound`].
    #[cfg(test)]
    pub(crate) fn settle(
        &self,
        caller: &str,
        request_id: &str,
        accepted: bool,
    ) -> Result<(), &'static str> {
        self.settle_in(caller, None, request_id, accepted)
    }

    /// `bridge_settle_handoff` (candidate-10): the same answer as
    /// [`HandoffHub::settle`], bound to the registration the proposal
    /// arrived with. Refused without mutation (`StaleView`) unless
    /// `registration` is the current registration and, for an existing
    /// entry, that entry's own; `RegistrationRequired` without one. On
    /// success the receipt echoes the exact request and registration:
    /// `recorded` for an acceptance, `final` for a decline (see the module
    /// doc, "Registration binding", for when `final` is given).
    pub(crate) fn settle_bound(
        &self,
        caller: &str,
        registration: Option<u64>,
        request_id: &str,
        accepted: bool,
    ) -> Result<HandoffSettleReceipt, &'static str> {
        if caller != MAIN_WEBVIEW {
            return Err("Forbidden");
        }
        let registration = registration.ok_or("RegistrationRequired")?;
        self.settle_in(caller, Some(registration), request_id, accepted)?;
        Ok(HandoffSettleReceipt {
            request_id: request_id.to_owned(),
            registration,
            disposition: if accepted {
                SettleDisposition::Recorded
            } else {
                SettleDisposition::Final
            },
        })
    }

    /// Shared settle; `bound` is the caller's registration, if it sent one.
    fn settle_in(
        &self,
        caller: &str,
        bound: Option<u64>,
        request_id: &str,
        accepted: bool,
    ) -> Result<(), &'static str> {
        if caller != MAIN_WEBVIEW {
            return Err("Forbidden");
        }
        let id = RequestId::parse(request_id).ok_or("InvalidRequestId")?;
        // Queried before locking: the Tauri getters wait for the main thread,
        // which may itself be waiting for this lock during shutdown. This is
        // only an early refusal; the window can change after this sample, so
        // the authoritative sample is taken again inside the UI-thread commit
        // operation, in the same step that commits (`commit_acceptance`).
        let displayable = accepted
            && self
                .presenter
                .get()
                .is_some_and(|presenter| presenter.can_display());

        let mut state = self.lock();
        let now = Instant::now();
        state.purge(now, self.config.settled_ttl);
        if state.closed {
            return Err(BRIDGE_UNAVAILABLE);
        }
        if let Some(registration) = bound {
            // An earlier (or never issued) registration answers nothing and
            // changes nothing: its in-flight entries were revoked when it
            // was superseded.
            if state.ready != Some(registration) {
                return Err("StaleView");
            }
        }
        if !accepted {
            // A decline (or the close of that exact dialog): see
            // `State::decline`. `Ok(())` is the authoritative confirmation
            // the view waits for before it closes the dialog.
            let (outcome, changed) = match bound {
                Some(registration) => state.decline_bound(id.as_str(), registration, now),
                None => state.decline(id.as_str(), now),
            };
            if changed {
                state.prune_tickets(now);
            }
            drop(state);
            if changed {
                // Wakes a worker still in its acceptance wait; one waiting
                // for its UI-thread operation was woken through its channel.
                self.changed.notify_all();
            }
            return outcome;
        }
        let ready = state.ready;
        let (current, generation) = state
            .entries
            .get(id.as_str())
            .map(|entry| (entry.state, entry.generation))
            .ok_or("UnknownHandoff")?;
        if bound.is_some_and(|registration| registration != generation) {
            // Another registration's hand-off: never accepted or declined
            // from this one.
            return Err("StaleView");
        }
        let entry = state
            .entries
            .get_mut(id.as_str())
            .ok_or("UnknownHandoff")?;
        let outcome = match current {
            EntryState::Pending if Some(entry.generation) != ready => {
                entry.settle(EntryState::Declined, now);
                Err("StaleView")
            }
            EntryState::Pending if !displayable => {
                entry.settle(EntryState::Declined, now);
                Err("ViewUnavailable")
            }
            EntryState::Pending => {
                entry.settle(EntryState::Accepted, now);
                Ok(())
            }
            EntryState::Expired => Err("HandoffExpired"),
            EntryState::Accepted | EntryState::Declined => Err("HandoffSettled"),
        };
        let accepted_now = current == EntryState::Pending
            && state.entries.get(id.as_str()).map(|entry| entry.state) == Some(EntryState::Accepted);
        if accepted_now {
            if let Some(entry) = state.entries.get_mut(id.as_str()) {
                entry.view_accepted = true;
            }
            // Only the correlated acceptance by the same view activates the
            // browser authorization.
            if let Some(ticket) = state.tickets.get_mut(id.as_str()) {
                ticket.accepted = true;
            }
        }
        state.prune_tickets(now);
        drop(state);
        self.changed.notify_all();
        outcome
    }

    /// QA-02 `probe_url` with `handoffRequestId`: a copy of the accepted
    /// hand-off's cookies for exactly `url`. Does not consume the ticket.
    pub(crate) fn session_for_probe(
        &self,
        caller: &str,
        request_id: &str,
        url: &Url,
    ) -> Result<SessionCookies, &'static str> {
        if caller != MAIN_WEBVIEW {
            return Err("Forbidden");
        }
        let id = RequestId::parse(request_id).ok_or(HANDOFF_AUTHORIZATION_REQUIRED)?;
        let mut state = self.lock();
        let now = Instant::now();
        state.purge(now, self.config.settled_ttl);
        if state.closed {
            return Err(BRIDGE_UNAVAILABLE);
        }
        let ticket = state.usable_ticket(id.as_str(), url, now)?;
        Ok(ticket.cookies.clone())
    }

    /// QA-02 `create_download` with `handoffRequestId`: exclusively claims
    /// the accepted hand-off's cookies for exactly `url`. The claim consumes
    /// the ticket on [`SessionClaim::commit`] (one download per hand-off)
    /// and releases it on drop otherwise (failed or cancelled create).
    pub(crate) fn claim_session(
        self: &Arc<Self>,
        caller: &str,
        request_id: &str,
        url: &Url,
    ) -> Result<SessionClaim, &'static str> {
        if caller != MAIN_WEBVIEW {
            return Err("Forbidden");
        }
        let id = RequestId::parse(request_id).ok_or(HANDOFF_AUTHORIZATION_REQUIRED)?;
        let mut state = self.lock();
        let now = Instant::now();
        state.purge(now, self.config.settled_ttl);
        if state.closed {
            return Err(BRIDGE_UNAVAILABLE);
        }
        let ticket = state.usable_ticket(id.as_str(), url, now)?;
        if ticket.claimed {
            return Err("HandoffBusy");
        }
        ticket.claimed = true;
        let cookies = ticket.cookies.clone();
        drop(state);
        Ok(SessionClaim {
            hub: Arc::clone(self),
            request_id: id.as_str().to_owned(),
            cookies,
            committed: false,
        })
    }

    fn finish_claim(&self, request_id: &str, consumed: bool) {
        let mut state = self.lock();
        if consumed {
            // Consumption ends the ticket legitimately; a worker still
            // finishing this hand-off must not read it as a revocation.
            if state.tickets.remove(request_id).is_some() {
                if let Some(entry) = state.entries.get_mut(request_id) {
                    if entry.ticket == TicketLink::Held {
                        entry.ticket = TicketLink::Consumed;
                    }
                }
            }
        } else if let Some(ticket) = state.tickets.get_mut(request_id) {
            ticket.claimed = false;
        }
    }

    #[cfg(test)]
    pub(crate) fn ticket_count(&self) -> usize {
        let mut state = self.lock();
        state.purge(Instant::now(), self.config.settled_ttl);
        state.tickets.len()
    }

    /// App exit: stop admitting and release every waiting worker.
    pub(crate) fn close(&self) {
        let mut state = self.lock();
        state.closed = true;
        state.ready = None;
        state.decline_pending(Instant::now(), None);
        state.tickets.clear();
        drop(state);
        self.changed.notify_all();
    }

    /// Holds the hub lock until the returned guard is dropped (contention
    /// tests for the non-blocking UI-thread commit).
    #[cfg(test)]
    pub(crate) fn hold_lock_for_test(&self) -> impl Sized + '_ {
        self.lock()
    }

    /// Whether `id` was committed `accepted: true` (`None`: unknown entry).
    #[cfg(test)]
    pub(crate) fn answered_for_test(&self, id: &str) -> Option<bool> {
        let state = self.lock();
        state.entries.get(id).map(|entry| entry.responded)
    }

    #[cfg(test)]
    pub(crate) fn entry_count(&self) -> usize {
        let mut state = self.lock();
        state.purge(Instant::now(), self.config.settled_ttl);
        state.entries.len()
    }
}

/// An exclusive claim on one accepted hand-off's browser authorization
/// (see [`HandoffHub::claim_session`]). `Debug` is redacted.
pub(crate) struct SessionClaim {
    hub: Arc<HandoffHub>,
    request_id: String,
    cookies: SessionCookies,
    committed: bool,
}

impl SessionClaim {
    /// The claimed cookies (bound to the hand-off's exact URL).
    pub(crate) fn cookies(&self) -> SessionCookies {
        self.cookies.clone()
    }

    /// The download was created: consume the ticket.
    pub(crate) fn commit(mut self) {
        self.committed = true;
        self.hub.finish_claim(&self.request_id, true);
    }
}

impl Drop for SessionClaim {
    fn drop(&mut self) {
        if !self.committed {
            self.hub.finish_claim(&self.request_id, false);
        }
    }
}

impl std::fmt::Debug for SessionClaim {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SessionClaim { <redacted> }")
    }
}

/// The explicit `handoffRequestId` a command received, with the calling
/// webview's label (the hub accepts only the local `main` webview).
pub(crate) struct HandoffAuthority {
    hub: Result<Arc<HandoffHub>, &'static str>,
    caller: String,
    request_id: String,
}

impl HandoffAuthority {
    pub(crate) fn from_command<R: Runtime>(webview: &tauri::Webview<R>, request_id: String) -> Self {
        Self {
            hub: hub(webview.app_handle()),
            caller: webview.label().to_owned(),
            request_id,
        }
    }

    #[cfg(test)]
    pub(crate) fn for_test(hub: &Arc<HandoffHub>, caller: &str, request_id: &str) -> Self {
        Self {
            hub: Ok(Arc::clone(hub)),
            caller: caller.to_owned(),
            request_id: request_id.to_owned(),
        }
    }

    /// See [`HandoffHub::session_for_probe`]. `url` is compared without its
    /// fragment (never sent).
    pub(crate) fn session_for_probe(&self, url: &Url) -> Result<SessionCookies, &'static str> {
        let hub = self.hub.as_ref().map_err(|code| *code)?;
        hub.session_for_probe(&self.caller, &self.request_id, &without_url_fragment(url))
    }

    /// See [`HandoffHub::claim_session`].
    pub(crate) fn claim(&self, url: &Url) -> Result<SessionClaim, &'static str> {
        let hub = self.hub.as_ref().map_err(|code| *code)?;
        hub.claim_session(&self.caller, &self.request_id, &without_url_fragment(url))
    }
}

fn without_url_fragment(url: &Url) -> Url {
    let mut url = url.clone();
    url.set_fragment(None);
    url
}

fn diagnostic(code: &str) {
    eprintln!("VelocityDM: handoff: {code}");
}

// ---------------------------------------------------------------------------
// App wiring
// ---------------------------------------------------------------------------

/// The running pipe server, kept until app exit.
pub(crate) struct BridgeServerSlot {
    #[cfg(windows)]
    server: Mutex<Option<velocity_nmh::server::PipeServer>>,
}

/// Outcome of binding the production pipe at process start.
pub(crate) enum BridgeStart {
    Running(BridgeServerSlot),
    /// Another process (normally another VelocityDM instance) owns the pipe.
    OwnedElsewhere,
    /// Binding failed for another reason, or the platform has no pipes.
    Unavailable,
}

/// Binds `\\.\pipe\velocitydm-ipc-v1` with the crate's production settings
/// (current-user DACL, local clients only) and routes requests to `hub`.
#[cfg(windows)]
pub(crate) fn start_bridge(hub: &Arc<HandoffHub>) -> BridgeStart {
    use velocity_nmh::server::{Decision, PipeServer};

    let handler_hub = Arc::clone(hub);
    let started = PipeServer::start_production(env!("CARGO_PKG_VERSION"), move |request: BridgeRequest| {
        if handler_hub.handle(request) {
            Decision::Accepted
        } else {
            Decision::Rejected
        }
    });
    match started {
        Ok(server) => BridgeStart::Running(BridgeServerSlot {
            server: Mutex::new(Some(server)),
        }),
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
            diagnostic("pipe_owned_elsewhere");
            BridgeStart::OwnedElsewhere
        }
        Err(_) => {
            diagnostic("pipe_unavailable");
            BridgeStart::Unavailable
        }
    }
}

#[cfg(not(windows))]
pub(crate) fn start_bridge(_hub: &Arc<HandoffHub>) -> BridgeStart {
    BridgeStart::Unavailable
}

/// Setup hook: attach the real presenter and show the main window unless
/// the host started us in the background.
pub(crate) fn attach_main_view<R: Runtime>(app: &AppHandle<R>, launch: LaunchMode) {
    if let Some(hub) = app.try_state::<Arc<HandoffHub>>() {
        hub.attach(Box::new(TauriPresenter::new(app.clone())));
    }
    if !launch.background {
        if let Some(window) = app.get_webview_window(MAIN_WEBVIEW) {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

/// `RunEvent::WindowEvent { Destroyed }` for `main`.
pub(crate) fn main_view_destroyed<R: Runtime>(app: &AppHandle<R>) {
    if let Some(hub) = app.try_state::<Arc<HandoffHub>>() {
        hub.mark_unready();
    }
}

/// `RunEvent::Exit`: release waiting workers, then stop the listener and
/// free the pipe name before the engine shuts down.
pub(crate) fn shutdown_bridge<R: Runtime>(app: &AppHandle<R>) {
    if let Some(hub) = app.try_state::<Arc<HandoffHub>>() {
        hub.close();
    }
    #[cfg(windows)]
    if let Some(slot) = app.try_state::<BridgeServerSlot>() {
        let server = slot
            .server
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(server) = server {
            server.shutdown();
        }
    }
}

pub(super) fn hub<R: Runtime>(app: &AppHandle<R>) -> Result<Arc<HandoffHub>, &'static str> {
    app.try_state::<Arc<HandoffHub>>()
        .map(|state| Arc::clone(state.inner()))
        .ok_or(BRIDGE_UNAVAILABLE)
}
