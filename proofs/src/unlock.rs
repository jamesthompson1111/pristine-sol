//! Unlock-time arithmetic — the provable core of Cash's P2
//! (`check_SurrenderRevertsBeforeLockout`). On Sol, surrender is
//! refused before the claim's own unlock by a one-line handler guard
//! (`now >= loan.unlock_time`, in `surrender_claim` — by construction,
//! see REPORT.md). What Kani proves here is the arithmetic the guard
//! relies on, over the program's own `compute_unlock_time` (the exact
//! function `fund_offer` calls): the unlock is EXACTLY funding time +
//! lockout years * SECONDS_PER_YEAR, never earlier, and an
//! unrepresentable unlock is an error — never a wrapped timestamp a
//! surrender could slip through.

use pristine_sol::logic::compute_unlock_time;
use pristine_sol::state::{MAX_LOCKOUT_YEARS, SECONDS_PER_YEAR};

/// Under the protocol's own caps (posting enforces
/// lockout_years <= 100; funding times are real unix timestamps), the
/// unlock is exact and never precedes funding.
#[kani::proof]
fn unlock_time_exact_under_caps() {
    let funded_at: i64 = kani::any();
    let years: u32 = kani::any();
    kani::assume(funded_at >= 0);
    kani::assume(funded_at <= 4_102_444_800); // 2100-01-01
    kani::assume(years <= MAX_LOCKOUT_YEARS);
    let unlock = compute_unlock_time(funded_at, years);
    assert!(unlock.is_ok());
    let unlock = unlock.unwrap();
    assert!(unlock as i128 == funded_at as i128 + years as i128 * SECONDS_PER_YEAR as i128);
    assert!(unlock >= funded_at);
    if years == 0 {
        assert!(unlock == funded_at);
    }
}

/// For ANY inputs whatsoever, a successful result is the exact sum —
/// checked arithmetic errors instead of wrapping.
#[kani::proof]
fn unlock_time_never_wraps() {
    let funded_at: i64 = kani::any();
    let years: u32 = kani::any();
    if let Ok(unlock) = compute_unlock_time(funded_at, years) {
        assert!(
            unlock as i128 == funded_at as i128 + years as i128 * SECONDS_PER_YEAR as i128
        );
    }
}
