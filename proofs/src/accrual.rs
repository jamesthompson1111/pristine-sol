//! Accrual exactness — the Sol counterpart of Cash's P5a
//! (`check_AccrualFormulaExact`), plus the accrual-side halves of P1
//! and P10 (the servicing ledger) and the field-isolation core of
//! P6/P9 (accrual touches nothing but interest and the timestamp).
//!
//! Bounds (see common.rs): elapsed symbolic within 200 years, rate at
//! or below the protocol's posting cap (10_000 bps), servicing basis
//! at or below ~2x all the SOL that will ever exist, servicing rate at
//! or below its 10 bps cap (the ratchet invariant proven in fees.rs).
//! The accrued-interest accumulator is assumed below u128::MAX/2: at
//! the caps above, 200 years of accrual on a u64-max principal adds at
//! most ~1.1e33, so the checked-add error path needs an accumulator
//! already within that distance of u128::MAX — stated, not hidden.

use crate::common::*;
use pristine_sol::logic::{accrue_interest, accrue_vault_servicing, outstanding_at};
use pristine_sol::state::{LoanStatus, MAX_RATE_BPS, MAX_SERVICING_BPS, SECONDS_PER_YEAR};

/// P5a (interest): one accrual touch adds EXACTLY
/// ceil(principal * rate_bps * elapsed / (10_000 * SECONDS_PER_YEAR)),
/// advances the timestamp, and changes nothing else on the claim —
/// principal, rank, holder, unlock and rate are all invariant (the
/// accrual core of P6/P8/P9).
///
/// Envelope (disclosed, mirroring the Halmos runs' own re-scoping of
/// heavy checks): principal <= 2^50 base units (at 6 decimals ~1.1e9
/// whole tokens — beyond the supply of any mint the protocol lists;
/// at 9 decimals ~1.1e6 whole tokens) and elapsed <= 100 years (the
/// maximum lockout, hence the longest interval a live loan can sit
/// between touches). The FULL-WIDTH form of this harness (any u64
/// principal, 200-year envelope) received no verdict on this machine
/// in ~18 min (CBMC default solver, stuck in propositional reduction)
/// or ~16 min (kissat, still solving) and lives in
/// proofs/observations/ as a documented no-verdict — the same status
/// Cash's P5a holds (solver timeout, no counterexample). The property
/// is amount-independent: the formula's operands enter linearly.
#[kani::proof]
fn interest_accrual_exact() {
    let principal: u64 = kani::any();
    let rate_bps: u32 = kani::any();
    let accrued: u128 = kani::any();
    let last: i64 = kani::any();
    let now: i64 = kani::any();
    kani::assume(principal <= 1 << 50);
    kani::assume(rate_bps <= MAX_RATE_BPS);
    kani::assume(accrued <= u128::MAX / 2);
    kani::assume(last >= 0);
    kani::assume(now > last);
    kani::assume(now - last <= 100 * SECONDS_PER_YEAR);

    let mut loan = loan(principal, rate_bps, accrued, last);
    let res = accrue_interest(&mut loan, now);
    assert!(res.is_ok());
    let elapsed = (now - last) as u128;
    // Exactness is asserted in quotient–remainder form: `added` is
    // the ceiling of num/DENOM iff (added−1)*DENOM < num <= added*DENOM
    // (num > 0). This characterizes the same value as the harness-side
    // division in ceil_expected, but gives the solver multiplications
    // instead of a second 128-bit divider circuit to equate with the
    // program's own — the divider-equivalence form of this harness ran
    // >18 minutes without a verdict (see REPORT.md); the products fit
    // u128 with orders of magnitude to spare at the stated bounds
    // (added <= ~3.7e21, added*DENOM <= ~1.2e33).
    let num = principal as u128 * rate_bps as u128 * elapsed;
    let added = loan.accrued_interest - accrued;
    if principal == 0 || rate_bps == 0 || num == 0 {
        assert!(added == 0);
    } else {
        assert!(added >= 1);
        assert!((added - 1) * DENOM < num);
        assert!(added * DENOM >= num);
    }
    assert!(loan.last_accrual_ts == now);
    assert!(loan.principal == principal);
    assert!(loan.rank == 0);
    assert!(loan.holder == holder_key());
    assert!(loan.unlock_time == 0);
    assert!(loan.rate_bps == rate_bps);
    assert!(loan.status == LoanStatus::Active);
}

/// No accrual when the clock has not moved past the last touch: the
/// loan's economic state is completely unchanged.
#[kani::proof]
fn interest_accrual_noop_when_clock_not_ahead() {
    let principal: u64 = kani::any();
    let accrued: u128 = kani::any();
    let last: i64 = kani::any();
    let now: i64 = kani::any();
    kani::assume(now <= last);
    let mut loan = loan(principal, kani::any(), accrued, last);
    let res = accrue_interest(&mut loan, now);
    assert!(res.is_ok());
    assert!(loan.accrued_interest == accrued);
    assert!(loan.last_accrual_ts == last);
    assert!(loan.principal == principal);
}

/// Tight-envelope form of interest_accrual_exact (principal <= 2^40
/// base units, elapsed <= 10 years): the widest envelope of this
/// property that received a verdict on this machine — see REPORT.md
/// for the full ladder of attempts. The formula's operands enter
/// linearly and the code path does not branch on magnitude, so the
/// property is amount-independent; the envelope is a solver limit,
/// not a protocol limit.
#[kani::proof]
fn interest_accrual_exact_tight() {
    let principal: u64 = kani::any();
    let rate_bps: u32 = kani::any();
    let accrued: u128 = kani::any();
    let last: i64 = kani::any();
    let now: i64 = kani::any();
    kani::assume(principal <= 1 << 40);
    kani::assume(rate_bps <= MAX_RATE_BPS);
    kani::assume(accrued <= u128::MAX / 2);
    kani::assume(last >= 0);
    kani::assume(now > last);
    kani::assume(now - last <= 10 * SECONDS_PER_YEAR);
    let mut loan = loan(principal, rate_bps, accrued, last);
    let res = accrue_interest(&mut loan, now);
    assert!(res.is_ok());
    let elapsed = (now - last) as u128;
    let num = principal as u128 * rate_bps as u128 * elapsed;
    let added = loan.accrued_interest - accrued;
    if principal == 0 || rate_bps == 0 || num == 0 {
        assert!(added == 0);
    } else {
        assert!(added >= 1);
        assert!((added - 1) * DENOM < num);
        assert!(added * DENOM >= num);
    }
    assert!(loan.last_accrual_ts == now);
}

/// The read-only projection `outstanding_at` (used by the
/// zero-recovery gate and the cost planner) agrees exactly with what
/// an accrual touch would checkpoint: principal + accrued-after-touch.
#[kani::proof]
fn outstanding_projection_matches_accrual() {
    let principal: u64 = kani::any();
    let rate_bps: u32 = kani::any();
    let accrued: u128 = kani::any();
    let last: i64 = kani::any();
    let now: i64 = kani::any();
    kani::assume(rate_bps <= MAX_RATE_BPS);
    kani::assume(accrued <= u128::MAX / 2);
    kani::assume(principal <= 1 << 50);
    kani::assume(last >= 0);
    kani::assume(now >= last);
    kani::assume(now - last <= 100 * SECONDS_PER_YEAR);

    let loan = loan(principal, rate_bps, accrued, last);
    let projected = outstanding_at(&loan, now);
    assert!(projected.is_ok());
    let mut touched = loan;
    assert!(accrue_interest(&mut touched, now).is_ok());
    assert!(projected.unwrap() == touched.principal as u128 + touched.accrued_interest);
}

/// P10/P5a (servicing): while at least one loan is active, one touch
/// adds EXACTLY ceil((liquid + staked) * servicing_bps * elapsed /
/// (10_000 * SECONDS_PER_YEAR)) to the vault ledger — the basis is the
/// ENTIRE collateral, never a per-loan slice — and the ledger never
/// decreases through accrual.
#[kani::proof]
fn servicing_accrual_exact() {
    let liquid: u64 = kani::any();
    let staked: u64 = kani::any();
    let ledger: u64 = kani::any();
    let last: i64 = kani::any();
    let now: i64 = kani::any();
    let bps: u16 = kani::any();
    kani::assume(bps <= MAX_SERVICING_BPS);
    kani::assume(liquid <= BASIS_MAX / 2);
    kani::assume(staked <= BASIS_MAX / 2);
    // ledger far from its u64 ceiling: one touch at the caps adds at
    // most ~2.3e17 (see common.rs), so this never binds in practice
    kani::assume(ledger <= u64::MAX - (1 << 62));
    kani::assume(last > 0);
    kani::assume(now > last);
    // 100-year envelope, as in interest_accrual_exact (the basis bound
    // is in common.rs); the full-width form is a documented no-verdict
    // alongside it in proofs/observations/.
    kani::assume(now - last <= 100 * SECONDS_PER_YEAR);

    let mut vault = vault(liquid, staked, 1, ledger, last);
    let res = accrue_vault_servicing(&mut vault, bps, now);
    assert!(res.is_ok());
    let basis = liquid as u128 + staked as u128;
    let elapsed = (now - last) as u128;
    // quotient–remainder form, as in interest_accrual_exact above
    // (added <= ~2.3e17 at these bounds; added*DENOM <= ~7.3e28)
    let num = basis * bps as u128 * elapsed;
    let added = (vault.servicing_outstanding_lamports - ledger) as u128;
    if basis == 0 || bps == 0 || num == 0 {
        assert!(added == 0);
    } else {
        assert!(added >= 1);
        assert!((added - 1) * DENOM < num);
        assert!(added * DENOM >= num);
    }
    assert!(vault.servicing_outstanding_lamports >= ledger);
    assert!(vault.last_servicing_ts == now);
}

/// Servicing accrues ZERO when no loan is active — the accrual-side
/// half of P1/P10: no servicing is ever created outside an
/// active-loan interval.
#[kani::proof]
fn servicing_accrual_zero_when_no_active_loan() {
    let liquid: u64 = kani::any();
    let staked: u64 = kani::any();
    let ledger: u64 = kani::any();
    let last: i64 = kani::any();
    let now: i64 = kani::any();
    let bps: u16 = kani::any();
    kani::assume(bps <= MAX_SERVICING_BPS);
    kani::assume(liquid <= BASIS_MAX / 2);
    kani::assume(staked <= BASIS_MAX / 2);
    kani::assume(last > 0);
    kani::assume(now > last);
    kani::assume(now - last <= ELAPSED_MAX);
    let mut vault = vault(liquid, staked, 0, ledger, last);
    assert!(accrue_vault_servicing(&mut vault, bps, now).is_ok());
    assert!(vault.servicing_outstanding_lamports == ledger);
}

/// Servicing accrues ZERO at a zero rate, however much collateral and
/// however many active loans.
#[kani::proof]
fn servicing_accrual_zero_at_zero_rate() {
    let liquid: u64 = kani::any();
    let staked: u64 = kani::any();
    let ledger: u64 = kani::any();
    let last: i64 = kani::any();
    let now: i64 = kani::any();
    kani::assume(liquid <= BASIS_MAX / 2);
    kani::assume(staked <= BASIS_MAX / 2);
    kani::assume(last > 0);
    kani::assume(now > last);
    let mut vault = vault(liquid, staked, kani::any(), ledger, last);
    assert!(accrue_vault_servicing(&mut vault, 0, now).is_ok());
    assert!(vault.servicing_outstanding_lamports == ledger);
}

/// The first servicing touch ever only starts the clock — no interval
/// before it can be priced, so nothing accrues.
#[kani::proof]
fn servicing_first_touch_accrues_nothing() {
    let liquid: u64 = kani::any();
    let ledger: u64 = kani::any();
    let now: i64 = kani::any();
    let bps: u16 = kani::any();
    kani::assume(bps <= MAX_SERVICING_BPS);
    let mut vault = vault(liquid, 0, kani::any(), ledger, 0);
    assert!(accrue_vault_servicing(&mut vault, bps, now).is_ok());
    assert!(vault.servicing_outstanding_lamports == ledger);
    assert!(vault.last_servicing_ts == now);
}
