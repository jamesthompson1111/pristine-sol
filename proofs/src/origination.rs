//! Origination conservation — the Sol counterpart of Cash's P5b
//! (`check_OriginationConservation`), over the program's own
//! `origination_fee` (the exact function `fund_offer` calls).
//!
//! The fee is netted out of the funding: lender disburses `amount`,
//! fee recipient receives `fee`, borrower receives `amount - fee`,
//! and the loan's principal (the repayment obligation) is the full
//! `amount`. The harness proves the arithmetic of that split for
//! every amount at every fee setting the ratchet can hold
//! (0..=MAX_ORIGINATION_BPS).

use crate::common::ceil_expected;
use pristine_sol::logic::origination_fee;
use pristine_sol::state::{BPS_DENOMINATOR, MAX_ORIGINATION_BPS};

#[kani::proof]
fn origination_fee_exact_and_netting_conserves() {
    let amount: u64 = kani::any();
    let bps: u16 = kani::any();
    kani::assume(bps <= MAX_ORIGINATION_BPS);
    let fee = origination_fee(amount, bps);
    assert!(fee.is_ok());
    let fee = fee.unwrap();
    // exact: bps of the amount, rounded up (independently formulated)
    let expected = ceil_expected(amount as u128 * bps as u128, BPS_DENOMINATOR) as u64;
    assert!(fee == expected);
    // the fee never exceeds the funding it is netted from, so the
    // borrower's leg (amount - fee) never underflows, and the split
    // conserves the disbursement exactly: fee + (amount - fee) == amount
    assert!(fee <= amount);
    assert!(amount - fee + fee == amount);
    // zero setting means zero fee
    if bps == 0 {
        assert!(fee == 0);
    }
}
