use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use solana_stake_interface::{
    instruction as stake_ix,
    state::{Authorized, Lockup, StakeStateV2},
};
use anchor_spl::token::{self, Transfer};

use crate::errors::PristineError;
use crate::state::*;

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
pub fn accrue_interest(loan: &mut Loan, now: i64) {
    if now <= loan.last_accrual_ts {
        return;
    }
    if loan.principal > 0 && loan.rate_bps > 0 {
        let elapsed = (now - loan.last_accrual_ts) as u128;
        let interest = ceil_div(
            loan.principal as u128 * loan.rate_bps as u128 * elapsed,
            BPS_DENOMINATOR * SECONDS_PER_YEAR as u128,
        );
        loan.accrued_interest = loan.accrued_interest.saturating_add(interest as u64);
    }
    loan.last_accrual_ts = now;
}

/// Servicing accrues on the loan's SOL basis at the protocol's servicing
/// rate, actual/365 rounded up, into a per-claim SOL ledger. The ledger is
/// never part of a lender's claim and is never netted out of a loan-currency
/// payment; it is drawn from collateral at the borrower's settlement touches.
pub fn accrue_servicing(loan: &mut Loan, vault: &mut Vault, servicing_bps: u16, now: i64) {
    if now <= loan.last_servicing_ts {
        return;
    }
    if loan.servicing_basis_lamports > 0 && servicing_bps > 0 {
        let elapsed = (now - loan.last_servicing_ts) as u128;
        let amt = ceil_div(
            loan.servicing_basis_lamports as u128 * servicing_bps as u128 * elapsed,
            BPS_DENOMINATOR * SECONDS_PER_YEAR as u128,
        ) as u64;
        if amt > 0 {
            loan.accrued_servicing_lamports =
                loan.accrued_servicing_lamports.saturating_add(amt);
            vault.servicing_outstanding_lamports =
                vault.servicing_outstanding_lamports.saturating_add(amt);
        }
    }
    loan.last_servicing_ts = now;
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

/// Draw this loan's accrued servicing from the vault's liquid SOL to the fee
/// recipient, capped at the accrued amount and at what is liquid. If liquid
/// is short (collateral staked), the remainder stays in the ledger.
pub fn settle_servicing<'a>(
    loan: &mut Loan,
    vault: &mut Vault,
    vault_ai: &AccountInfo<'a>,
    fee_recipient_ai: &AccountInfo<'a>,
) -> Result<u64> {
    let owed = loan
        .accrued_servicing_lamports
        .saturating_sub(loan.servicing_paid_lamports);
    let pay = owed.min(vault.liquid_lamports);
    if pay > 0 {
        transfer_lamports(vault_ai, fee_recipient_ai, pay)?;
        loan.servicing_paid_lamports = loan
            .servicing_paid_lamports
            .checked_add(pay)
            .ok_or(PristineError::Overflow)?;
        vault.servicing_outstanding_lamports = vault
            .servicing_outstanding_lamports
            .saturating_sub(pay);
        vault.liquid_lamports = vault
            .liquid_lamports
            .checked_sub(pay)
            .ok_or(PristineError::InsufficientLiquid)?;
        emit!(ServicingSettled {
            vault: loan.vault,
            loan_id: loan.loan_id,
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
    Ok(ceil_div(num, denom) as u64)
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
    Ok((num / micro_rate as u128) as u64)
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
    amount: u64,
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
    // 1+2. system create_account (funded by the borrower) + Stake-program
    // initialize, both from the stake interface's instruction pair.
    let create_ixs = stake_ix::create_account(
        &borrower_ai.key(),
        &stake_key,
        &authorized,
        &Lockup::default(),
        amount,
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
fn apply_settlement(loan: &mut Loan, settled: u64) {
    let interest_part = settled.min(loan.accrued_interest);
    loan.accrued_interest -= interest_part;
    loan.principal -= settled - interest_part;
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
/// balance, set its end status, and update the vault's rep counters.
fn settle_claim(
    loan: &mut Loan,
    owed: u64,
    paid: u64,
    vault: &mut Vault,
    vault_key: Pubkey,
    is_caller: bool,
) {
    let shortfall = owed - paid;
    apply_settlement(loan, paid + shortfall);
    if shortfall > 0 {
        if !loan.is_fee_claim {
            vault.loans_shorted = vault.loans_shorted.saturating_add(1);
        }
        vault.total_shortfall = vault
            .total_shortfall
            .saturating_add(shortfall as u128);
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
        if shortfall == 0 && !loan.is_fee_claim {
            // a claim the waterfall paid in full is a full repayment for
            // the borrower's public rep record, same as the repay path
            vault.loans_fully_repaid = vault.loans_fully_repaid.saturating_add(1);
        }
        if is_caller {
            // instrument extinguished: consumed by the vault
            loan.holder = vault_key;
        }
        vault.outstanding_loans = vault.outstanding_loans.saturating_sub(1);
    } else {
        // balance remains (partial surrender of part of the claim): the
        // instrument stays live with its holder
        loan.status = LoanStatus::Active;
    }
}

/// Run the senior-first waterfall for a surrender of the caller's claim with
/// ask `ask` (0 = the full claim). Seniors must already be validated and
/// sorted ascending by (rank, loan_id); each is attempted in full before the
/// next. Attempted claims that cannot be paid in full are settled
/// terminally (unpaid attempted remainder = recorded shortfall, written
/// off). Claims junior to the caller are never touched. Pays out of the
/// vault's CURRENT liquid lamports only. Returns the amount paid to the
/// caller.
#[allow(clippy::too_many_arguments)]
pub fn run_waterfall<'a>(
    vault: &mut Vault,
    vault_ai: &AccountInfo<'a>,
    vault_key: Pubkey,
    adapter_ai: &AccountInfo<'a>,
    adapter_bump: u8,
    sink_ai: &AccountInfo<'a>,
    token_program_ai: &AccountInfo<'a>,
    program_id: &Pubkey,
    caller: &mut Loan,
    caller_io: &LegIo<'a>,
    seniors: &mut [ClaimLeg<'a>],
    ask: u64,
    now: i64,
) -> Result<u64> {
    accrue_interest(caller, now);
    for leg in seniors.iter_mut() {
        accrue_interest(&mut leg.loan, now);
    }
    let mut remaining_sol = vault.liquid_lamports;

    for leg in seniors.iter_mut() {
        let owed = leg
            .loan
            .principal
            .checked_add(leg.loan.accrued_interest)
            .ok_or(PristineError::Overflow)?;
        if owed == 0 {
            continue;
        }
        let (paid, _cost) = pay_leg(
            &leg.loan,
            &leg.io,
            owed,
            &mut remaining_sol,
            vault,
            vault_ai,
            adapter_ai,
            adapter_bump,
            sink_ai,
            token_program_ai,
            program_id,
        )?;
        settle_claim(&mut leg.loan, owed, paid, vault, vault_key, false);
        // write the senior claim back to its account
        let mut data = leg.loan_ai.try_borrow_mut_data()?;
        leg.loan.try_serialize(&mut &mut data[..])?;
    }

    let outstanding = caller
        .principal
        .checked_add(caller.accrued_interest)
        .ok_or(PristineError::Overflow)?;
    let attempted = if ask == 0 {
        outstanding
    } else {
        ask.min(outstanding)
    };
    let (paid, _cost) = pay_leg(
        caller,
        caller_io,
        attempted,
        &mut remaining_sol,
        vault,
        vault_ai,
        adapter_ai,
        adapter_bump,
        sink_ai,
        token_program_ai,
        program_id,
    )?;
    settle_claim(caller, attempted, paid, vault, vault_key, true);
    caller.pending_ask = 0;
    Ok(paid)
}

/// Outstanding balance of a claim projected to `now` (interest accrued, not
/// yet checkpointed).
pub fn outstanding_at(loan: &Loan, now: i64) -> u64 {
    let mut interest = loan.accrued_interest;
    if now > loan.last_accrual_ts && loan.principal > 0 && loan.rate_bps > 0 {
        let elapsed = (now - loan.last_accrual_ts) as u128;
        let delta = ceil_div(
            loan.principal as u128 * loan.rate_bps as u128 * elapsed,
            BPS_DENOMINATOR * SECONDS_PER_YEAR as u128,
        );
        interest = interest.saturating_add(delta as u64);
    }
    loan.principal.saturating_add(interest)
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
