//! Shared constructors and bounds for the harnesses.
//!
//! State-size discipline: only the scalar fields a property is ABOUT
//! are symbolic. Pubkeys and unrelated fields are concrete — a fully
//! symbolic 20-field account struct (six 32-byte keys, two u128
//! counters) blows the solver's memory on this machine without
//! strengthening any claim, because no property here quantifies over
//! key values; where a key RELATION matters (holder vs vault key in
//! the burn harnesses) the two keys are distinct concrete values.

use anchor_lang::prelude::Pubkey;
use pristine_sol::state::{Loan, LoanStatus, Vault, BPS_DENOMINATOR, SECONDS_PER_YEAR};

/// Timestamps are symbolic inside a 200-year envelope: an accrual
/// interval longer than 200 years cannot occur between two clock
/// readings of a live loan (lockouts cap at 100 years), and the
/// envelope keeps the u128 accrual product inside its range at the
/// protocol's own caps (see REPORT.md for the unbounded case).
pub const ELAPSED_MAX: i64 = 200 * SECONDS_PER_YEAR;

/// Servicing basis bound: 2^60 lamports ≈ 1.15e18, roughly twice the
/// total SOL supply that will ever exist (~5.9e17 lamports today).
pub const BASIS_MAX: u64 = 1 << 60;

/// Interest/servicing denominator: 10_000 bps * seconds per year.
pub const DENOM: u128 = BPS_DENOMINATOR * SECONDS_PER_YEAR as u128;

/// Independent ceiling-division formulation (the standard
/// (a + b − 1) / b idiom) used to cross-check the program's own
/// ceil_div, which is written as 1 + (a − 1) / b.
pub fn ceil_expected(a: u128, b: u128) -> u128 {
    if a == 0 {
        0
    } else {
        (a + b - 1) / b
    }
}

pub fn key(byte: u8) -> Pubkey {
    Pubkey::new_from_array([byte; 32])
}

/// The vault's own key (the PDA the claim instrument is consumed by).
pub fn vault_key() -> Pubkey {
    key(1)
}

/// A claim holder distinct from the vault key.
pub fn holder_key() -> Pubkey {
    key(9)
}

/// An Active loan with concrete keys and the given economic fields.
pub fn loan(principal: u64, rate_bps: u32, accrued_interest: u128, last_accrual_ts: i64) -> Loan {
    Loan {
        vault: vault_key(),
        loan_id: 0,
        rank: 0,
        borrower: key(2),
        lender: holder_key(),
        holder: holder_key(),
        currency_mint: key(3),
        currency_decimals: 6,
        principal,
        rate_bps,
        funded_at: 0,
        unlock_time: 0,
        accrued_interest,
        last_accrual_ts,
        status: LoanStatus::Active,
        pending_ask: 0,
        pending_senior_settled: false,
        bump: 255,
    }
}

/// A vault with concrete keys and the given accounting fields.
pub fn vault(
    liquid_lamports: u64,
    staked_lamports: u64,
    outstanding_loans: u64,
    servicing_outstanding_lamports: u64,
    last_servicing_ts: i64,
) -> Vault {
    Vault {
        borrower: key(2),
        offer_count: 0,
        loan_count: 0,
        stake_position_count: 0,
        liquid_lamports,
        staked_lamports,
        delegated_lamports: 0,
        outstanding_loans,
        pending_loan_id: None,
        pending_cursor: 0,
        servicing_outstanding_lamports,
        last_servicing_ts,
        loans_taken: 0,
        loans_fully_repaid: 0,
        loans_shorted: 0,
        total_repaid: 0,
        total_shortfall: 0,
        bump: 255,
    }
}
