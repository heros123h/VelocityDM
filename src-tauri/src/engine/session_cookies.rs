//! Browser session cookies for one explicitly authorized hand-off (QA-02).
//!
//! A [`SessionCookies`] is the already validated `Cookie` request-header value
//! the user's browser handed over for exactly one download URL. It is built
//! only by the hand-off hub (`ipc::handoff`) from cookies that the browser
//! scoped to that URL, and it is a memory-only capability:
//!
//! * bound to one immutable target URL (scheme, host, port, path and query;
//!   the fragment is never part of a request). [`SessionCookies::header_for`]
//!   yields the header only for exactly that target, so callers cannot attach
//!   it to another origin, another path or a redirect target;
//! * the header value is marked sensitive (`HeaderValue::set_sensitive`), so
//!   HTTP-stack debug output shows `Sensitive` instead of the value;
//! * no `Serialize`, and `Debug` is redacted: it never reaches JS, SQLite,
//!   error codes, diagnostics, the disk or process arguments.
//!
//! The engine attaches it per request (never as a client default header) on a
//! policy client that follows no redirects, so a `3xx` answer is a rejection
//! and the cookies are never forwarded anywhere else.

use std::fmt;

use reqwest::header::HeaderValue;
use reqwest::Url;

#[derive(Clone)]
pub struct SessionCookies {
    target: Url,
    header: HeaderValue,
}

impl SessionCookies {
    /// `target` must already have passed the download URL policy; its
    /// fragment is dropped. The header value is marked sensitive.
    pub fn new(mut target: Url, mut header: HeaderValue) -> Self {
        target.set_fragment(None);
        header.set_sensitive(true);
        Self { target, header }
    }

    /// The exact URL these cookies were authorized for.
    pub fn target(&self) -> &Url {
        &self.target
    }

    /// The (sensitive) `Cookie` header value, only when `url` is exactly the
    /// bound target. URL credentials never match.
    pub fn header_for(&self, url: &Url) -> Option<HeaderValue> {
        same_target(url, &self.target).then(|| self.header.clone())
    }
}

/// Scheme, host, effective port, path and query must all be identical; the
/// fragment is ignored (never sent). Userinfo on either side never matches.
fn same_target(url: &Url, target: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && target.username().is_empty()
        && target.password().is_none()
        && url.scheme() == target.scheme()
        && url.host_str().is_some()
        && url.host_str() == target.host_str()
        && url.port_or_known_default() == target.port_or_known_default()
        && url.path() == target.path()
        && url.query() == target.query()
}

impl fmt::Debug for SessionCookies {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SessionCookies { <redacted> }")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cookies(url: &str) -> SessionCookies {
        SessionCookies::new(
            Url::parse(url).unwrap(),
            HeaderValue::from_static("sid=secret-value-1"),
        )
    }

    #[test]
    fn session_cookies_bind_to_the_exact_target_only() {
        let session = cookies("https://dl.example.test:8443/files/a.zip?sig=1#frag");
        let exact = Url::parse("https://dl.example.test:8443/files/a.zip?sig=1").unwrap();
        let header = session.header_for(&exact).expect("exact target");
        assert!(header.is_sensitive(), "the header value is marked sensitive");
        assert!(session
            .header_for(&Url::parse("https://dl.example.test:8443/files/a.zip?sig=1#other").unwrap())
            .is_some());
        for other in [
            "http://dl.example.test:8443/files/a.zip?sig=1",
            "https://dl.example.test/files/a.zip?sig=1",
            "https://dl.example.test:8444/files/a.zip?sig=1",
            "https://cdn.example.test:8443/files/a.zip?sig=1",
            "https://example.test:8443/files/a.zip?sig=1",
            "https://dl.example.test:8443/files/b.zip?sig=1",
            "https://dl.example.test:8443/files/a.zip",
            "https://dl.example.test:8443/files/a.zip?sig=2",
            "https://u:p@dl.example.test:8443/files/a.zip?sig=1",
        ] {
            assert!(session.header_for(&Url::parse(other).unwrap()).is_none(), "{other}");
        }
    }

    #[test]
    fn session_cookies_debug_is_redacted() {
        let session = cookies("https://dl.example.test/a.zip");
        let text = format!("{session:?}");
        assert!(!text.contains("secret-value-1") && !text.contains("sid"), "{text}");
        let header = session
            .header_for(&Url::parse("https://dl.example.test/a.zip").unwrap())
            .unwrap();
        assert!(!format!("{header:?}").contains("secret-value-1"));
    }
}
