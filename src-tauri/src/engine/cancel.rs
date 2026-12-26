//! Cooperative cancellation for engine tasks (Milestone A).
//!
//! A [`CancelToken`] is shared by one download run: the driver, every segment
//! worker and the rate limiter sleeps. The first recorded reason wins and is
//! never overwritten, so the driver can tell a user pause from an internal
//! fault or an app shutdown after every worker has stopped.
//!
//! [`CancelToken::run`] races any future against the token. A cancelled
//! future is dropped at its current `.await` point; engine code only awaits
//! network I/O and sleeps, and every positional write plus the matching
//! progress update happen synchronously between awaits, so dropping a worker
//! future never leaves a write half-recorded.

use std::future::Future;
use std::pin::pin;
use std::sync::atomic::{AtomicU8, Ordering};
use std::task::Poll;
use std::time::Duration;

use tokio::sync::Notify;

/// Why a download run was asked to stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelReason {
    /// User pause: flush progress and persist `paused`.
    Pause,
    /// User delete: stop without further persistence.
    Delete,
    /// App exit: flush progress, persist `paused` for resumable jobs.
    Shutdown,
    /// A worker hit a fatal error; the job records the failure itself.
    Fault,
    /// Simulated process kill (tests): stop with no final writes at all, so
    /// only the periodic flushes survive, exactly like a killed process.
    Abandon,
}

impl CancelReason {
    fn code(self) -> u8 {
        match self {
            Self::Pause => 1,
            Self::Delete => 2,
            Self::Shutdown => 3,
            Self::Fault => 4,
            Self::Abandon => 5,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::Pause),
            2 => Some(Self::Delete),
            3 => Some(Self::Shutdown),
            4 => Some(Self::Fault),
            5 => Some(Self::Abandon),
            _ => None,
        }
    }
}

/// Shared, first-reason-wins cancellation flag with async wake-up.
#[derive(Debug, Default)]
pub struct CancelToken {
    state: AtomicU8,
    notify: Notify,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records `reason` unless another reason was recorded first, and wakes
    /// every waiter. Returns `true` if this call recorded the reason.
    pub fn cancel(&self, reason: CancelReason) -> bool {
        let won = self
            .state
            .compare_exchange(0, reason.code(), Ordering::SeqCst, Ordering::SeqCst)
            .is_ok();
        self.notify.notify_waiters();
        won
    }

    pub fn reason(&self) -> Option<CancelReason> {
        CancelReason::from_code(self.state.load(Ordering::SeqCst))
    }

    pub fn is_cancelled(&self) -> bool {
        self.state.load(Ordering::SeqCst) != 0
    }

    /// Runs `fut` until it completes (`Some`) or the token is cancelled
    /// (`None`, the future is dropped).
    pub async fn run<F: Future>(&self, fut: F) -> Option<F::Output> {
        let mut fut = pin!(fut);
        // Created before the flag is checked: `notify_waiters` wakes every
        // `Notified` that exists, even if it has not been polled yet.
        let mut notified = pin!(self.notify.notified());
        std::future::poll_fn(|cx| {
            if self.is_cancelled() {
                return Poll::Ready(None);
            }
            if let Poll::Ready(value) = fut.as_mut().poll(cx) {
                return Poll::Ready(Some(value));
            }
            if notified.as_mut().poll(cx).is_ready() {
                return Poll::Ready(None);
            }
            Poll::Pending
        })
        .await
    }

    /// Sleeps for `duration`; `false` if cancelled first.
    pub async fn sleep(&self, duration: Duration) -> bool {
        self.run(tokio::time::sleep(duration)).await.is_some()
    }
}

/// One-shot completion signal with any number of async waiters.
#[derive(Debug, Default)]
pub struct DoneSignal {
    done: std::sync::atomic::AtomicBool,
    notify: Notify,
}

impl DoneSignal {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn signal(&self) {
        self.done.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_done(&self) -> bool {
        self.done.load(Ordering::SeqCst)
    }

    pub async fn wait(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_done() {
                return;
            }
            notified.await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_reason_wins_and_wakes_runner() {
        let token = std::sync::Arc::new(CancelToken::new());
        assert_eq!(token.reason(), None);
        let waiter = token.clone();
        let handle = tauri::async_runtime::spawn(async move {
            waiter.run(tokio::time::sleep(Duration::from_secs(30))).await
        });
        std::thread::sleep(Duration::from_millis(50));
        assert!(token.cancel(CancelReason::Pause));
        assert!(!token.cancel(CancelReason::Delete));
        assert_eq!(token.reason(), Some(CancelReason::Pause));
        let outcome = tauri::async_runtime::block_on(handle).expect("join");
        assert!(outcome.is_none(), "cancelled future must be dropped");
    }

    #[test]
    fn done_signal_releases_late_and_early_waiters() {
        let signal = std::sync::Arc::new(DoneSignal::new());
        let early = signal.clone();
        let handle = tauri::async_runtime::spawn(async move { early.wait().await });
        std::thread::sleep(Duration::from_millis(20));
        signal.signal();
        tauri::async_runtime::block_on(handle).expect("join");
        tauri::async_runtime::block_on(signal.wait());
    }
}
