//! Settlement and burn rules — the Sol counterparts of Cash's P2b
//! (`check_SurrenderCreatesNothing`: a settlement creates nothing and
//! settles exactly the amount presented) and the burn-on-settlement
//! rules, over the program's own `apply_settlement` and `settle_claim`.
//!
//! On Solana the claim instrument is the loan account itself; its
//! burn analogue is consumption by the vault (`holder := vault key`)
//! in the same instruction that settles the loan terminally. The
//! rules proven here:
//!   - settlement applies interest-first and reduces the debt by
//!     EXACTLY the settled amount (paid + written-off) — nothing is
//!     created, nothing extra is destroyed;
//!   - a claim settled in full is Repaid, its instrument consumed;
//!   - a claim settled with a shortfall is ResolvedUnrecovered, its
//!     shortfall recorded exactly, its instrument consumed;
//!   - a partial settlement (the presented slice is less than the
//!     debt) leaves the claim Active, with its holder, and reduces the
//!     debt by exactly the slice.

use crate::common::*;
use pristine_sol::logic::{apply_settlement, settle_claim};
use pristine_sol::state::LoanStatus;

/// Interest-first application, exact to the unit.
#[kani::proof]
fn apply_settlement_interest_first_and_exact() {
    let principal: u64 = kani::any();
    let accrued: u128 = kani::any();
    let settled: u128 = kani::any();
    kani::assume(accrued <= u128::MAX - principal as u128);
    let debt = principal as u128 + accrued;
    kani::assume(settled <= debt);
    let mut loan = loan(principal, 0, accrued, 0);
    apply_settlement(&mut loan, settled);
    let interest_part = settled.min(accrued);
    assert!(loan.accrued_interest == accrued - interest_part);
    assert!(loan.principal == principal - (settled - interest_part) as u64);
    assert!(loan.principal as u128 + loan.accrued_interest == debt - settled);
    assert!(loan.holder == holder_key());
    assert!(loan.rank == 0);
}

/// Paid in full: Repaid, instrument consumed by the vault, vault
/// counters move exactly by the payment.
#[kani::proof]
fn settle_claim_paid_in_full_burns() {
    let principal: u64 = kani::any();
    let accrued: u128 = kani::any();
    kani::assume(accrued <= u128::MAX - principal as u128);
    let owed = principal as u128 + accrued;
    kani::assume(owed > 0 && owed <= u64::MAX as u128);
    let mut loan = loan(principal, 0, accrued, 0);
    let mut vault = vault(0, 0, 1, 0, 0);
    let is_caller: bool = kani::any();
    let paid = owed as u64;
    settle_claim(&mut loan, owed, paid, &mut vault, vault_key(), is_caller);
    assert!(loan.status == LoanStatus::Repaid);
    assert!(loan.holder == vault_key());
    assert!(loan.principal == 0 && loan.accrued_interest == 0);
    assert!(vault.outstanding_loans == 0);
    assert!(vault.total_repaid == paid as u128);
    assert!(vault.loans_fully_repaid == 1);
}

/// Settled with a shortfall: ResolvedUnrecovered, the shortfall is
/// recorded exactly (non-recourse — the borrower owes nothing
/// further; the balance is zero), and the instrument is consumed.
#[kani::proof]
fn settle_claim_writeoff_burns_and_records_exactly() {
    let principal: u64 = kani::any();
    let accrued: u128 = kani::any();
    let paid: u64 = kani::any();
    kani::assume(accrued <= u128::MAX - principal as u128);
    let owed = principal as u128 + accrued;
    kani::assume(owed > 0 && owed <= u64::MAX as u128);
    kani::assume((paid as u128) < owed);
    let mut loan = loan(principal, 0, accrued, 0);
    let mut vault = vault(0, 0, 1, 0, 0);
    let is_caller: bool = kani::any();
    settle_claim(&mut loan, owed, paid, &mut vault, vault_key(), is_caller);
    assert!(loan.status == LoanStatus::ResolvedUnrecovered);
    assert!(loan.holder == vault_key());
    assert!(loan.principal == 0 && loan.accrued_interest == 0);
    assert!(vault.outstanding_loans == 0);
    assert!(vault.loans_shorted == 1);
    assert!(vault.total_shortfall == owed - paid as u128);
    assert!(vault.loans_fully_repaid == 0);
}

/// Partial settlement of a presented slice smaller than the debt: the
/// claim stays Active with its holder, the instrument is NOT
/// consumed, and the debt drops by exactly the slice.
#[kani::proof]
fn settle_claim_partial_keeps_claim_live() {
    let principal: u64 = kani::any();
    let accrued: u128 = kani::any();
    let slice: u128 = kani::any();
    let paid: u64 = kani::any();
    kani::assume(accrued <= u128::MAX - principal as u128);
    let debt = principal as u128 + accrued;
    kani::assume(slice > 0 && slice < debt);
    kani::assume(paid as u128 <= slice);
    let mut loan = loan(principal, 0, accrued, 0);
    let mut vault = vault(0, 0, 1, 0, 0);
    settle_claim(&mut loan, slice, paid, &mut vault, vault_key(), true);
    assert!(loan.principal as u128 + loan.accrued_interest == debt - slice);
    assert!(loan.status == LoanStatus::Active);
    assert!(loan.holder == holder_key());
    assert!(vault.outstanding_loans == 1);
}
