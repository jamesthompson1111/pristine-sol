//! Observations: harnesses EXPECTED TO FAIL, kept out of the main
//! suite. Each one documents, with a solver-produced counterexample,
//! exactly where the main suite's stated envelope ends. Run with:
//! `cargo kani` (from this directory) — a FAILURE here is the
//! documented result, not a regression.
#![cfg(kani)]

use anchor_lang::prelude::Pubkey;
use pristine_sol::logic::accrue_interest;
use pristine_sol::state::{Loan, LoanStatus, MAX_RATE_BPS, SECONDS_PER_YEAR};

/// OBS-1: with NO bound on the accrual interval, `accrue_interest`'s
/// u128 product (principal * rate_bps * elapsed) can overflow: the
/// multiplications are plain `*`, not checked. Kani's overflow check
/// produces a counterexample (e.g. principal near u64::MAX, rate at
/// the 10_000 bps cap, elapsed on the order of 2^63 seconds).
///
/// Reachability: `elapsed` is the difference of two readings of the
/// Solana clock sysvar, which carries real unix time (~1.7e9 s). An
/// overflowing interval needs a clock reading roughly 2^63 seconds
/// (~292 billion years) from the last accrual touch — not producible
/// by any real cluster. Inside the main suite's 200-year envelope
/// the same product is proven exact (proofs/src/accrual.rs). The EVM
/// side does not have this shape: Solidity computes the product in
/// 256 bits with checked arithmetic.
#[kani::proof]
fn obs_accrue_interest_unbounded_interval_overflows() {
    let mut loan = Loan {
        vault: Pubkey::new_from_array(kani::any()),
        loan_id: kani::any(),
        rank: kani::any(),
        borrower: Pubkey::new_from_array(kani::any()),
        lender: Pubkey::new_from_array(kani::any()),
        holder: Pubkey::new_from_array(kani::any()),
        currency_mint: Pubkey::new_from_array(kani::any()),
        currency_decimals: kani::any(),
        principal: kani::any(),
        rate_bps: kani::any(),
        funded_at: kani::any(),
        unlock_time: kani::any(),
        accrued_interest: kani::any(),
        last_accrual_ts: kani::any(),
        status: LoanStatus::Active,
        pending_ask: kani::any(),
        pending_senior_settled: kani::any(),
        bump: kani::any(),
    };
    let now: i64 = kani::any();
    kani::assume(loan.rate_bps <= MAX_RATE_BPS);
    kani::assume(now > loan.last_accrual_ts);
    // NO elapsed bound, NO principal bound beyond u64 itself.
    let _ = accrue_interest(&mut loan, now);
    assert!(loan.last_accrual_ts == now);
}

/// OBS-2: the FULL-WIDTH form of the main suite's
/// `interest_accrual_exact` (any u64 principal, 200-year envelope,
/// quotient–remainder assertion form). Status: NO VERDICT — this is
/// a documented solver limit, not a failure and not a proof. The
/// identical harness body ran as the main suite's
/// interest_accrual_exact on Dec 31, 2026 (Kani 0.69.0, CBMC 6.11.0,
/// this machine: 1.5 shared CPUs, ~6 GB): ~18 minutes under the
/// default solver without leaving propositional reduction, then
/// ~16 minutes under kissat still solving, both runs stopped without
/// a verdict and without a counterexample. The scoped form
/// (principal <= 2^50, elapsed <= 100 years) is proven in the main
/// suite. Cash's P5a — the same property on the EVM side — holds the
/// same status there (Halmos solver timeout, no counterexample).
#[kani::proof]
fn obs_interest_accrual_exact_full_width() {
    let principal: u64 = kani::any();
    let rate_bps: u32 = kani::any();
    let accrued: u128 = kani::any();
    let last: i64 = kani::any();
    let now: i64 = kani::any();
    kani::assume(rate_bps <= MAX_RATE_BPS);
    kani::assume(accrued <= u128::MAX / 2);
    kani::assume(last >= 0);
    kani::assume(now > last);
    kani::assume(now - last <= 200 * SECONDS_PER_YEAR);
    let mut loan = Loan {
        vault: Pubkey::new_from_array([1u8; 32]),
        loan_id: 0,
        rank: 0,
        borrower: Pubkey::new_from_array([2u8; 32]),
        lender: Pubkey::new_from_array([9u8; 32]),
        holder: Pubkey::new_from_array([9u8; 32]),
        currency_mint: Pubkey::new_from_array([3u8; 32]),
        currency_decimals: 6,
        principal,
        rate_bps,
        funded_at: 0,
        unlock_time: 0,
        accrued_interest: accrued,
        last_accrual_ts: last,
        status: LoanStatus::Active,
        pending_ask: 0,
        pending_senior_settled: false,
        bump: 255,
    };
    let res = accrue_interest(&mut loan, now);
    assert!(res.is_ok());
    let elapsed = (now - last) as u128;
    let denom: u128 = 10_000 * SECONDS_PER_YEAR as u128;
    let num = principal as u128 * rate_bps as u128 * elapsed;
    let added = loan.accrued_interest - accrued;
    if principal == 0 || rate_bps == 0 || num == 0 {
        assert!(added == 0);
    } else {
        assert!(added >= 1);
        assert!((added - 1) * denom < num);
        assert!(added * denom >= num);
    }
}
