//! Wall-clock sleep/wake detection for iroh endpoints.
//!
//! `netwatch-0.19.3` only polls `Instant::now()` every 15 seconds; on Linux
//! (`CLOCK_MONOTONIC`) and macOS (`mach_absolute_time`), `Instant` freezes
//! during system suspend so sleep/wake transitions are missed completely.
//! Comparing `SystemTime` against `Instant` catches both suspended monotonic
//! clocks and platforms where monotonic time keeps advancing (such as Windows
//! S3), and triggers `endpoint.network_change().await` on wake.

use std::time::{Duration, Instant, SystemTime};

use iroh::Endpoint;

/// How often the watcher compares wall-clock and monotonic elapsed time.
pub const POLL_INTERVAL: Duration = Duration::from_secs(5);
/// Minimum jump beyond the poll interval treated as a system suspend/resume.
pub const JUMP_THRESHOLD: Duration = Duration::from_secs(15);

/// Returns `true` when elapsed wall-clock time indicates the host likely slept.
///
/// A backward wall-clock jump (`None`) is ignored rather than treated as sleep.
pub fn detect_sleep_jump(
    wall_elapsed: Option<Duration>,
    mono_elapsed: Duration,
    poll_interval: Duration,
    threshold: Duration,
) -> bool {
    let Some(wall) = wall_elapsed else {
        return false;
    };
    wall.saturating_sub(mono_elapsed) >= threshold
        || wall >= poll_interval.saturating_add(threshold)
}

/// Watches for wall-clock jumps indicative of system sleep/wake and notifies
/// the endpoint to refresh its network state.
pub async fn watch_sleep(endpoint: Endpoint, reprobe: Option<tokio::sync::watch::Sender<u64>>) {
    let mut last_wall = SystemTime::now();
    let mut last_mono = Instant::now();
    loop {
        tokio::select! {
            _ = endpoint.closed() => return,
            _ = tokio::time::sleep(POLL_INTERVAL) => {}
        }
        let now_wall = SystemTime::now();
        let now_mono = Instant::now();
        let wall_elapsed = now_wall.duration_since(last_wall).ok();
        let mono_elapsed = now_mono.saturating_duration_since(last_mono);
        last_wall = now_wall;
        last_mono = now_mono;
        if detect_sleep_jump(wall_elapsed, mono_elapsed, POLL_INTERVAL, JUMP_THRESHOLD) {
            if let Ok(dns) = endpoint.dns_resolver() {
                dns.reset();
            }
            endpoint.network_change().await;
            if let Some(ref tx) = reprobe {
                tx.send_modify(|v| *v = v.wrapping_add(1));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_tick_does_not_trigger() {
        assert!(!detect_sleep_jump(
            Some(Duration::from_secs(5)),
            Duration::from_secs(5),
            POLL_INTERVAL,
            JUMP_THRESHOLD,
        ));
    }

    #[test]
    fn backward_wall_clock_does_not_trigger() {
        assert!(!detect_sleep_jump(
            None,
            Duration::from_secs(5),
            POLL_INTERVAL,
            JUMP_THRESHOLD,
        ));
    }

    #[test]
    fn suspended_monotonic_clock_triggers() {
        assert!(detect_sleep_jump(
            Some(Duration::from_secs(30)),
            Duration::from_secs(5),
            POLL_INTERVAL,
            JUMP_THRESHOLD,
        ));
    }

    #[test]
    fn advancing_monotonic_clock_on_windows_s3_triggers() {
        assert!(detect_sleep_jump(
            Some(Duration::from_secs(25)),
            Duration::from_secs(25),
            POLL_INTERVAL,
            JUMP_THRESHOLD,
        ));
    }

    #[test]
    fn small_ntp_jitter_does_not_trigger() {
        assert!(!detect_sleep_jump(
            Some(Duration::from_secs(8)),
            Duration::from_secs(5),
            POLL_INTERVAL,
            JUMP_THRESHOLD,
        ));
    }
}
