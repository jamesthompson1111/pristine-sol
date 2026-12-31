//! Adapter quote exactness. The waterfall's payment arithmetic runs
//! on two quote functions; these harnesses pin both to their exact
//! mathematical values (ceiling for SOL cost, floor for units bought)
//! whenever they return at all — and confirm that when the true value
//! exceeds u64 they ERROR rather than wrap (an error aborts the
//! instruction on-chain: a safe failure, never a mispriced leg).
//!
//! Bounds: decimals <= 18 (every real SPL mint; the program's own
//! checked power errors beyond 38 regardless), rate at or below the
//! operator cap MAX_ADAPTER_RATE_MICRO enforced by `set_rate`.

use crate::common::ceil_expected;
use pristine_sol::logic::{quote_sol_for_units, quote_units_for_sol};
use pristine_sol::state::MAX_ADAPTER_RATE_MICRO;

fn denom(decimals: u8) -> u128 {
    10u128.pow(decimals as u32) * 1_000_000
}

#[kani::proof]
fn quote_sol_cost_exact_or_errors() {
    let amount: u64 = kani::any();
    let decimals: u8 = kani::any();
    let rate: u64 = kani::any();
    kani::assume(decimals <= 18);
    kani::assume(rate > 0 && rate <= MAX_ADAPTER_RATE_MICRO);
    let exact = ceil_expected(amount as u128 * rate as u128, denom(decimals));
    match quote_sol_for_units(amount, decimals, rate) {
        Ok(v) => assert!(v as u128 == exact),
        Err(_) => assert!(exact > u64::MAX as u128),
    }
}

#[kani::proof]
fn quote_units_exact_or_errors() {
    let lamports: u64 = kani::any();
    let decimals: u8 = kani::any();
    let rate: u64 = kani::any();
    kani::assume(decimals <= 18);
    kani::assume(rate > 0 && rate <= MAX_ADAPTER_RATE_MICRO);
    // floor(lamports * 10^dec * 1e6 / rate), formulated directly
    let exact = (lamports as u128 * 10u128.pow(decimals as u32) * 1_000_000u128) / rate as u128;
    match quote_units_for_sol(lamports, decimals, rate) {
        Ok(v) => assert!(v as u128 == exact),
        Err(_) => assert!(exact > u64::MAX as u128),
    }
}

/// A zero rate is always an error (RateNotSet), never a free leg.
#[kani::proof]
fn quote_zero_rate_always_errors() {
    let amount: u64 = kani::any();
    let decimals: u8 = kani::any();
    assert!(quote_sol_for_units(amount, decimals, 0).is_err());
    assert!(quote_units_for_sol(amount, decimals, 0).is_err());
}
