//! Token-bucket speed limiter (DL-05, SPEC §3.2 item 4).
//!
//! One [`RateLimiter`] exists app-wide (global limit) and one per running
//! download (per-task limit). A worker calls [`RateLimiter::acquire`] for every
//! received chunk, on the task limiter first and then on the global one.
//!
//! Model: a virtual-scheduling bucket. Each reservation of `n` bytes advances
//! the bucket's "theoretical arrival time" by `n / rate`; the caller may
//! proceed once that time is at most [`BURST`] in the future. Concurrent
//! workers therefore queue behind each other and the long-run throughput of
//! all of them together never exceeds the configured rate. Waiting happens in
//! slices of at most [`QUANTUM`] (25 ms), re-checking cancellation and limit
//! changes between slices, so a pause or a raised limit takes effect within
//! one quantum even at very low limits.
//!
//! `0` means unlimited. No lock is held across an `.await`.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::cancel::CancelToken;

/// Longest single sleep slice (SPEC: quota every 25 ms).
pub const QUANTUM: Duration = Duration::from_millis(25);
/// Credit a quiet bucket may accumulate.
const BURST: Duration = Duration::from_millis(50);

#[derive(Debug, Default)]
pub struct RateLimiter {
    bytes_per_sec: AtomicU64,
    generation: AtomicU64,
    arrival: Mutex<Option<Instant>>,
}

impl RateLimiter {
    pub fn new(bytes_per_sec: u64) -> Self {
        let limiter = Self::default();
        limiter.bytes_per_sec.store(bytes_per_sec, Ordering::SeqCst);
        limiter
    }

    /// Current limit in bytes per second (`0` = unlimited).
    pub fn limit(&self) -> u64 {
        self.bytes_per_sec.load(Ordering::SeqCst)
    }

    /// Changes the limit; waiters re-plan within one quantum.
    pub fn set_limit(&self, bytes_per_sec: u64) {
        self.bytes_per_sec.store(bytes_per_sec, Ordering::SeqCst);
        *self.arrival.lock().unwrap_or_else(PoisonError::into_inner) = None;
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    /// Reserves `bytes`; returns the instant to wait for (if any) and the
    /// limit generation it was computed under.
    fn reserve(&self, bytes: u64) -> Option<(Instant, u64)> {
        let rate = self.limit();
        if rate == 0 || bytes == 0 {
            return None;
        }
        let generation = self.generation.load(Ordering::SeqCst);
        let now = Instant::now();
        let cost = Duration::from_secs_f64(bytes as f64 / rate as f64);
        let mut arrival = self.arrival.lock().unwrap_or_else(PoisonError::into_inner);
        let start = match *arrival {
            Some(at) if at > now => at,
            _ => now,
        };
        let next = start + cost;
        *arrival = Some(next);
        let release = next.checked_sub(BURST).unwrap_or(now);
        (release > now).then_some((release, generation))
    }

    /// Waits until `bytes` fit the limit. Returns `false` if `cancel` fired.
    pub async fn acquire(&self, bytes: u64, cancel: &CancelToken) -> bool {
        let Some((release, generation)) = self.reserve(bytes) else {
            return !cancel.is_cancelled();
        };
        loop {
            if self.generation.load(Ordering::SeqCst) != generation {
                // The limit changed while waiting: the old plan no longer applies.
                return !cancel.is_cancelled();
            }
            let now = Instant::now();
            if now >= release {
                return !cancel.is_cancelled();
            }
            if !cancel.sleep((release - now).min(QUANTUM)).await {
                return false;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unlimited_never_waits() {
        let limiter = RateLimiter::new(0);
        let token = CancelToken::new();
        let started = Instant::now();
        for _ in 0..1000 {
            assert!(tauri::async_runtime::block_on(limiter.acquire(1 << 20, &token)));
        }
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn limit_bounds_long_run_throughput() {
        // 2 MiB at 4 MiB/s must take about 0.5 s (minus the 50 ms burst).
        let limiter = RateLimiter::new(4 << 20);
        let token = CancelToken::new();
        let started = Instant::now();
        for _ in 0..32 {
            assert!(tauri::async_runtime::block_on(limiter.acquire(64 << 10, &token)));
        }
        let elapsed = started.elapsed();
        assert!(elapsed >= Duration::from_millis(400), "too fast: {elapsed:?}");
        assert!(elapsed < Duration::from_secs(3), "too slow: {elapsed:?}");
    }

    #[test]
    fn raising_the_limit_releases_waiters() {
        let limiter = std::sync::Arc::new(RateLimiter::new(1024));
        let token = std::sync::Arc::new(CancelToken::new());
        // Reserve a large debt first.
        assert!(tauri::async_runtime::block_on(limiter.acquire(1024, &token)));
        let (l, t) = (limiter.clone(), token.clone());
        let handle =
            tauri::async_runtime::spawn(async move { l.acquire(1 << 20, &t).await });
        std::thread::sleep(Duration::from_millis(60));
        let started = Instant::now();
        limiter.set_limit(0);
        assert!(tauri::async_runtime::block_on(handle).expect("join"));
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
