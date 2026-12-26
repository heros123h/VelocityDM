//! Start-slot accounting for a single queue.

/// Returns how many additional jobs may be reserved at the current counts.
/// A `max_concurrent` of zero disables new starts.
///
/// Count each admitted job once. `reserved` counts jobs with a claimed start
/// slot that are still pending. When a job becomes active, move it from
/// `reserved` to `active`. Release its reservation if the start is abandoned.
/// The caller owns the counters and must serialize the decision and any new
/// reservations to prevent concurrent callers from claiming the same slots.
pub fn remaining_start_slots(max_concurrent: usize, active: usize, reserved: usize) -> usize {
    max_concurrent
        .saturating_sub(active)
        .saturating_sub(reserved)
}

#[cfg(test)]
mod tests {
    use super::remaining_start_slots;

    #[test]
    fn queue01_zero_limit_disables_starts() {
        assert_eq!(remaining_start_slots(0, 0, 0), 0);
        assert_eq!(remaining_start_slots(0, 1, 1), 0);
    }

    #[test]
    fn queue01_exact_limit_includes_reservations() {
        assert_eq!(remaining_start_slots(4, 3, 1), 0);
        assert_eq!(remaining_start_slots(4, 4, 0), 0);
    }

    #[test]
    fn queue01_over_limit_leaves_zero_slots() {
        assert_eq!(remaining_start_slots(4, 3, 2), 0);
        assert_eq!(remaining_start_slots(4, 5, 0), 0);
    }

    #[test]
    fn queue01_overflow_in_combined_counts_leaves_zero_slots() {
        assert_eq!(remaining_start_slots(usize::MAX, usize::MAX - 1, 3), 0);
    }

    #[test]
    fn queue01_available_slots_account_for_active_and_reserved_jobs() {
        assert_eq!(remaining_start_slots(5, 0, 0), 5);
        assert_eq!(remaining_start_slots(5, 2, 1), 2);
        assert_eq!(remaining_start_slots(5, 3, 0), 2);
    }
}
