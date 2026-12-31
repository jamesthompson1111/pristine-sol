//! Fee monotonicity — the Sol counterparts of Cash's Halmos fee checks
//! F-a1/F-a2/F-a3/F-b/F-c (`check_FeeOriginationRaiseReverts`,
//! `check_FeeServicingRaiseReverts`, `check_FeeStakingSpreadRaiseReverts`,
//! `check_FeeSuccessfulCallsMonotone`, `check_FeesNeverAboveHardMax`),
//! proven over the program's own `ratchet_fees` (the exact function the
//! `update_fees` handler calls).
//!
//! Protocol invariant assumed (and discharged by these same harnesses
//! inductively, exactly as on the EVM side): current fees start AT the
//! hard maximums in `initialize_protocol` and only ever move through
//! `ratchet_fees`, so `current <= cap` holds at every call.

use pristine_sol::logic::ratchet_fees;
use pristine_sol::state::{MAX_ORIGINATION_BPS, MAX_SERVICING_BPS, MAX_STAKING_SPREAD_BPS};

fn caps() -> (u16, u16, u16) {
    (
        MAX_ORIGINATION_BPS,
        MAX_SERVICING_BPS,
        MAX_STAKING_SPREAD_BPS,
    )
}

fn get(t: (u16, u16, u16), i: u8) -> u16 {
    match i {
        0 => t.0,
        1 => t.1,
        _ => t.2,
    }
}

/// F-a (per fee): a call that raises fee `i` above its current setting,
/// or above its hard cap, always errors.
#[kani::proof]
fn fee_raise_reverts() {
    let cur: (u16, u16, u16) = (kani::any(), kani::any(), kani::any());
    let new: (u16, u16, u16) = (kani::any(), kani::any(), kani::any());
    let i: u8 = kani::any();
    kani::assume(i < 3);
    let caps = caps();
    // standing invariant: currents at or below caps
    kani::assume(cur.0 <= caps.0 && cur.1 <= caps.1 && cur.2 <= caps.2);
    kani::assume(get(new, i) > get(cur, i) || get(new, i) > get(caps, i));
    assert!(ratchet_fees(cur, new).is_err());
}

/// F-b: every successful call lands exactly on the values passed, and
/// no fee is higher after the call than before it.
#[kani::proof]
fn fee_successful_call_monotone() {
    let cur: (u16, u16, u16) = (kani::any(), kani::any(), kani::any());
    let new: (u16, u16, u16) = (kani::any(), kani::any(), kani::any());
    let caps = caps();
    kani::assume(cur.0 <= caps.0 && cur.1 <= caps.1 && cur.2 <= caps.2);
    if let Ok(out) = ratchet_fees(cur, new) {
        assert!(out == new);
        assert!(out.0 <= cur.0 && out.1 <= cur.1 && out.2 <= cur.2);
    }
}

/// F-c: after any two calls with arbitrary values (each succeeding or
/// erroring; state changes only on success), every fee is still at or
/// below its hard maximum.
#[kani::proof]
fn fees_never_above_hard_max_after_two_calls() {
    let caps = caps();
    // initial state: exactly the maximums (initialize_protocol)
    let mut state = caps;
    let new1: (u16, u16, u16) = (kani::any(), kani::any(), kani::any());
    if let Ok(out) = ratchet_fees(state, new1) {
        state = out;
    }
    assert!(state.0 <= caps.0 && state.1 <= caps.1 && state.2 <= caps.2);
    let new2: (u16, u16, u16) = (kani::any(), kani::any(), kani::any());
    if let Ok(out) = ratchet_fees(state, new2) {
        state = out;
    }
    assert!(state.0 <= caps.0 && state.1 <= caps.1 && state.2 <= caps.2);
}
