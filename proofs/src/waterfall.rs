//! Waterfall ordering and bounds — the Sol counterparts of Cash's
//! P3 (`check_JuniorCallRefusedWhenCollateralZero` and the fully
//! funded form), P4 (never sells more than the payment requires) and
//! P7 (pays the current holder), proven over the program's own
//! projection arithmetic: `project_leg_payout`,
//! `project_caller_payout` and `plan_sol_cost` in logic.rs, which
//! mirror `pay_leg`'s arithmetic exactly (same quotes, same order,
//! same min/max) without moving funds. The handlers settle seniors
//! strictly in claim-index order and the caller LAST; the projections
//! are the exact computations the zero-recovery gate and the cost
//! planner run before anything moves.
//!
//! Bounds: decimals <= 18, rates within the operator cap. Where a
//! harness needs quote results, it conditions on them being
//! representable (an unrepresentable quote errors the instruction —
//! proven safe in quotes.rs).

use pristine_sol::logic::{plan_sol_cost, project_caller_payout, project_leg_payout, quote_sol_for_units};
use pristine_sol::state::MAX_ADAPTER_RATE_MICRO;

type Leg = (u64, u8, u64);

fn any_leg() -> Leg {
    let units: u64 = kani::any();
    let dec: u8 = kani::any();
    let rate: u64 = kani::any();
    kani::assume(dec <= 18);
    kani::assume(rate >= 1 && rate <= MAX_ADAPTER_RATE_MICRO);
    (units, dec, rate)
}

/// P4: one leg never pays more than its want, never spends more than
/// the SOL remaining, a full payment costs EXACTLY the quote (no
/// oversell), and a partial payment buys the maximum the remainder
/// affords at the quote.
#[kani::proof]
fn leg_payout_bounds() {
    let (want, dec, rate) = any_leg();
    let remaining: u64 = kani::any();
    if let Ok((paid, spent)) = project_leg_payout(want, dec, rate, remaining) {
        assert!(paid <= want);
        assert!(spent <= remaining);
        if want == 0 || remaining == 0 {
            assert!(paid == 0 && spent == 0);
        }
        if paid == want && want > 0 {
            let q = quote_sol_for_units(want, dec, rate);
            assert!(q.is_ok() && spent == q.unwrap());
        }
        if paid < want && want > 0 && remaining > 0 {
            // the full quote did not fit in what remained
            let qw = quote_sol_for_units(want, dec, rate);
            assert!(qw.is_err() || qw.unwrap() > remaining);
            if paid > 0 {
                match quote_sol_for_units(paid, dec, rate) {
                    Ok(q) => {
                        assert!(q <= remaining);
                        assert!(spent == q);
                    }
                    Err(_) => assert!(false, "quote of a paid amount must be representable"),
                }
            } else {
                assert!(spent == 0);
            }
        }
    }
}

/// P3, zero-collateral form: with no collateral available, the
/// projected caller payout is exactly zero — the fact the
/// zero-recovery gate refuses on. Holds for any legs at all
/// (any rates, any decimals, any amounts), for one or two seniors.
#[kani::proof]
#[kani::unwind(4)]
fn caller_gets_nothing_from_zero_collateral() {
    let s1: Leg = (kani::any(), kani::any(), kani::any());
    let s2: Leg = (kani::any(), kani::any(), kani::any());
    let caller: Leg = (kani::any(), kani::any(), kani::any());
    let legs2 = [s1, caller];
    assert!(project_caller_payout(&legs2, 0) == Ok(0));
    let legs3 = [s1, s2, caller];
    assert!(project_caller_payout(&legs3, 0) == Ok(0));
}

/// P3/P7 ordering: the caller's payout is computed ONLY from what
/// remains after the senior ahead of it has been projected, in order —
/// the caller is last by construction of the computation the gate and
/// the settlement both use.
#[kani::proof]
#[kani::unwind(4)]
fn caller_paid_only_from_residue_after_senior() {
    let senior = any_leg();
    let caller = any_leg();
    let avail: u64 = kani::any();
    let legs = [senior, caller];
    if let (Ok((s_paid, s_spent)), Ok(caller_paid)) = (
        project_leg_payout(senior.0, senior.1, senior.2, avail),
        project_caller_payout(&legs, avail),
    ) {
        assert!(s_paid <= senior.0);
        let residue = avail - s_spent;
        let expected = project_leg_payout(caller.0, caller.1, caller.2, residue);
        assert!(expected.is_ok());
        assert!(caller_paid == expected.unwrap().0);
    }
}

/// P3/P4/P7, fully funded form: when the available collateral covers
/// the plan cost of every leg, every senior is paid EXACTLY its want
/// in index order and the caller is paid exactly its want — nobody is
/// shorted and nothing extra is sold. Two-leg and three-leg forms.
#[kani::proof]
#[kani::unwind(5)]
fn fully_funded_waterfall_pays_every_leg_exactly() {
    let l1 = any_leg();
    let l2 = any_leg();
    let l3 = any_leg();
    let avail: u64 = kani::any();

    let legs2 = [l1, l2];
    if let Ok(cost) = plan_sol_cost(&legs2) {
        if avail >= cost {
            let p1 = project_leg_payout(l1.0, l1.1, l1.2, avail);
            assert!(p1.is_ok());
            let (paid1, spent1) = p1.unwrap();
            assert!(paid1 == l1.0);
            assert!(project_caller_payout(&legs2, avail) == Ok(l2.0));
            let _ = spent1;
        }
    }

    let legs3 = [l1, l2, l3];
    if let Ok(cost) = plan_sol_cost(&legs3) {
        if avail >= cost {
            let p1 = project_leg_payout(l1.0, l1.1, l1.2, avail);
            assert!(p1.is_ok());
            let (paid1, spent1) = p1.unwrap();
            assert!(paid1 == l1.0);
            let p2 = project_leg_payout(l2.0, l2.1, l2.2, avail - spent1);
            assert!(p2.is_ok());
            assert!(p2.unwrap().0 == l2.0);
            assert!(project_caller_payout(&legs3, avail) == Ok(l3.0));
        }
    }
}

/// The planner the surrender path uses to choose immediate vs pending
/// execution: the plan cost is exactly the sum of the legs' quotes.
#[kani::proof]
#[kani::unwind(5)]
fn plan_cost_is_exact_sum_of_quotes() {
    let l1 = any_leg();
    let l2 = any_leg();
    let l3 = any_leg();
    let legs = [l1, l2, l3];
    let q1 = quote_sol_for_units(l1.0, l1.1, l1.2);
    let q2 = quote_sol_for_units(l2.0, l2.1, l2.2);
    let q3 = quote_sol_for_units(l3.0, l3.1, l3.2);
    if let (Ok(a), Ok(b), Ok(c)) = (q1, q2, q3) {
        let sum = a as u128 + b as u128 + c as u128;
        match plan_sol_cost(&legs) {
            Ok(total) => assert!(total as u128 == sum),
            Err(_) => assert!(sum > u64::MAX as u128),
        }
    }
}
