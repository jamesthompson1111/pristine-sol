use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use solana_stake_interface::{
    instruction as stake_ix,
    state::{Authorized, Lockup, StakeStateV2},
};
use anchor_spl::token::{self, Transfer};

use crate::errors::PristineError;
use crate::state::*;

/// The fee ratchet as a pure function (extracted verbatim from the
/// `update_fees` handler, Dec 31, 2026, so the Kani harness in
/// `proofs/` can prove it — behavior identical): every new value must
/// be at or below its hard cap AND at or below its current setting;
/// on success the new values are returned unchanged.
pub fn ratchet_fees(
    current: (u16, u16, u16),
    new: (u16, u16, u16),
) -> Result<(u16, u16, u16)> {
    for (n, cur, cap) in [
        (new.0, current.0, MAX_ORIGINATION_BPS),
        (new.1, current.1, MAX_SERVICING_BPS),
        (new.2, current.2, MAX_STAKING_SPREAD_BPS),
    ] {
        require!(n <= cap, PristineError::FeeAboveCap);
        require!(n <= cur, PristineError::FeeRaiseNotAllowed);
    }
    Ok(new)
}

/// Origination fee on a funding of `amount` at `bps`: bps of the
/// amount, rounded up, in loan-currency units. Extracted verbatim
/// from `fund_offer` (Dec 31, 2026, for the proof harness; behavior
/// identical). The fee is netted out of the funding: the borrower
/// receives amount − fee and the fee recipient receives fee, both out
/// of the lender's single disbursement of `amount`.
pub fn origination_fee(amount: u64, bps: u16) -> Result<u64> {
    if bps > 0 {
        Ok(u64::try_from(ceil_div(amount as u128 * bps as u128, BPS_DENOMINATOR))
            .map_err(|_| PristineError::Overflow)?)
    } else {
        Ok(0)
    }
}

/// The unlock instant of a claim funded at `funded_at` with a
/// borrower-set lockout of `lockout_years`: funded_at + years *
/// SECONDS_PER_YEAR, computed with checked arithmetic — an
/// unrepresentable unlock is an error, never a wrapped timestamp.
/// Extracted verbatim from `fund_offer` (Dec 31, 2026, for the proof
/// harness; behavior identical).
pub fn compute_unlock_time(funded_at: i64, lockout_years: u32) -> Result<i64> {
    Ok(funded_at
        .checked_add(
            (lockout_years as i64)
                .checked_mul(SECONDS_PER_YEAR)
                .ok_or(PristineError::Overflow)?,
        )
        .ok_or(PristineError::Overflow)?)
}

pub fn ceil_div(a: u128, b: u128) -> u128 {
    if a == 0 {
        0
    } else {
        1 + (a - 1) / b
    }
}

/// Simple interest, actual/365, rounded up at each accrual touch (the EVM
/// original's rounding rule; many small touches can accrue a few units more
/// than one touch over the same span — lender-favorable dust, disclosed).
pub fn accrue_interest(loan: &mut Loan, now: i64) -> Result<()> {
    if now <= loan.last_accrual_ts {
        return Ok(());
    }
    if loan.principal > 0 && loan.rate_bps > 0 {
        let elapsed = (now - loan.last_accrual_ts) as u128;
        let interest = ceil_div(
            loan.principal as u128 * loan.rate_bps as u128 * elapsed,
            BPS_DENOMINATOR * SECONDS_PER_YEAR as u128,
        );
        // u128 end to end (Wonder Full fix, Dec 28, 2026 — H-17/H-21):
        // this used to convert back to u64 and error Overflow once
        // accrued interest outgrew u64, which legal terms reach in
        // ordinary time — and since every handler accrues first, the
        // loan and its enforcement froze permanently. The accumulator
        // is u128 now; the checked conversion lives only at the SPL
        // transfer boundary (see pay_leg / settle_claim).
        loan.accrued_interest = loan
            .accrued_interest
            .checked_add(interest)
            .ok_or(PristineError::Overflow)?;
    }
    loan.last_accrual_ts = now;
    Ok(())
}

/// Servicing accrual — ONE vault-level accrual (owner correction,
/// Dec 27 2026, superseding the per-loan basis and Phase 2 fix 11b).
///
/// The basis is the borrower's ENTIRE collateral balance in the vault —
/// liquid lamports plus lamports inside stake accounts — because the
/// loans have the entire collateral available. It accrues at the
/// protocol servicing rate, actual/365 rounded up, into the vault's
/// aggregate `servicing_outstanding_lamports` ledger, and ONLY while
/// the vault has at least one active (funded, not fully repaid/closed)
/// loan: a vault with no active loan accrues zero, and concurrent loans
/// never stack — there is exactly one accrual per vault. No adapter
/// rate quote is involved in the basis.
///
/// Checkpointing: every handler that changes the collateral balance,
/// changes the active-loan count, or settles calls this FIRST, so each
/// interval is priced on the balance and loan count that actually held
/// during it (deposits step the basis up from the deposit moment,
/// collateral outflows step it down, the first funding starts the
/// clock, and the terminal settlement that closes the last loan
/// accrues up to that moment before the count drops — the Phase 2
/// 11a/11c corrections, preserved at vault level). The accrued amount
/// is never part of a lender's claim and is never netted out of a
/// loan-currency payment; it is drawn from collateral at the
/// borrower's settlement touches (see settle_vault_servicing).
pub fn accrue_vault_servicing(vault: &mut Vault, servicing_bps: u16, now: i64) -> Result<()> {
    if vault.last_servicing_ts == 0 {
        // First touch ever: start the clock, accrue nothing — no
        // interval before this moment can be priced.
        vault.last_servicing_ts = now;
        return Ok(());
    }
    if now <= vault.last_servicing_ts {
        return Ok(());
    }
    if vault.outstanding_loans > 0 && servicing_bps > 0 {
        let basis = vault
            .liquid_lamports
            .checked_add(vault.staked_lamports)
            .ok_or(PristineError::Overflow)?;
        if basis > 0 {
            let elapsed = (now - vault.last_servicing_ts) as u128;
            let amt = ceil_div(
                basis as u128 * servicing_bps as u128 * elapsed,
                BPS_DENOMINATOR * SECONDS_PER_YEAR as u128,
            );
            // Checked conversion (panel 10b): error instead of wrapping.
            let amt = u64::try_from(amt).map_err(|_| PristineError::Overflow)?;
            if amt > 0 {
                vault.servicing_outstanding_lamports = vault
                    .servicing_outstanding_lamports
                    .checked_add(amt)
                    .ok_or(PristineError::Overflow)?;
            }
        }
    }
    vault.last_servicing_ts = now;
    Ok(())
}

/// Move lamports out of the (program-owned) vault PDA into any destination.
pub fn transfer_lamports<'a>(from: &AccountInfo<'a>, to: &AccountInfo<'a>, amount: u64) -> Result<()> {
    **from.try_borrow_mut_lamports()? = from
        .lamports()
        .checked_sub(amount)
        .ok_or(PristineError::InsufficientLiquid)?;
    **to.try_borrow_mut_lamports()? = to
        .lamports()
        .checked_add(amount)
        .ok_or(PristineError::Overflow)?;
    Ok(())
}

/// Draw the vault's accrued servicing from its liquid SOL to the fee
/// recipient, capped at the accrued aggregate and at what is liquid. If
/// liquid is short (collateral staked), the remainder stays in the
/// ledger. `loan_id` is the loan whose settlement touch triggered this
/// draw (u64::MAX for the aggregate draw at withdrawal) — servicing
/// itself is vault-level and belongs to no single loan.
pub fn settle_vault_servicing<'a>(
    vault: &mut Vault,
    vault_ai: &AccountInfo<'a>,
    fee_recipient_ai: &AccountInfo<'a>,
    loan_id: u64,
) -> Result<u64> {
    let pay = vault
        .servicing_outstanding_lamports
        .min(vault.liquid_lamports);
    if pay > 0 {
        transfer_lamports(vault_ai, fee_recipient_ai, pay)?;
        vault.servicing_outstanding_lamports = vault
            .servicing_outstanding_lamports
            .saturating_sub(pay);
        vault.liquid_lamports = vault
            .liquid_lamports
            .checked_sub(pay)
            .ok_or(PristineError::InsufficientLiquid)?;
        emit!(ServicingSettled {
            vault: vault_ai.key(),
            loan_id,
            amount_lamports: pay,
        });
    }
    Ok(pay)
}

/// SOL cost (lamports) of buying `amount_units` of a currency at the mock
/// rate. micro_rate = lamports per whole token * 1e6.
pub fn quote_sol_for_units(amount_units: u64, decimals: u8, micro_rate: u64) -> Result<u64> {
    if micro_rate == 0 {
        return err!(PristineError::RateNotSet);
    }
    let denom = 10u128
        .checked_pow(decimals as u32)
        .ok_or(PristineError::Overflow)?
        * 1_000_000u128;
    let num = (amount_units as u128)
        .checked_mul(micro_rate as u128)
        .ok_or(PristineError::Overflow)?;
    // Checked conversion (panel 10b): a quote above u64::MAX lamports is
    // an Overflow error, never a wrapped (tiny) cost.
    Ok(u64::try_from(ceil_div(num, denom)).map_err(|_| PristineError::Overflow)?)
}

/// Currency units purchasable with `lamports` of SOL at the mock rate (floor).
pub fn quote_units_for_sol(lamports: u64, decimals: u8, micro_rate: u64) -> Result<u64> {
    if micro_rate == 0 {
        return err!(PristineError::RateNotSet);
    }
    let num = (lamports as u128)
        .checked_mul(10u128.checked_pow(decimals as u32).ok_or(PristineError::Overflow)?)
        .and_then(|n| n.checked_mul(1_000_000u128))
        .ok_or(PristineError::Overflow)?;
    // Checked conversion (panel 10b): error instead of wrapping.
    Ok(u64::try_from(num / micro_rate as u128).map_err(|_| PristineError::Overflow)?)
}

/// Parse an SPL token account's (mint, owner, amount) from raw account data.
pub fn parse_token_account(ai: &AccountInfo) -> Result<(Pubkey, Pubkey, u64)> {
    let data = ai.try_borrow_data()?;
    require!(data.len() >= 165, PristineError::InvalidTokenAccount);
    let mint = Pubkey::try_from(&data[0..32]).map_err(|_| PristineError::InvalidTokenAccount)?;
    let owner = Pubkey::try_from(&data[32..64]).map_err(|_| PristineError::InvalidTokenAccount)?;
    let amount = u64::from_le_bytes(
        data[64..72]
            .try_into()
            .map_err(|_| PristineError::InvalidTokenAccount)?,
    );
    Ok((mint, owner, amount))
}

/// One mock-adapter swap leg: `units` of the currency move adapter
/// holdings -> the payee's token account, and `sol_cost` lamports move
/// vault -> the adapter's SOL sink. The sink is a separate no-data PDA that
/// is never passed to a CPI: directly crediting the data-carrying adapter
/// account itself and then using it as the token-transfer authority in the
/// same instruction trips the runtime's lamport-balance check. This is the
/// seam Jupiter CPI replaces on mainnet.
#[allow(clippy::too_many_arguments)]
pub fn mock_swap_pay<'a>(
    vault_ai: &AccountInfo<'a>,
    adapter_ai: &AccountInfo<'a>,
    adapter_bump: u8,
    sink_ai: &AccountInfo<'a>,
    holdings_ai: &AccountInfo<'a>,
    payee_token_ai: &AccountInfo<'a>,
    token_program_ai: &AccountInfo<'a>,
    units: u64,
    sol_cost: u64,
    program_id: &Pubkey,
) -> Result<()> {
    if units == 0 {
        return Ok(());
    }
    // holdings must actually hold the inventory
    let (_, _, held) = parse_token_account(holdings_ai)?;
    require!(held >= units, PristineError::AdapterInventoryShort);
    let seeds: &[&[u8]] = &[b"adapter", &[adapter_bump]];
    let signer_seeds = &[seeds];
    let cpi_accounts = Transfer {
        from: holdings_ai.clone(),
        to: payee_token_ai.clone(),
        authority: adapter_ai.clone(),
    };
    let cpi_ctx = CpiContext::new_with_signer(token_program_ai.clone(), cpi_accounts, signer_seeds);
    let _ = program_id;
    token::transfer(cpi_ctx, units)?;
    if sol_cost > 0 {
        transfer_lamports(vault_ai, sink_ai, sol_cost)?;
    }
    Ok(())
}

// ------------------------------------------------------------- staking CPI

/// Create the stake-account PDA, initialize it with the vault PDA as
/// staker + withdrawer, and delegate it to the protocol's validator. Real
/// Stake-program mechanics.
///
/// Funding path: the system program refuses to transfer lamports out of an
/// account that carries data, so the vault PDA cannot fund the system
/// create_account for the stake account. The borrower — a clean signer —
/// funds creation directly out of the deposit being made (the deposit
/// handler routes only the non-staked remainder through the vault), which
/// is economically identical: the staked tranche comes out of this deposit.
/// `signer_seeds` must cover BOTH PDAs that "sign" here: the stake-account
/// PDA (which signs its own creation) and the vault PDA (authorized
/// staker/withdrawer, which signs the delegation).
#[allow(clippy::too_many_arguments)]
pub fn create_and_delegate_stake<'a>(
    borrower_ai: &AccountInfo<'a>,
    vault_ai: &AccountInfo<'a>,
    stake_ai: &AccountInfo<'a>,
    vote_ai: &AccountInfo<'a>,
    create_fund: u64,
    top_up: u64,
    rent_ai: &AccountInfo<'a>,
    clock_ai: &AccountInfo<'a>,
    stake_history_ai: &AccountInfo<'a>,
    stake_config_ai: &AccountInfo<'a>,
    system_program_ai: &AccountInfo<'a>,
    stake_program_ai: &AccountInfo<'a>,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let vault_key = vault_ai.key();
    let stake_key = stake_ai.key();
    let authorized = Authorized {
        staker: vault_key,
        withdrawer: vault_key,
    };
    // 1. system create_account (funded by the borrower out of this
    // deposit), 2. top-up from the vault's existing liquid balance (a
    // plain lamport move by the vault's owner program — this is how a
    // tranche that spans lamports from earlier deposits gets funded),
    // 3. Stake-program initialize, once the account holds the full
    // tranche + rent reserve. The instruction pair comes from the stake
    // interface; the top-up is interleaved between its two halves.
    let create_ixs = stake_ix::create_account(
        &borrower_ai.key(),
        &stake_key,
        &authorized,
        &Lockup::default(),
        create_fund,
    );
    invoke_signed(
        &create_ixs[0],
        &[
            borrower_ai.clone(),
            stake_ai.clone(),
            system_program_ai.clone(),
        ],
        signer_seeds,
    )?;
    if top_up > 0 {
        transfer_lamports(vault_ai, stake_ai, top_up)?;
    }
    invoke_signed(
        &create_ixs[1],
        &[stake_ai.clone(), rent_ai.clone(), stake_program_ai.clone()],
        signer_seeds,
    )?;
    // 3. delegate — accounts [stake, vote, clock, stake history, stake
    // config, authorized staker]
    let delegate_ix = stake_ix::delegate_stake(&stake_key, &vault_key, &vote_ai.key());
    invoke_signed(
        &delegate_ix,
        &[
            stake_ai.clone(),
            vote_ai.clone(),
            clock_ai.clone(),
            stake_history_ai.clone(),
            stake_config_ai.clone(),
            vault_ai.clone(),
            stake_program_ai.clone(),
        ],
        signer_seeds,
    )?;
    Ok(())
}

/// Deactivate a stake account whose staker/withdrawer is the vault PDA.
pub fn deactivate_stake_cpi<'a>(
    vault_ai: &AccountInfo<'a>,
    stake_ai: &AccountInfo<'a>,
    clock_ai: &AccountInfo<'a>,
    stake_program_ai: &AccountInfo<'a>,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let ix = stake_ix::deactivate_stake(&stake_ai.key(), &vault_ai.key());
    invoke_signed(
        &ix,
        &[
            stake_ai.clone(),
            clock_ai.clone(),
            vault_ai.clone(),
            stake_program_ai.clone(),
        ],
        signer_seeds,
    )?;
    Ok(())
}

/// Read (deactivation_epoch, delegated stake) out of a stake account, if it
/// is in the Stake state. Returns None for Initialized/uninitialized.
pub fn stake_deactivation(stake_ai: &AccountInfo) -> Option<(u64, u64)> {
    let data = stake_ai.try_borrow_data().ok()?;
    let state = StakeStateV2::deserialize(&mut &data[..]).ok()?;
    match state {
        StakeStateV2::Stake(_, stake, _) => {
            Some((stake.delegation.deactivation_epoch, stake.delegation.stake))
        }
        _ => None,
    }
}

/// Withdraw the full balance of a fully-deactivated stake account back to
/// the vault PDA. The stake program itself enforces full deactivation.
pub fn withdraw_stake<'a>(
    vault_ai: &AccountInfo<'a>,
    stake_ai: &AccountInfo<'a>,
    lamports: u64,
    clock_ai: &AccountInfo<'a>,
    stake_history_ai: &AccountInfo<'a>,
    stake_program_ai: &AccountInfo<'a>,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let ix = stake_ix::withdraw(
        &stake_ai.key(),
        &vault_ai.key(),
        &vault_ai.key(),
        lamports,
        None,
    );
    invoke_signed(
        &ix,
        &[
            stake_ai.clone(),
            vault_ai.clone(),
            clock_ai.clone(),
            stake_history_ai.clone(),
            vault_ai.clone(),
            stake_program_ai.clone(),
        ],
        signer_seeds,
    )?;
    Ok(())
}

// ------------------------------------------------------------- waterfall

/// Payment plumbing for one claim: where its currency sits and at what rate
/// collateral converts into it.
pub struct LegIo<'info> {
    pub holder_token_ai: AccountInfo<'info>,
    pub holdings_ai: AccountInfo<'info>,
    pub micro_rate: u64,
}

/// A senior claim participating in a waterfall, parsed out of remaining
/// accounts. The surrendering claim itself is handled through its typed
/// account and a bare `&mut Loan`, so it needs no entry here.
pub struct ClaimLeg<'info> {
    pub loan: Loan,
    pub loan_ai: AccountInfo<'info>,
    pub io: LegIo<'info>,
}

/// Apply a settled amount (paid + written-off) to a claim, interest first.
/// (Servicing is vault-level on total collateral — a principal reduction
/// here does NOT shrink any servicing basis; the basis moves only when
/// the vault's collateral balance itself moves.)
/// (`pub` since Dec 31, 2026 so the Kani harness in `proofs/` can prove
/// it — visibility only, no behavior change.)
pub fn apply_settlement(loan: &mut Loan, settled: u128) {
    let interest_part = settled.min(loan.accrued_interest);
    loan.accrued_interest -= interest_part;
    // settled <= principal + accrued_interest at the single call site
    // (settle_claim passes paid + shortfall == owed exactly), so the
    // principal part never exceeds the u64 principal.
    loan.principal -= (settled - interest_part) as u64;
}

/// Pay one claim as much of `want` units as `remaining_sol` buys through the
/// mock adapter. Returns (paid_units, sol_spent); decrements both
/// `remaining_sol` and the vault's liquid accounting.
#[allow(clippy::too_many_arguments)]
fn pay_leg<'a>(
    loan: &Loan,
    io: &LegIo<'a>,
    want: u64,
    remaining_sol: &mut u64,
    vault: &mut Vault,
    vault_ai: &AccountInfo<'a>,
    adapter_ai: &AccountInfo<'a>,
    adapter_bump: u8,
    sink_ai: &AccountInfo<'a>,
    token_program_ai: &AccountInfo<'a>,
    program_id: &Pubkey,
) -> Result<(u64, u64)> {
    if want == 0 || *remaining_sol == 0 {
        return Ok((0, 0));
    }
    let full_cost = quote_sol_for_units(want, loan.currency_decimals, io.micro_rate)?;
    let (paid, cost) = if full_cost <= *remaining_sol {
        (want, full_cost)
    } else {
        let affordable = quote_units_for_sol(*remaining_sol, loan.currency_decimals, io.micro_rate)?;
        let paid = affordable.min(want);
        if paid == 0 {
            return Ok((0, 0));
        }
        let cost = quote_sol_for_units(paid, loan.currency_decimals, io.micro_rate)?;
        (paid, cost.min(*remaining_sol))
    };
    mock_swap_pay(
        vault_ai,
        adapter_ai,
        adapter_bump,
        sink_ai,
        &io.holdings_ai,
        &io.holder_token_ai,
        token_program_ai,
        paid,
        cost,
        program_id,
    )?;
    *remaining_sol -= cost;
    vault.liquid_lamports = vault
        .liquid_lamports
        .checked_sub(cost)
        .ok_or(PristineError::InsufficientLiquid)?;
    emit!(WaterfallPayment {
        vault: loan.vault,
        borrower: loan.borrower,
        loan_id: loan.loan_id,
        holder: loan.holder,
        currency_mint: loan.currency_mint,
        amount: paid,
        sol_spent: cost,
        fully_paid: paid == want,
    });
    Ok((paid, cost))
}

/// Settle one attempted claim terminally: apply payment + shortfall to its
/// balance, set its end status, consume its instrument (holder := vault)
/// on ANY terminal outcome — Repaid or ResolvedUnrecovered — and update
/// the vault's rep counters. (`_is_caller` is retained for call-site
/// clarity; since the Dec 28, 2026 burn-on-settlement ruling, caller and
/// non-caller claims are consumed identically.)
/// (`pub` since Dec 31, 2026 so the Kani harness in `proofs/` can prove
/// it — visibility only, no behavior change.)
pub fn settle_claim(
    loan: &mut Loan,
    owed: u128,
    paid: u64,
    vault: &mut Vault,
    vault_key: Pubkey,
    _is_caller: bool,
) {
    // owed is u128 (Wonder Full fix, Dec 28, 2026 — H-17): the payment
    // itself is an SPL amount and stays u64; the shortfall absorbs the
    // full u128 remainder, so a claim whose debt outgrew u64 settles
    // terminally with its true write-off recorded instead of bricking.
    let shortfall = owed - paid as u128;
    // Reputation completeness (panel 17b): waterfall payments count
    // toward total_repaid exactly like the repay paths do.
    vault.total_repaid = vault.total_repaid.saturating_add(paid as u128);
    apply_settlement(loan, paid as u128 + shortfall);
    if shortfall > 0 {
        vault.loans_shorted = vault.loans_shorted.saturating_add(1);
        vault.total_shortfall = vault.total_shortfall.saturating_add(shortfall);
        emit!(ShortfallRecorded {
            vault: loan.vault,
            borrower: loan.borrower,
            loan_id: loan.loan_id,
            amount: shortfall,
        });
    }
    if loan.principal == 0 && loan.accrued_interest == 0 {
        loan.status = if shortfall > 0 {
            LoanStatus::ResolvedUnrecovered
        } else {
            LoanStatus::Repaid
        };
        if shortfall == 0 {
            // a claim the waterfall paid in full is a full repayment for
            // the borrower's public rep record, same as the repay path
            vault.loans_fully_repaid = vault.loans_fully_repaid.saturating_add(1);
        }
        // Instrument extinguished: consumed by the vault on EVERY
        // terminal settlement (owner ruling, Dec 28, 2026, extending
        // burn-on-repayment: "So there should not be an nft left").
        // A claim instrument exists exactly while its loan has
        // outstanding balance: paid in full (Repaid) OR written off
        // (ResolvedUnrecovered) — including a NON-caller senior
        // written off by the full-shortfall step, whose holder never
        // surrendered anything — the instrument dies in the same
        // instruction that settles the loan, whoever holds it. This
        // supersedes the burn job's boundary call (written-off
        // non-caller claims kept their instrument as a loss record);
        // the loss record lives in loan state + the ShortfallRecorded
        // event, not in a lingering instrument. The Solana claim is
        // this account itself, so consumption by the vault
        // (holder := the vault) is its burn analogue, and the loan
        // record stays for rep/API reads.
        loan.holder = vault_key;
        vault.outstanding_loans = vault.outstanding_loans.saturating_sub(1);
    } else {
        // balance remains (partial surrender of part of the claim): the
        // instrument stays live with its holder
        loan.status = LoanStatus::Active;
    }
}

/// Plumbing shared by the paged waterfall entry points.
pub struct WaterfallCtx<'a, 'info> {
    pub vault_ai: &'a AccountInfo<'info>,
    pub vault_key: Pubkey,
    pub adapter_ai: &'a AccountInfo<'info>,
    pub adapter_bump: u8,
    pub sink_ai: &'a AccountInfo<'info>,
    pub token_program_ai: &'a AccountInfo<'info>,
    pub program_id: &'a Pubkey,
    pub servicing_bps: u16,
    pub now: i64,
}

/// Process ONE PAGE of senior claims (already validated against the
/// claim index, in index order) against the vault's current liquid
/// lamports. Returns how many page entries were fully processed; the
/// caller advances the settlement cursor by that count. Processing
/// STOPS, leaving the claim intact and the settlement resumable, when:
///
/// - a senior leg would buy ZERO units while lamports remain unspent
///   (panel 5 / GPT H-06): a senior may only be written off when the
///   collateral is actually exhausted, never on rounding residue; or
/// - `block_on_stake` is set (collateral is still staked) and a senior
///   cannot be paid in full from liquid: the senior waits for stake
///   exits instead of being shortfall-settled prematurely.
///
/// Terminal page entries (already Repaid / ResolvedUnrecovered — e.g. a
/// senior repaid directly before the surrender) are skipped and count
/// as processed. Interest is accrued on every live claim touched, and
/// the vault-level servicing accrual is checkpointed to this moment
/// before anything settles (panel 11c, at vault level after the Dec 27
/// owner correction: terminal settlement must not strand the final
/// servicing interval).
///
/// The second return value reports whether any senior on this page was
/// TERMINALLY settled by this call (Active -> Repaid /
/// ResolvedUnrecovered). The handlers record it on the surrendering
/// loan (`pending_senior_settled`, Wonder Full fix H-27): terminal
/// settlements cannot be unwound, so a surrender under which one has
/// happened can no longer be cancelled by its holder.
#[allow(clippy::too_many_arguments)]
pub fn process_senior_page<'info>(
    vault: &mut Vault,
    wc: &WaterfallCtx<'_, 'info>,
    seniors: &mut [ClaimLeg<'info>],
    block_on_stake: bool,
) -> Result<(usize, bool)> {
    accrue_vault_servicing(vault, wc.servicing_bps, wc.now)?;
    let mut remaining_sol = vault.liquid_lamports;
    let mut processed = 0usize;
    let mut any_terminal = false;
    for leg in seniors.iter_mut() {
        if leg.loan.status != LoanStatus::Active {
            processed += 1;
            continue;
        }
        accrue_interest(&mut leg.loan, wc.now)?;
        // u128 (H-17): principal + u128 accrued interest; no conversion
        // error can brick the page.
        let owed = leg.loan.principal as u128 + leg.loan.accrued_interest;
        if owed == 0 {
            processed += 1;
            continue;
        }
        // The leg's payment want is an SPL amount (u64). A claim whose
        // debt exceeds u64 units can never be paid more than u64 units
        // in one leg anyway; settle_claim records the true u128
        // remainder as its shortfall.
        let want = owed.min(u64::MAX as u128) as u64;
        if block_on_stake {
            // A debt beyond u64 units is certainly not payable in full
            // from a u64 liquid balance: treat it as unaffordable
            // rather than quoting the clamped want.
            let full_cost = if owed > u64::MAX as u128 {
                u64::MAX
            } else {
                quote_sol_for_units(want, leg.loan.currency_decimals, leg.io.micro_rate)?
            };
            if full_cost > remaining_sol {
                break;
            }
        }
        let (paid, _cost) = pay_leg(
            &leg.loan,
            &leg.io,
            want,
            &mut remaining_sol,
            vault,
            wc.vault_ai,
            wc.adapter_ai,
            wc.adapter_bump,
            wc.sink_ai,
            wc.token_program_ai,
            wc.program_id,
        )?;
        if paid == 0 && remaining_sol > 0 {
            // GPT H-06: rounding residue must not settle this senior.
            // Stop the page here; the claim stays live and the
            // settlement stays resumable at this cursor position.
            break;
        }
        settle_claim(&mut leg.loan, owed, paid, vault, wc.vault_key, false);
        if leg.loan.status == LoanStatus::Repaid
            || leg.loan.status == LoanStatus::ResolvedUnrecovered
        {
            any_terminal = true;
        }
        // write the senior claim back to its account
        let mut data = leg.loan_ai.try_borrow_mut_data()?;
        leg.loan.try_serialize(&mut &mut data[..])?;
        processed += 1;
    }
    Ok((processed, any_terminal))
}

/// Settle the surrendering caller's own leg (interest accrued and the
/// vault-level servicing checkpointed first — panel 11c at vault level)
/// against whatever liquid remains after the seniors. Returns the
/// amount paid to the caller.
pub fn settle_caller_leg<'info>(
    vault: &mut Vault,
    wc: &WaterfallCtx<'_, 'info>,
    caller: &mut Loan,
    caller_io: &LegIo<'info>,
    ask: u128,
) -> Result<u64> {
    accrue_interest(caller, wc.now)?;
    accrue_vault_servicing(vault, wc.servicing_bps, wc.now)?;
    let mut remaining_sol = vault.liquid_lamports;
    // u128 (H-17), same treatment as the senior legs: the payment want
    // clamps to u64 at the transfer boundary and settle_claim records
    // the true remainder.
    let outstanding = caller.principal as u128 + caller.accrued_interest;
    let attempted = if ask == 0 {
        outstanding
    } else {
        ask.min(outstanding)
    };
    let (paid, _cost) = pay_leg(
        caller,
        caller_io,
        attempted.min(u64::MAX as u128) as u64,
        &mut remaining_sol,
        vault,
        wc.vault_ai,
        wc.adapter_ai,
        wc.adapter_bump,
        wc.sink_ai,
        wc.token_program_ai,
        wc.program_id,
    )?;
    settle_claim(caller, attempted, paid, vault, wc.vault_key, true);
    caller.pending_ask = 0;
    Ok(paid)
}

/// Outstanding balance of a claim projected to `now` (interest accrued, not
/// yet checkpointed). u128 (Wonder Full fix, Dec 28, 2026 — H-17/H-21):
/// projecting a large legal claim no longer errors Overflow; callers
/// that feed SPL-amount contexts (gate projections, plan costs) clamp
/// to u64::MAX at their boundary, which preserves their semantics — a
/// leg that large is unaffordable in any u64 lamport balance anyway.
pub fn outstanding_at(loan: &Loan, now: i64) -> Result<u128> {
    let mut interest = loan.accrued_interest;
    if now > loan.last_accrual_ts && loan.principal > 0 && loan.rate_bps > 0 {
        let elapsed = (now - loan.last_accrual_ts) as u128;
        let delta = ceil_div(
            loan.principal as u128 * loan.rate_bps as u128 * elapsed,
            BPS_DENOMINATOR * SECONDS_PER_YEAR as u128,
        );
        interest = interest
            .checked_add(delta)
            .ok_or(PristineError::Overflow)?;
    }
    Ok(loan.principal as u128 + interest)
}

/// Project one leg's (paid_units, sol_spent) against `remaining_sol`,
/// mirroring `pay_leg`'s arithmetic exactly, without moving any funds:
/// full payment when the exact-output quote fits, otherwise what the
/// remaining SOL buys (which may be zero units for zero SOL spent).
/// (`pub` since Dec 31, 2026 so the Kani harness in `proofs/` can prove
/// it — visibility only, no behavior change.)
pub fn project_leg_payout(want: u64, decimals: u8, micro_rate: u64, remaining_sol: u64) -> Result<(u64, u64)> {
    if want == 0 || remaining_sol == 0 {
        return Ok((0, 0));
    }
    let full_cost = quote_sol_for_units(want, decimals, micro_rate)?;
    if full_cost <= remaining_sol {
        return Ok((want, full_cost));
    }
    let affordable = quote_units_for_sol(remaining_sol, decimals, micro_rate)?;
    let paid = affordable.min(want);
    if paid == 0 {
        return Ok((0, 0));
    }
    let cost = quote_sol_for_units(paid, decimals, micro_rate)?;
    Ok((paid, cost.min(remaining_sol)))
}

/// Project the CALLER's payout if the waterfall ran against
/// `available_sol` lamports, for the zero-recovery gate: the legs are
/// (units, decimals, micro_rate) in waterfall order — seniors first, the
/// caller's attempted amount LAST, exactly as `plan_sol_cost` receives
/// them. Seniors are projected in order with `pay_leg`'s own arithmetic;
/// the return is what the caller's leg would then be paid. Zero means the
/// surrender would pay the surrendering holder nothing.
pub fn project_caller_payout(legs: &[(u64, u8, u64)], available_sol: u64) -> Result<u64> {
    let mut remaining = available_sol;
    let (last, seniors) = legs.split_last().ok_or(PristineError::Overflow)?;
    for (units, decimals, rate) in seniors.iter() {
        let (_paid, spent) = project_leg_payout(*units, *decimals, *rate, remaining)?;
        remaining -= spent;
    }
    let (paid, _spent) = project_leg_payout(last.0, last.1, last.2, remaining)?;
    Ok(paid)
}

/// Total SOL cost of settling the given (units, decimals, micro_rate) legs
/// in full — decides immediate execution vs the pending path.
pub fn plan_sol_cost(legs: &[(u64, u8, u64)]) -> Result<u64> {
    let mut total: u64 = 0;
    for (units, decimals, rate) in legs.iter() {
        if *units > 0 {
            total = total
                .checked_add(quote_sol_for_units(*units, *decimals, *rate)?)
                .ok_or(PristineError::Overflow)?;
        }
    }
    Ok(total)
}
