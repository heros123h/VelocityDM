//! The one local pipe endpoint shared by the host and the desktop app.

use std::fmt;

/// Production pipe from SPEC 3.3. The `\\.\pipe\` prefix always refers to the
/// local machine.
pub const PRODUCTION_PIPE_NAME: &str = r"\\.\pipe\velocitydm-ipc-v1";

/// A local named-pipe path. Outside this crate's tests the only obtainable
/// value is [`PipeName::production`], so neither side can be pointed at an
/// unrelated or remote pipe.
#[derive(Clone, PartialEq, Eq)]
pub struct PipeName(String);

impl PipeName {
    pub fn production() -> Self {
        Self(PRODUCTION_PIPE_NAME.to_owned())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// A fresh local pipe name, unique per process and call, for tests.
    #[cfg(test)]
    pub(crate) fn unique_for_test() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static NEXT: AtomicU64 = AtomicU64::new(0);
        let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or(0);
        Self(format!(
            r"\\.\pipe\velocitydm-ipc-v1-test-{}-{sequence}-{nanos}",
            std::process::id()
        ))
    }
}

impl fmt::Debug for PipeName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("PipeName").field(&self.0).finish()
    }
}
