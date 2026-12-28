use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub mod errors;
pub mod logic;
pub mod state;

use errors::PristineError;
use logic::*;
use state::*;

declare_id!("4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu");

/// Pristine Sol — perpetual SOL-collateral credit, the Solana-native port of
/// Pristine Cash. No price is read anywhere in this program and no
/// instruction can force a sale of collateral because a price moved:
/// enforcement exists only as a claim holder presenting their claim to the
/// vault after that claim's own borrower-set lockout has run out.
#[program]
pub mod pristine_sol {
    use super::*;

    // ------------------------------------------------------------ protocol

    pub fn initialize_protocol(
        ctx: Context<InitializeProtocol>,
        fee_recipient: Pubkey,
        validator_vote: Pubkey,
    ) -> Result<()> {
        require_upgrade_authority(
            ctx.remaining_accounts.first(),
            &ctx.accounts.authority.key(),
            ctx.program_id,
        )?;
        let protocol = &mut ctx.accounts.protocol;
        protocol.authority = ctx.accounts.authority.key();
        protocol.fee_recipient = fee_recipient;
        protocol.validator_vote = validator_vote;
        // Clean stack: initial values ARE the hard maximums.
        protocol.origination_bps = MAX_ORIGINATION_BPS;
        protocol.servicing_bps = MAX_SERVICING_BPS;
        protocol.staking_spread_bps = MAX_STAKING_SPREAD_BPS;
        protocol.bump = ctx.bumps.protocol;
        emit!(ProtocolInitialized {
            authority: protocol.authority,
            fee_recipient,
            validator_vote,
        });
        Ok(())
    }

    /// The fee ratchet: every value may only move DOWN from its current
    /// setting (and never above the clean-stack maximum). A raise — including
    /// raising back after a lowering — fails.
    pub fn update_fees(
        ctx: Context<UpdateFees>,
        origination_bps: u16,
        servicing_bps: u16,
        staking_spread_bps: u16,
    ) -> Result<()> {
        let protocol = &mut ctx.accounts.protocol;
        for (new, current, cap) in [
            (origination_bps, protocol.origination_bps, MAX_ORIGINATION_BPS),
            (servicing_bps, protocol.servicing_bps, MAX_SERVICING_BPS),
            (
                staking_spread_bps,
                protocol.staking_spread_bps,
                MAX_STAKING_SPREAD_BPS,
            ),
        ] {
            require!(new <= cap, PristineError::FeeAboveCap);
            require!(new <= current, PristineError::FeeRaiseNotAllowed);
        }
        protocol.origination_bps = origination_bps;
        protocol.servicing_bps = servicing_bps;
        protocol.staking_spread_bps = staking_spread_bps;
        emit!(FeesUpdated {
            origination_bps,
            servicing_bps,
            staking_spread_bps,
        });
        Ok(())
    }

    pub fn set_validator(ctx: Context<AdminProtocol>, validator_vote: Pubkey) -> Result<()> {
        ctx.accounts.protocol.validator_vote = validator_vote;
        Ok(())
    }

    pub fn set_fee_recipient(ctx: Context<AdminProtocol>, fee_recipient: Pubkey) -> Result<()> {
        ctx.accounts.protocol.fee_recipient = fee_recipient;
        Ok(())
    }

    // ------------------------------------------------------------ adapter

    pub fn initialize_adapter(ctx: Context<InitializeAdapter>) -> Result<()> {
        require_upgrade_authority(
            ctx.remaining_accounts.first(),
            &ctx.accounts.authority.key(),
            ctx.program_id,
        )?;
        let adapter = &mut ctx.accounts.adapter;
        adapter.authority = ctx.accounts.authority.key();
        adapter.bump = ctx.bumps.adapter;
        Ok(())
    }

    pub fn init_adapter_holdings(ctx: Context<InitAdapterHoldings>) -> Result<()> {
        // A mint with a freeze authority can have the adapter's holdings
        // (or a payee) frozen, bricking every waterfall leg behind it —
        // refuse such mints at the adapter seam (panel 15).
        require!(
            ctx.accounts.mint.freeze_authority.is_none(),
            PristineError::MintHasFreezeAuthority
        );
        Ok(())
    }

    pub fn set_rate(ctx: Context<SetRate>, micro_lamports_per_whole_token: u64) -> Result<()> {
        require!(
            micro_lamports_per_whole_token > 0,
            PristineError::RateNotSet
        );
        // Sane bound (panel 14): the rate prices every waterfall leg, so
        // it is capped like every other protocol dial.
        require!(
            micro_lamports_per_whole_token <= MAX_ADAPTER_RATE_MICRO,
            PristineError::RateTooHigh
        );
        require!(
            ctx.accounts.mint.freeze_authority.is_none(),
            PristineError::MintHasFreezeAuthority
        );
        let rate = &mut ctx.accounts.rate;
        rate.mint = ctx.accounts.mint.key();
        rate.micro_lamports_per_whole_token = micro_lamports_per_whole_token;
        rate.updated_at = ctx.accounts.clock.unix_timestamp;
        rate.bump = ctx.bumps.rate;
        Ok(())
    }

    /// Authority-only exit for the adapter sink (panel 14): mock-adapter
    /// sale proceeds accumulate in the sink PDA; this is the route that
    /// lets the adapter authority withdraw them. While the mock lives,
    /// proceeds are never trapped.
    pub fn withdraw_adapter_sink(ctx: Context<WithdrawAdapterSink>, amount: u64) -> Result<()> {
        require!(amount > 0, PristineError::ZeroAmount);
        let bump = ctx.bumps.adapter_sink;
        let seeds: &[&[u8]] = &[b"adapter_sink", &[bump]];
        let signer_seeds: &[&[&[u8]]] = &[seeds];
        let cpi_ctx = CpiContext::new_with_signer(
            ctx.accounts.system_program.to_account_info(),
            anchor_lang::system_program::Transfer {
                from: ctx.accounts.adapter_sink.to_account_info(),
                to: ctx.accounts.destination.to_account_info(),
            },
            signer_seeds,
        );
        anchor_lang::system_program::transfer(cpi_ctx, amount)?;
        emit!(AdapterSinkWithdrawn {
            adapter: ctx.accounts.adapter.key(),
            to: ctx.accounts.destination.key(),
            amount,
        });
        Ok(())
    }

    /// Manage the protocol mint allowlist (panel 15). While the list is
    /// empty every mint is allowed; once non-empty, only listed mints
    /// may be posted or funded.
    pub fn set_mint_allowance(
        ctx: Context<AdminProtocol>,
        mint: Pubkey,
        allowed: bool,
    ) -> Result<()> {
        let protocol = &mut ctx.accounts.protocol;
        if allowed {
            if !protocol.allowed_mints.contains(&mint) {
                require!(protocol.allowed_mints.len() < 32, PristineError::AllowlistFull);
                protocol.allowed_mints.push(mint);
            }
        } else {
            protocol.allowed_mints.retain(|m| *m != mint);
        }
        emit!(MintAllowanceSet { mint, allowed });
        Ok(())
    }

    // ------------------------------------------------------------ vault

    pub fn create_vault(ctx: Context<CreateVault>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.borrower = ctx.accounts.borrower.key();
        vault.bump = ctx.bumps.vault;
        let vault_key = vault.key();
        let index = &mut ctx.accounts.claim_index;
        index.vault = vault_key;
        index.bump = ctx.bumps.claim_index;
        emit!(VaultCreated {
            vault: vault_key,
            borrower: vault.borrower,
        });
        Ok(())
    }

    /// Deposit SOL collateral. Whole tranches of the post-deposit liquid
    /// balance are delegated to the protocol validator IN THE SAME
    /// instruction — all collateral auto-stakes on deposit. The sub-tranche
    /// remainder stays liquid. While a surrender pends on the vault, the
    /// staking step is frozen (deposit still lands, as liquid).
    ///
    /// Tranche math (panel 9): the DELEGATED target is the tranche
    /// multiple of the combined post-deposit balance minus what is
    /// already delegated, so sub-tranche deposits accumulate toward the
    /// next full tranche. Each new stake account is funded with
    /// tranche + its rent-exempt reserve, so the delegated amount itself
    /// meets the Stake program's minimum delegation — a deposit forming
    /// exactly one tranche no longer reverts. If this deposit plus the
    /// liquid already in the vault cannot cover tranche + rent, nothing
    /// stakes this time and the whole deposit lands liquid.
    ///
    /// Funding route: the stake account's create_account is funded by
    /// the borrower out of this deposit; any shortfall (the part of the
    /// tranche that comes from lamports already sitting in the vault) is
    /// topped up from the vault by direct lamport move before the
    /// account is initialized and delegated (see
    /// create_and_delegate_stake).
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, PristineError::ZeroAmount);
        // Servicing checkpoint BEFORE the balance moves: the interval
        // up to now is priced on the collateral that was actually there
        // during it; from this deposit on, the stepped-up balance is
        // the basis (owner correction, Dec 27 2026 — vault-level basis).
        accrue_vault_servicing(
            &mut ctx.accounts.vault,
            ctx.accounts.protocol.servicing_bps,
            ctx.accounts.clock.unix_timestamp,
        )?;
        let vault_key = ctx.accounts.vault.key();
        let borrower_key = ctx.accounts.borrower.key();

        let mut staked_amount = 0u64;
        let mut staked_position: Option<u64> = None;

        // Decide the staking split BEFORE moving any SOL.
        let frozen = ctx.accounts.vault.pending_loan_id.is_some();
        let projected_liquid = ctx
            .accounts
            .vault
            .liquid_lamports
            .checked_add(amount)
            .ok_or(PristineError::Overflow)?;
        let rent_min = ctx.accounts.rent.minimum_balance(STAKE_ACCOUNT_SPACE);
        let desired_delegated_total = (projected_liquid / STAKE_TRANCHE_LAMPORTS)
            .checked_mul(STAKE_TRANCHE_LAMPORTS)
            .ok_or(PristineError::Overflow)?;
        let new_delegated = if frozen {
            0
        } else {
            desired_delegated_total.saturating_sub(ctx.accounts.vault.delegated_lamports)
        };
        // Lamports that must land in the new stake account: the newly
        // delegated tranche(s) plus one rent-exempt reserve.
        let mut stake_funded = 0u64;
        let mut from_borrower = 0u64;
        let mut from_vault = 0u64;
        if new_delegated > 0 {
            let fund_needed = new_delegated
                .checked_add(rent_min)
                .ok_or(PristineError::Overflow)?;
            if fund_needed <= projected_liquid {
                from_borrower = fund_needed.min(amount);
                from_vault = fund_needed - from_borrower;
                stake_funded = fund_needed;
            }
        }

        // SOL in: the liquid remainder moves borrower -> vault PDA. The
        // staked tranche (if any) is funded by the borrower straight into
        // the stake account inside create_and_delegate_stake below, plus
        // the vault top-up from lamports already held.
        let liquid_in = amount - from_borrower;
        if liquid_in > 0 {
            let cpi_ctx = CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.borrower.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            );
            anchor_lang::system_program::transfer(cpi_ctx, liquid_in)?;
        }
        ctx.accounts.vault.liquid_lamports = projected_liquid
            .checked_sub(stake_funded)
            .ok_or(PristineError::InsufficientLiquid)?;

        if stake_funded > 0 {
            let position_id = ctx.accounts.vault.stake_position_count;

            // --- validate the stake-position record PDA and create it
            let pos_id_bytes = position_id.to_le_bytes();
            let (expected_pos, pos_bump) = Pubkey::find_program_address(
                &[b"stake_pos", vault_key.as_ref(), pos_id_bytes.as_ref()],
                ctx.program_id,
            );
            require_keys_eq!(
                ctx.accounts.stake_position.key(),
                expected_pos,
                PristineError::InvalidLoanAccount
            );
            {
                let pos_ai = ctx.accounts.stake_position.to_account_info();
                require!(
                    pos_ai.data_is_empty() && pos_ai.lamports() == 0,
                    PristineError::StakePositionStateMismatch
                );
                let space = 8 + StakePosition::INIT_SPACE;
                let rent_lamports = ctx.accounts.rent.minimum_balance(space);
                let pos_seeds: &[&[u8]] = &[
                    b"stake_pos",
                    vault_key.as_ref(),
                    pos_id_bytes.as_ref(),
                    &[pos_bump],
                ];
                let create_ix = anchor_lang::solana_program::system_instruction::create_account(
                    &borrower_key,
                    &expected_pos,
                    rent_lamports,
                    space as u64,
                    ctx.program_id,
                );
                anchor_lang::solana_program::program::invoke_signed(
                    &create_ix,
                    &[
                        ctx.accounts.borrower.to_account_info(),
                        pos_ai.clone(),
                        ctx.accounts.system_program.to_account_info(),
                    ],
                    &[pos_seeds],
                )?;
                let position = StakePosition {
                    vault: vault_key,
                    position_id,
                    stake_account: ctx.accounts.stake_account.key(),
                    principal_lamports: stake_funded,
                    delegated_lamports: new_delegated,
                    state: StakePositionState::Delegated,
                    bump: pos_bump,
                    stake_bump: 0, // filled below
                };
                let mut data = pos_ai.try_borrow_mut_data()?;
                position.try_serialize(&mut &mut data[..])?;
            }

            // --- validate the stake-account PDA
            let (expected_stake, stake_bump) = Pubkey::find_program_address(
                &[b"stake_acct", vault_key.as_ref(), pos_id_bytes.as_ref()],
                ctx.program_id,
            );
            require_keys_eq!(
                ctx.accounts.stake_account.key(),
                expected_stake,
                PristineError::InvalidLoanAccount
            );
            require!(
                ctx.accounts.stake_account.data_is_empty()
                    && ctx.accounts.stake_account.lamports() == 0,
                PristineError::StakePositionStateMismatch
            );
            require_keys_eq!(
                ctx.accounts.validator_vote.key(),
                ctx.accounts.protocol.validator_vote,
                PristineError::InvalidLoanAccount
            );

            // --- create + initialize + delegate the stake account
            let vault_bump = ctx.accounts.vault.bump;
            let borrower_bytes = borrower_key;
            let vault_seeds: &[&[u8]] = &[b"vault", borrower_bytes.as_ref(), &[vault_bump]];
            let stake_seeds: &[&[u8]] = &[
                b"stake_acct",
                vault_key.as_ref(),
                pos_id_bytes.as_ref(),
                &[stake_bump],
            ];
            let signer_seeds: &[&[&[u8]]] = &[vault_seeds, stake_seeds];
            create_and_delegate_stake(
                &ctx.accounts.borrower.to_account_info(),
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.stake_account.to_account_info(),
                &ctx.accounts.validator_vote.to_account_info(),
                from_borrower,
                from_vault,
                &ctx.accounts.rent.to_account_info(),
                &ctx.accounts.clock.to_account_info(),
                &ctx.accounts.stake_history.to_account_info(),
                &ctx.accounts.stake_config.to_account_info(),
                &ctx.accounts.system_program.to_account_info(),
                &ctx.accounts.stake_program.to_account_info(),
                signer_seeds,
            )?;

            // record the stake bump on the position record
            {
                let pos_ai = ctx.accounts.stake_position.to_account_info();
                let mut position =
                    StakePosition::try_deserialize(&mut &pos_ai.data.borrow()[..])?;
                position.stake_bump = stake_bump;
                let mut data = pos_ai.try_borrow_mut_data()?;
                position.try_serialize(&mut &mut data[..])?;
            }

            let vault = &mut ctx.accounts.vault;
            vault.staked_lamports = vault
                .staked_lamports
                .checked_add(stake_funded)
                .ok_or(PristineError::Overflow)?;
            vault.delegated_lamports = vault
                .delegated_lamports
                .checked_add(new_delegated)
                .ok_or(PristineError::Overflow)?;
            vault.stake_position_count = vault
                .stake_position_count
                .checked_add(1)
                .ok_or(PristineError::Overflow)?;
            staked_amount = stake_funded;
            staked_position = Some(position_id);
        }

        emit!(Deposited {
            vault: vault_key,
            borrower: borrower_key,
            amount,
            staked_amount,
            position_id: staked_position,
        });
        Ok(())
    }

    /// Debt-free withdrawal of liquid collateral. Accrued servicing is
    /// settled to the fee recipient first (drawn from liquid, capped at the
    /// accrued aggregate), then the borrower withdraws. The aggregate is
    /// complete by construction: withdrawal requires zero outstanding
    /// loans, and the terminal settlement that closed the last loan
    /// checkpointed the vault-level accrual up to that moment (panel
    /// 11a/11c at vault level), so no final interval is stranded here.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        require!(amount > 0, PristineError::ZeroAmount);
        let vault_ai = ctx.accounts.vault.to_account_info();
        let vault = &mut ctx.accounts.vault;
        require!(vault.outstanding_loans == 0, PristineError::DebtOutstanding);

        let mut servicing_paid = 0u64;
        if vault.servicing_outstanding_lamports > 0 {
            let pay = vault
                .servicing_outstanding_lamports
                .min(vault.liquid_lamports);
            if pay > 0 {
                transfer_lamports(
                    &vault_ai,
                    &ctx.accounts.fee_recipient.to_account_info(),
                    pay,
                )?;
                vault.servicing_outstanding_lamports -= pay;
                vault.liquid_lamports -= pay;
                servicing_paid = pay;
                emit!(ServicingSettled {
                    vault: vault.key(),
                    loan_id: u64::MAX,
                    amount_lamports: pay,
                });
            }
        }
        require!(
            amount <= vault.liquid_lamports,
            PristineError::InsufficientLiquid
        );
        transfer_lamports(
            &vault_ai,
            &ctx.accounts.borrower.to_account_info(),
            amount,
        )?;
        vault.liquid_lamports -= amount;
        emit!(Withdrawn {
            vault: vault.key(),
            borrower: vault.borrower,
            amount,
            servicing_paid,
        });
        Ok(())
    }

    // ------------------------------------------------------------ offers

    /// The borrower posts terms on their own vault. The term sheet is
    /// exactly: currency, amount, rate, lockout years.
    pub fn post_offer(
        ctx: Context<PostOffer>,
        currency_mint: Pubkey,
        amount: u64,
        rate_bps: u32,
        lockout_years: u32,
        expires_at: i64,
    ) -> Result<()> {
        require!(amount >= MIN_LOAN_AMOUNT, PristineError::AmountBelowMinimum);
        require!(rate_bps <= MAX_RATE_BPS, PristineError::RateTooHigh);
        require!(lockout_years <= MAX_LOCKOUT_YEARS, PristineError::LockoutTooLong);
        // An already-expired offer can never be funded; refuse it at
        // posting instead of letting it sit open forever (panel 13).
        let now = ctx.accounts.clock.unix_timestamp;
        require!(
            expires_at == 0 || expires_at > now,
            PristineError::OfferExpired
        );
        // Protocol mint allowlist (panel 15): empty list = all mints.
        let allowed = &ctx.accounts.protocol.allowed_mints;
        require!(
            allowed.is_empty() || allowed.contains(&currency_mint),
            PristineError::MintNotAllowed
        );
        let offer = &mut ctx.accounts.offer;
        let vault = &mut ctx.accounts.vault;
        offer.vault = vault.key();
        offer.offer_id = vault.offer_count;
        offer.currency_mint = currency_mint;
        offer.amount = amount;
        offer.rate_bps = rate_bps;
        offer.lockout_years = lockout_years;
        offer.expires_at = expires_at;
        offer.open = true;
        offer.bump = ctx.bumps.offer;
        vault.offer_count = vault
            .offer_count
            .checked_add(1)
            .ok_or(PristineError::Overflow)?;
        emit!(OfferPosted {
            vault: offer.vault,
            offer_id: offer.offer_id,
            borrower: vault.borrower,
            currency_mint,
            amount,
            rate_bps,
            lockout_years,
        });
        Ok(())
    }

    pub fn cancel_offer(ctx: Context<CancelOffer>) -> Result<()> {
        let offer = &mut ctx.accounts.offer;
        require!(offer.open, PristineError::OfferClosed);
        offer.open = false;
        emit!(OfferCancelled {
            vault: offer.vault,
            offer_id: offer.offer_id,
        });
        Ok(())
    }

    /// A lender funds the borrower's posted terms, unchanged. Funding takes
    /// no term parameters: the lender disburses exactly the posted amount,
    /// and the origination fee is netted out of that funding as it passes
    /// through — the fee recipient receives the fee and the borrower
    /// receives amount − fee, in the same transaction (owner ruling,
    /// Dec 27, 2026). Funding requires nothing from the borrower beyond
    /// their posted offer: no fee payment, no SPL delegate, no signature.
    /// The loan's principal (the repayment obligation) stays the full
    /// posted amount; the fee is a funding haircut, not a reduction.
    pub fn fund_offer(ctx: Context<FundOffer>) -> Result<()> {
        let offer = &mut ctx.accounts.offer;
        require!(offer.open, PristineError::OfferClosed);
        let now = ctx.accounts.clock.unix_timestamp;
        require!(
            offer.expires_at == 0 || now <= offer.expires_at,
            PristineError::OfferExpired
        );
        let amount = offer.amount;
        let protocol = &ctx.accounts.protocol;
        // Mint allowlist is enforced at funding as well as posting, so
        // an offer posted before a mint was delisted cannot be funded.
        require!(
            protocol.allowed_mints.is_empty()
                || protocol.allowed_mints.contains(&offer.currency_mint),
            PristineError::MintNotAllowed
        );

        // origination fee: netted out of the funding as it passes through
        // (owner ruling, Dec 27, 2026). Same bps-ceil computation as
        // before; the source is the funding itself, never the borrower.
        let fee = if protocol.origination_bps > 0 {
            u64::try_from(ceil_div(
                amount as u128 * protocol.origination_bps as u128,
                BPS_DENOMINATOR,
            ))
            .map_err(|_| PristineError::Overflow)?
        } else {
            0
        };

        // principal net of the fee: lender -> borrower (amount − fee)
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.lender_token.to_account_info(),
                    to: ctx.accounts.borrower_token.to_account_info(),
                    authority: ctx.accounts.lender.to_account_info(),
                },
            ),
            amount
                .checked_sub(fee)
                .ok_or(PristineError::Overflow)?,
        )?;

        // the fee slice of the same funding: lender -> fee recipient
        if fee > 0 {
            token::transfer(
                CpiContext::new(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.lender_token.to_account_info(),
                        to: ctx.accounts.fee_token.to_account_info(),
                        authority: ctx.accounts.lender.to_account_info(),
                    },
                ),
                fee,
            )?;
        }

        // NOTE: no servicing basis is computed at funding (owner
        // correction, Dec 27 2026). Servicing is vault-level on the
        // entire collateral balance; the adapter rate quote that used
        // to price a per-loan basis at funding is gone. The `rate`
        // account stays in this instruction's account list for client
        // compatibility and is not read here.
        let unlock_time = now
            .checked_add(
                (offer.lockout_years as i64)
                    .checked_mul(SECONDS_PER_YEAR)
                    .ok_or(PristineError::Overflow)?,
            )
            .ok_or(PristineError::Overflow)?;

        let loan = &mut ctx.accounts.loan;
        let vault = &mut ctx.accounts.vault;
        loan.vault = vault.key();
        loan.loan_id = vault.loan_count;
        loan.rank = vault.loan_count;
        loan.borrower = vault.borrower;
        loan.lender = ctx.accounts.lender.key();
        loan.holder = ctx.accounts.lender.key();
        loan.currency_mint = offer.currency_mint;
        loan.currency_decimals = ctx.accounts.mint.decimals;
        loan.principal = amount;
        loan.rate_bps = offer.rate_bps;
        loan.funded_at = now;
        loan.unlock_time = unlock_time;
        loan.accrued_interest = 0;
        loan.last_accrual_ts = now;
        loan.status = LoanStatus::Active;
        loan.pending_ask = 0;
        loan.pending_senior_settled = false;
        loan.bump = ctx.bumps.loan;

        let loan_id = loan.loan_id;
        offer.open = false;
        // Servicing checkpoint BEFORE this loan joins the active count:
        // on a vault's first funding this starts the accrual clock at
        // the funding moment (nothing accrued before it, however long
        // collateral sat deposited); on later fundings it closes the
        // interval at the count/balance that held during it.
        accrue_vault_servicing(vault, protocol.servicing_bps, now)?;
        // Append to the vault's ordered claim index: funding order IS
        // priority order (rank == loan_id, assigned sequentially), and
        // the index is what later proves seniority completeness.
        {
            let index = &mut ctx.accounts.claim_index;
            // Monotonic append (Wonder Full fix, Dec 28, 2026 — H-19b):
            // this used to require len == loan_id, which welded the
            // index to lifetime loan count. Terminal entries can now be
            // removed by `compact_claim_index`, so the invariant is
            // what seniority actually needs: ids strictly increase
            // along the index (funding order == priority order), and
            // the new id — the vault's next sequential id — exceeds
            // every surviving entry.
            require!(
                index.loan_ids.last().map_or(true, |last| *last < loan_id),
                PristineError::InvalidLoanAccount
            );
            require!(
                index.loan_ids.len() < MAX_INDEXED_CLAIMS,
                PristineError::IndexFull
            );
            index.loan_ids.push(loan_id);
        }
        vault.loan_count = vault
            .loan_count
            .checked_add(1)
            .ok_or(PristineError::Overflow)?;
        vault.loans_taken = vault
            .loans_taken
            .checked_add(1)
            .ok_or(PristineError::Overflow)?;
        vault.outstanding_loans = vault
            .outstanding_loans
            .checked_add(1)
            .ok_or(PristineError::Overflow)?;

        emit!(OfferFunded {
            vault: vault.key(),
            offer_id: offer.offer_id,
            loan_id,
            borrower: vault.borrower,
            lender: loan.lender,
            currency_mint: loan.currency_mint,
            amount,
            rate_bps: loan.rate_bps,
            lockout_years: offer.lockout_years,
            unlock_time,
            origination_fee: fee,
        });
        Ok(())
    }

    // ------------------------------------------------------------ repayment

    /// Direct repayment of a claim, in the loan currency, paid to the
    /// claim's CURRENT holder. Interest settles first. The borrower's
    /// accrued vault-level servicing is drawn from liquid collateral in
    /// the same transaction (never netted out of the payment — the payment
    /// arrives whole). Repaying a pending claim in full auto-satisfies the
    /// pending surrender.
    pub fn repay(ctx: Context<Repay>, amount: u64) -> Result<()> {
        require!(amount > 0, PristineError::ZeroAmount);
        let now = ctx.accounts.clock.unix_timestamp;
        let loan = &mut ctx.accounts.loan;
        require!(
            loan.status == LoanStatus::Active || loan.status == LoanStatus::PendingSurrender,
            PristineError::LoanNotActive
        );
        // Borrower-only repayment, matching the EVM side's onlyBorrower
        // (panel 12): a third party can no longer repay someone else's
        // loan — in particular it cannot unilaterally satisfy (cancel
        // out) a pending surrender by paying the claim in full.
        require_keys_eq!(
            ctx.accounts.payer.key(),
            loan.borrower,
            PristineError::NotBorrower
        );
        let servicing_bps = ctx.accounts.protocol.servicing_bps;
        let vault_ai = ctx.accounts.vault.to_account_info();
        let fee_ai = ctx.accounts.fee_recipient.to_account_info();
        {
            let vault = &mut ctx.accounts.vault;
            accrue_interest(loan, now)?;
            // Vault-level servicing: checkpoint the accrual to this
            // moment (on the entire collateral, while this loan is
            // still active), then draw the aggregate from liquid
            // collateral in the same transaction.
            accrue_vault_servicing(vault, servicing_bps, now)?;
            settle_vault_servicing(vault, &vault_ai, &fee_ai, loan.loan_id)?;
        }

        // Debt is u128 (Wonder Full fix, Dec 28, 2026 — H-17): the
        // payment is a u64 SPL amount, so the applied amount is the
        // payment clamped by the debt, computed wide and narrowed
        // only for the transfer (applied <= amount always fits u64).
        let debt = loan.principal as u128 + loan.accrued_interest;
        let applied_wide = (amount as u128).min(debt);
        let applied = applied_wide as u64;
        require!(applied > 0, PristineError::ZeroAmount);
        let interest_portion = applied_wide.min(loan.accrued_interest);
        let principal_portion = (applied_wide - interest_portion) as u64;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.payer_token.to_account_info(),
                    to: ctx.accounts.holder_token.to_account_info(),
                    authority: ctx.accounts.payer.to_account_info(),
                },
            ),
            applied,
        )?;

        loan.accrued_interest -= interest_portion;
        loan.principal -= principal_portion;
        let fully = loan.principal == 0 && loan.accrued_interest == 0;
        let holder = loan.holder;
        let loan_id = loan.loan_id;
        let borrower = loan.borrower;
        if fully {
            let was_pending = loan.status == LoanStatus::PendingSurrender;
            loan.status = LoanStatus::Repaid;
            loan.pending_senior_settled = false;
            // Burn-on-repayment (owner, Dec 28, 2026): the claim
            // instrument is consumed by the vault in the same
            // instruction that pays the loan in full, whoever held it.
            loan.holder = loan.vault;
            let vault = &mut ctx.accounts.vault;
            vault.outstanding_loans = vault.outstanding_loans.saturating_sub(1);
            vault.loans_fully_repaid = vault.loans_fully_repaid.saturating_add(1);
            if was_pending {
                vault.pending_loan_id = None;
                vault.pending_cursor = 0;
                ctx.accounts.claim_index.clear_snapshots();
            }
        }
        ctx.accounts.vault.total_repaid = ctx
            .accounts
            .vault
            .total_repaid
            .checked_add(applied_wide)
            .ok_or(PristineError::Overflow)?;
        emit!(Repayment {
            vault: loan.vault,
            borrower,
            loan_id,
            payer: ctx.accounts.payer.key(),
            holder,
            amount: applied,
            interest_portion: interest_portion as u64,
            principal_portion,
            fully_repaid: fully,
        });
        Ok(())
    }

    /// Collateral-funded repayment of the SENIOR claim only: the vault
    /// sells its own SOL through the adapter and pays the senior holder,
    /// bounded by the borrower's maximum SOL input.
    ///
    /// Remaining accounts: the loan account of EVERY claim ahead of this
    /// one in the vault's claim index, in index order. The set is proven
    /// complete against the index (panel 1) — omitting a senior is a
    /// hard error, not a silent pass — and any still-Active senior
    /// blocks the repayment. While a surrender pends on the vault this
    /// instruction refuses outright (panel 3): collateral may not be
    /// drained ahead of the pending waterfall.
    pub fn repay_from_collateral(
        ctx: Context<RepayFromCollateral>,
        currency_amount: u64,
        max_sol_in: u64,
    ) -> Result<()> {
        require!(currency_amount > 0, PristineError::ZeroAmount);
        require!(
            ctx.accounts.vault.pending_loan_id.is_none(),
            PristineError::PendingCallExists
        );
        let now = ctx.accounts.clock.unix_timestamp;
        let vault_key = ctx.accounts.vault.key();
        let caller_pos = {
            let index = &ctx.accounts.claim_index;
            require_keys_eq!(index.vault, vault_key, PristineError::WrongVault);
            index
                .loan_ids
                .iter()
                .position(|id| *id == ctx.accounts.loan.loan_id)
                .ok_or(PristineError::InvalidLoanAccount)?
        };
        let priors = parse_prior_loans(
            ctx.remaining_accounts,
            &ctx.accounts.claim_index.loan_ids[..caller_pos],
            ctx.program_id,
            vault_key,
        )?;
        for other in priors.iter() {
            require!(
                other.status != LoanStatus::Active,
                PristineError::SeniorStillActive
            );
        }

        let loan = &mut ctx.accounts.loan;
        require!(loan.status == LoanStatus::Active, PristineError::LoanNotActive);
        let servicing_bps = ctx.accounts.protocol.servicing_bps;
        let vault_ai = ctx.accounts.vault.to_account_info();
        let fee_ai = ctx.accounts.fee_recipient.to_account_info();
        {
            let vault = &mut ctx.accounts.vault;
            accrue_interest(loan, now)?;
            accrue_vault_servicing(vault, servicing_bps, now)?;
            settle_vault_servicing(vault, &vault_ai, &fee_ai, loan.loan_id)?;
        }
        // Debt is u128 (Wonder Full fix, Dec 28, 2026 — H-17); the
        // applied amount narrows to the u64 payment that bounds it.
        let debt = loan.principal as u128 + loan.accrued_interest;
        let applied_wide = (currency_amount as u128).min(debt);
        let applied = applied_wide as u64;
        require!(applied > 0, PristineError::ZeroAmount);
        let sol_cost = quote_sol_for_units(
            applied,
            loan.currency_decimals,
            ctx.accounts.rate.micro_lamports_per_whole_token,
        )?;
        require!(sol_cost <= max_sol_in, PristineError::InsufficientLiquid);
        require!(
            sol_cost <= ctx.accounts.vault.liquid_lamports,
            PristineError::InsufficientLiquid
        );
        mock_swap_pay(
            &ctx.accounts.vault.to_account_info(),
            &ctx.accounts.adapter.to_account_info(),
            ctx.accounts.adapter.bump,
            &ctx.accounts.adapter_sink.to_account_info(),
            &ctx.accounts.adapter_holdings.to_account_info(),
            &ctx.accounts.holder_token.to_account_info(),
            &ctx.accounts.token_program.to_account_info(),
            applied,
            sol_cost,
            ctx.program_id,
        )?;
        ctx.accounts.vault.liquid_lamports -= sol_cost;

        let interest_portion = applied_wide.min(loan.accrued_interest);
        let principal_portion = (applied_wide - interest_portion) as u64;
        loan.accrued_interest -= interest_portion;
        loan.principal -= principal_portion;
        let fully = loan.principal == 0 && loan.accrued_interest == 0;
        let holder = loan.holder;
        let loan_id = loan.loan_id;
        let borrower = loan.borrower;
        if fully {
            loan.status = LoanStatus::Repaid;
            // Burn-on-repayment (owner, Dec 28, 2026): the claim
            // instrument is consumed by the vault in the same
            // instruction that pays the loan in full, whoever held it.
            loan.holder = loan.vault;
            let vault = &mut ctx.accounts.vault;
            vault.outstanding_loans = vault.outstanding_loans.saturating_sub(1);
            vault.loans_fully_repaid = vault.loans_fully_repaid.saturating_add(1);
        }
        ctx.accounts.vault.total_repaid = ctx
            .accounts
            .vault
            .total_repaid
            .checked_add(applied_wide)
            .ok_or(PristineError::Overflow)?;
        emit!(Repayment {
            vault: loan.vault,
            borrower,
            loan_id,
            payer: borrower,
            holder,
            amount: applied,
            interest_portion: interest_portion as u64,
            principal_portion,
            fully_repaid: fully,
        });
        Ok(())
    }

    // ------------------------------------------------------------ claim transfer

    /// The ONLY way a claim changes hands. The claim moves WHOLE: no fee is
    /// taken, its outstanding balance (principal + interest) and rank arrive
    /// unchanged, and no new claim is created. Only the claim's `holder`
    /// field changes (after interest and servicing are accrued to date).
    pub fn transfer_claim(ctx: Context<TransferClaim>, new_holder: Pubkey) -> Result<()> {
        let now = ctx.accounts.clock.unix_timestamp;
        let loan = &mut ctx.accounts.loan;
        require!(loan.status == LoanStatus::Active, PristineError::LoanNotActive);
        // Destination validation (WF-B): the new holder must be able to
        // SIGN a surrender one day. A PDA — the vault's own PDA above
        // all — can never sign, so transferring to one would freeze the
        // claim Active forever. PDAs are off-curve by construction, so
        // the on-curve check rejects the whole class; the vault PDA is
        // named explicitly as well. (Pubkey::is_on_curve is
        // unimplemented!() on the SBF target in solana-pubkey 2.4, so
        // the check goes through solana-curve25519's validate_edwards,
        // which uses the on-chain validate-point syscall.)
        require!(
            solana_curve25519::edwards::validate_edwards(
                &solana_curve25519::edwards::PodEdwardsPoint(new_holder.to_bytes())
            ),
            PristineError::InvalidHolder
        );
        require_keys_neq!(
            new_holder,
            ctx.accounts.vault.key(),
            PristineError::InvalidHolder
        );
        let servicing_bps = ctx.accounts.protocol.servicing_bps;
        {
            let vault = &mut ctx.accounts.vault;
            accrue_interest(loan, now)?;
            // Checkpoint only (no draw): the vault-level accrual is
            // brought current as of the transfer.
            accrue_vault_servicing(vault, servicing_bps, now)?;
        }
        let from = loan.holder;
        loan.holder = new_holder;
        emit!(ClaimTransferred {
            vault: loan.vault,
            loan_id: loan.loan_id,
            from,
            to: new_holder,
        });
        Ok(())
    }

    // ------------------------------------------------------------ surrender

    /// Enforcement, and the only enforcement there is: the claim holder
    /// presents the claim to the vault after its own lockout has run out.
    /// Before the unlock the program refuses the instrument outright. If
    /// liquid collateral covers the waterfall, it runs now; if collateral
    /// is staked, the surrender pends while stake exits run; if total
    /// collateral cannot cover the plan even unstaked, the waterfall
    /// settles terminally with what is liquid.
    ///
    /// Zero-recovery gate (owner-directed, Dec 27, 2026): a surrender that
    /// would pay the surrendering holder NOTHING — collateral covers only
    /// the seniors, or less — is refused with `SurrenderRecoversNothing`
    /// before anything moves or pends. Any recovery above zero, however
    /// partial, remains callable; there is no full-payment gate.
    ///
    /// Remaining accounts: ONE PAGE of senior claims — for each, a quad
    /// of [loan account, holder token account, rate account, adapter
    /// holdings account]. The page must be exactly the next slice of the
    /// vault's claim index ahead of the caller, in index order: the
    /// index proves completeness, so a senior can no longer be omitted
    /// (panel 1), and paging means any senior count fits the account
    /// limits (panel 2). If the page covers every senior, settlement
    /// completes in this instruction; otherwise it pends at the cursor
    /// and `complete_surrender` carries the next pages.
    pub fn surrender_claim<'a>(ctx: Context<'_, '_, '_, 'a, SurrenderClaim<'a>>, ask: u64) -> Result<()> {
        let now = ctx.accounts.clock.unix_timestamp;
        let vault_key = ctx.accounts.vault.key();
        {
            let loan = &ctx.accounts.loan;
            require!(loan.status == LoanStatus::Active, PristineError::LoanNotActive);
            require!(now >= loan.unlock_time, PristineError::LockoutActive);
        }
        require!(
            ctx.accounts.vault.pending_loan_id.is_none(),
            PristineError::PendingCallExists
        );
        // Servicing checkpoint at the settlement moment (panel 11c at
        // vault level): the final interval reaches the aggregate
        // ledger before any claim settles terminally here.
        accrue_vault_servicing(
            &mut ctx.accounts.vault,
            ctx.accounts.protocol.servicing_bps,
            now,
        )?;
        // The caller's index position IS the senior set: every index
        // entry before it is a senior that settlement must cover.
        let caller_pos = {
            let index = &ctx.accounts.claim_index;
            require_keys_eq!(index.vault, vault_key, PristineError::WrongVault);
            index
                .loan_ids
                .iter()
                .position(|id| *id == ctx.accounts.loan.loan_id)
                .ok_or(PristineError::InvalidLoanAccount)?
        };
        let mut seniors = parse_seniors(
            ctx.remaining_accounts,
            ctx.program_id,
            vault_key,
            ctx.accounts.adapter.key(),
            &ctx.accounts.claim_index.loan_ids,
            0,
            caller_pos,
        )?;
        // Rate snapshots (panel 15): freeze the adapter rates this
        // settlement will use — the caller's mint and every senior mint
        // in this page — so a later set_rate cannot reprice it. A fresh
        // surrender starts from an empty table (no surrender can be
        // pending — checked above — so anything present is stale).
        let caller_rate = {
            let index = &mut ctx.accounts.claim_index;
            index.clear_snapshots();
            let r = index.snapshot_rate(
                ctx.accounts.loan.currency_mint,
                ctx.accounts.rate.micro_lamports_per_whole_token,
            )?;
            for leg in seniors.iter_mut() {
                let sr = index.snapshot_rate(leg.loan.currency_mint, leg.io.micro_rate)?;
                leg.io.micro_rate = sr;
            }
            r
        };
        let page_complete = seniors.len() == caller_pos;
        // plan: full settlement cost of this page's seniors + the
        // caller's attempted ask (the gate/cost plan is exact when the
        // page is complete; on a partial page the gate is deferred to
        // completion — see complete_surrender). Outstanding balances are
        // u128 now (H-17); the projection legs clamp to u64::MAX, which
        // preserves the gate semantics — a leg that large is
        // unaffordable in any u64 lamport balance anyway.
        let mut legs: Vec<(u64, u8, u64)> = Vec::new();
        for leg in seniors.iter() {
            legs.push((
                outstanding_at(&leg.loan, now)?.min(u64::MAX as u128) as u64,
                leg.loan.currency_decimals,
                leg.io.micro_rate,
            ));
        }
        let caller_outstanding = outstanding_at(&ctx.accounts.loan, now)?;
        let attempted = if ask == 0 {
            caller_outstanding
        } else {
            (ask as u128).min(caller_outstanding)
        };
        legs.push((
            attempted.min(u64::MAX as u128) as u64,
            ctx.accounts.loan.currency_decimals,
            caller_rate,
        ));
        let cost = plan_sol_cost(&legs)?;

        if page_complete && ctx.accounts.vault.liquid_lamports < cost {
            // ZERO-RECOVERY GATE (owner-directed, Dec 27, 2026): a
            // surrender executes only if the surrendering holder would
            // recover MORE THAN ZERO from the waterfall. The projection
            // runs over the collateral this path could mobilize — liquid
            // alone for a terminal settlement, liquid + staked principal
            // for the pending path (staked principal returns in full on
            // exit; rewards only add). If the caller would get nothing,
            // the surrender is REFUSED before anything moves: the claim
            // stays with the holder, no collateral is sold, no senior is
            // paid, no shortfall is recorded, and no surrender pends.
            // Any recovery above zero, however partial, remains callable.
            // There is NO full-payment gate.
            let available = ctx
                .accounts
                .vault
                .liquid_lamports
                .checked_add(ctx.accounts.vault.staked_lamports)
                .ok_or(PristineError::Overflow)?;
            require!(
                project_caller_payout(&legs, available)? > 0,
                PristineError::SurrenderRecoversNothing
            );
            if ctx.accounts.vault.staked_lamports > 0 {
                // collateral exists but is staked: pend while exits run
                let loan = &mut ctx.accounts.loan;
                loan.status = LoanStatus::PendingSurrender;
                loan.pending_ask = ask as u128;
                loan.pending_senior_settled = false;
                ctx.accounts.vault.pending_loan_id = Some(loan.loan_id);
                ctx.accounts.vault.pending_cursor = 0;
                emit!(SurrenderPending {
                    vault: vault_key,
                    loan_id: loan.loan_id,
                    ask,
                });
                return Ok(());
            }
        }

        let caller_io = LegIo {
            holder_token_ai: ctx.accounts.holder_token.to_account_info(),
            holdings_ai: ctx.accounts.adapter_holdings.to_account_info(),
            micro_rate: caller_rate,
        };
        let vault_ai = ctx.accounts.vault.to_account_info();
        let adapter_ai = ctx.accounts.adapter.to_account_info();
        let sink_ai = ctx.accounts.adapter_sink.to_account_info();
        let token_program_ai = ctx.accounts.token_program.to_account_info();
        let wc = WaterfallCtx {
            vault_ai: &vault_ai,
            vault_key,
            adapter_ai: &adapter_ai,
            adapter_bump: ctx.accounts.adapter.bump,
            sink_ai: &sink_ai,
            token_program_ai: &token_program_ai,
            program_id: ctx.program_id,
            servicing_bps: ctx.accounts.protocol.servicing_bps,
            now,
        };
        // On a partial page with stake still locked, seniors that
        // liquid cannot cover in full wait rather than settling short.
        let block_on_stake = !page_complete && ctx.accounts.vault.staked_lamports > 0;
        let loan_id = ctx.accounts.loan.loan_id;
        let paid = {
            let vault = &mut ctx.accounts.vault;
            let loan = &mut ctx.accounts.loan;
            let (processed, any_terminal) =
                process_senior_page(vault, &wc, &mut seniors, block_on_stake)?;
            if processed < seniors.len() || !page_complete {
                // Paged settlement: park the surrender at the cursor.
                // Seniors already processed stay settled; the rest wait
                // for complete_surrender pages.
                vault.pending_cursor = processed as u64;
                loan.status = LoanStatus::PendingSurrender;
                loan.pending_ask = ask as u128;
                // H-27: if this page terminally settled any senior,
                // the surrender can no longer be cancelled.
                loan.pending_senior_settled = any_terminal;
                vault.pending_loan_id = Some(loan.loan_id);
                emit!(SurrenderPending {
                    vault: vault_key,
                    loan_id,
                    ask,
                });
                return Ok(());
            }
            settle_caller_leg(vault, &wc, loan, &caller_io, ask as u128)?
        };
        ctx.accounts.claim_index.clear_snapshots();
        emit!(SurrenderExecuted {
            vault: vault_key,
            loan_id,
            ask,
            paid,
        });
        Ok(())
    }

    /// Permissionless completion of a pending surrender. Each call
    /// carries ONE PAGE of senior claims — the next slice of the claim
    /// index at the vault's settlement cursor — and advances the cursor;
    /// the caller's own leg settles only once the cursor has covered
    /// every senior ahead of it (panel 1+2). If stake is still locked
    /// that could cover the remaining plan, the final page fails with
    /// StillPending; if total collateral genuinely cannot cover it, the
    /// waterfall settles terminally with what is liquid.
    pub fn complete_surrender<'a>(ctx: Context<'_, '_, '_, 'a, CompleteSurrender<'a>>) -> Result<()> {
        let now = ctx.accounts.clock.unix_timestamp;
        let vault_key = ctx.accounts.vault.key();
        let ask = {
            let loan = &ctx.accounts.loan;
            require!(
                loan.status == LoanStatus::PendingSurrender,
                PristineError::LoanNotActive
            );
            require!(
                ctx.accounts.vault.pending_loan_id == Some(loan.loan_id),
                PristineError::NoPendingCall
            );
            loan.pending_ask
        };
        // Servicing checkpoint at the settlement moment (panel 11c at
        // vault level) — including on the gate-release path below, so
        // the interval is in the aggregate whichever way this ends.
        accrue_vault_servicing(
            &mut ctx.accounts.vault,
            ctx.accounts.protocol.servicing_bps,
            now,
        )?;
        let caller_pos = {
            let index = &ctx.accounts.claim_index;
            require_keys_eq!(index.vault, vault_key, PristineError::WrongVault);
            index
                .loan_ids
                .iter()
                .position(|id| *id == ctx.accounts.loan.loan_id)
                .ok_or(PristineError::InvalidLoanAccount)?
        };
        let cursor = ctx.accounts.vault.pending_cursor as usize;
        require!(cursor <= caller_pos, PristineError::InvalidLoanAccount);
        let mut seniors = parse_seniors(
            ctx.remaining_accounts,
            ctx.program_id,
            vault_key,
            ctx.accounts.adapter.key(),
            &ctx.accounts.claim_index.loan_ids,
            cursor,
            caller_pos,
        )?;
        // Rates frozen when the surrender opened govern the whole
        // settlement (panel 15); a mint first seen on this page is
        // frozen at first sight. Page-scoped snapshots (Wonder Full
        // fix, Dec 28, 2026 — H-19a): previous pages' senior snapshots
        // are evicted first — only the caller's own mint keeps its
        // open-time frozen rate across pages — so the table only ever
        // holds this page's mints and a >8-mint senior stack settles
        // page by page instead of bricking on SnapshotFull.
        let caller_rate = {
            let index = &mut ctx.accounts.claim_index;
            index.retain_only_mint(ctx.accounts.loan.currency_mint);
            let r = index.snapshot_rate(
                ctx.accounts.loan.currency_mint,
                ctx.accounts.rate.micro_lamports_per_whole_token,
            )?;
            for leg in seniors.iter_mut() {
                let sr = index.snapshot_rate(leg.loan.currency_mint, leg.io.micro_rate)?;
                leg.io.micro_rate = sr;
            }
            r
        };
        let page_final = cursor + seniors.len() == caller_pos;
        if page_final {
            let mut legs: Vec<(u64, u8, u64)> = Vec::new();
            for leg in seniors.iter() {
                legs.push((
                    outstanding_at(&leg.loan, now)?.min(u64::MAX as u128) as u64,
                    leg.loan.currency_decimals,
                    leg.io.micro_rate,
                ));
            }
            let caller_outstanding = outstanding_at(&ctx.accounts.loan, now)?;
            let attempted = if ask == 0 {
                caller_outstanding
            } else {
                ask.min(caller_outstanding)
            };
            legs.push((
                attempted.min(u64::MAX as u128) as u64,
                ctx.accounts.loan.currency_decimals,
                caller_rate,
            ));
            let cost = plan_sol_cost(&legs)?;
            if ctx.accounts.vault.liquid_lamports < cost && ctx.accounts.vault.staked_lamports > 0 {
                return err!(PristineError::StillPending);
            }
            if ctx.accounts.vault.liquid_lamports < cost
                && project_caller_payout(&legs, ctx.accounts.vault.liquid_lamports)? == 0
            {
                // ZERO-RECOVERY GATE, re-applied at completion (see
                // `surrender_claim`): recovery has fallen to zero, so
                // completion REFUSES to settle — and, panel 4, the
                // refusal RELEASES the pending slot in the same
                // instruction (claim back to Active, cursor and
                // snapshots cleared) instead of leaving the vault
                // frozen behind a holder who may never come back to
                // cancel. The release returns Ok and reports through
                // the SurrenderCancelled event: returning an error
                // would roll the release itself back, which is exactly
                // the deadlock being fixed. The gate is unchanged:
                // nothing settles for the caller.
                let loan = &mut ctx.accounts.loan;
                loan.status = LoanStatus::Active;
                loan.pending_ask = 0;
                loan.pending_senior_settled = false;
                let vault = &mut ctx.accounts.vault;
                vault.pending_loan_id = None;
                vault.pending_cursor = 0;
                ctx.accounts.claim_index.clear_snapshots();
                emit!(SurrenderCancelled {
                    vault: vault_key,
                    loan_id: loan.loan_id,
                });
                return Ok(());
            }
        }

        let caller_io = LegIo {
            holder_token_ai: ctx.accounts.holder_token.to_account_info(),
            holdings_ai: ctx.accounts.adapter_holdings.to_account_info(),
            micro_rate: caller_rate,
        };
        let vault_ai = ctx.accounts.vault.to_account_info();
        let adapter_ai = ctx.accounts.adapter.to_account_info();
        let sink_ai = ctx.accounts.adapter_sink.to_account_info();
        let token_program_ai = ctx.accounts.token_program.to_account_info();
        let wc = WaterfallCtx {
            vault_ai: &vault_ai,
            vault_key,
            adapter_ai: &adapter_ai,
            adapter_bump: ctx.accounts.adapter.bump,
            sink_ai: &sink_ai,
            token_program_ai: &token_program_ai,
            program_id: ctx.program_id,
            servicing_bps: ctx.accounts.protocol.servicing_bps,
            now,
        };
        let block_on_stake = !page_final && ctx.accounts.vault.staked_lamports > 0;
        let loan_id = ctx.accounts.loan.loan_id;
        let paid = {
            let vault = &mut ctx.accounts.vault;
            let loan = &mut ctx.accounts.loan;
            let (processed, any_terminal) =
                process_senior_page(vault, &wc, &mut seniors, block_on_stake)?;
            if processed < seniors.len() || !page_final {
                // More seniors remain ahead of the caller: advance the
                // cursor and stay pending for the next page.
                vault.pending_cursor = (cursor + processed) as u64;
                // H-27: terminal senior settlements under this
                // surrender bar holder cancellation from here on.
                loan.pending_senior_settled |= any_terminal;
                return Ok(());
            }
            let paid = settle_caller_leg(vault, &wc, loan, &caller_io, ask)?;
            vault.pending_loan_id = None;
            vault.pending_cursor = 0;
            paid
        };
        ctx.accounts.claim_index.clear_snapshots();
        emit!(SurrenderExecuted {
            vault: vault_key,
            loan_id,
            ask: ask as u64,
            paid,
        });
        Ok(())
    }

    /// The holder of a pending claim may withdraw the presentation before
    /// it completes; the instrument returns to live status. (Any stake
    /// already deactivated for it simply becomes collectable to liquid.)
    pub fn cancel_pending_surrender(ctx: Context<CancelPendingSurrender>) -> Result<()> {
        let loan = &mut ctx.accounts.loan;
        require!(
            loan.status == LoanStatus::PendingSurrender,
            PristineError::LoanNotActive
        );
        // Wonder Full fix (Dec 28, 2026 — H-27): once any senior has
        // been TERMINALLY settled under this pending surrender —
        // written off short included — cancellation is barred. The
        // settled seniors cannot be unwound, so letting the holder
        // walk its own claim back to Active would hand it improved
        // effective seniority with no surrender ever completing. The
        // surrender must complete instead (or be released by the
        // zero-recovery gate at completion, the program's own remedy).
        require!(
            !loan.pending_senior_settled,
            PristineError::SeniorSettledUnderPending
        );
        loan.status = LoanStatus::Active;
        loan.pending_ask = 0;
        loan.pending_senior_settled = false;
        ctx.accounts.vault.pending_loan_id = None;
        ctx.accounts.vault.pending_cursor = 0;
        ctx.accounts.claim_index.clear_snapshots();
        emit!(SurrenderCancelled {
            vault: loan.vault,
            loan_id: loan.loan_id,
        });
        Ok(())
    }

    /// Free claim-index slots held by TERMINAL loans (Wonder Full fix,
    /// Dec 28, 2026 — H-19b). The index used to be append-only, capping
    /// a vault at MAX_INDEXED_CLAIMS *lifetime* loans. This crank drops
    /// entries whose loans are Repaid / ResolvedUnrecovered, preserving
    /// the order (and therefore the seniority) of everything that
    /// remains.
    ///
    /// Remaining accounts: the loan accounts for a PREFIX of the index
    /// — the first K entries, in index order. Each passed account is
    /// verified as the PDA of its entry's loan id, program-owned, of
    /// this vault, and matching the entry; an entry in the window is
    /// removed only if its loan is terminal. Entries beyond the window
    /// are untouched, so the crank pages like settlement does. Barred
    /// while a surrender pends: index positions are load-bearing for
    /// the pending settlement's cursor.
    pub fn compact_claim_index<'a>(
        ctx: Context<'_, '_, '_, 'a, CompactClaimIndex<'a>>,
    ) -> Result<()> {
        require!(
            ctx.accounts.vault.pending_loan_id.is_none(),
            PristineError::PendingCallExists
        );
        let vault_key = ctx.accounts.vault.key();
        let index = &mut ctx.accounts.claim_index;
        require_keys_eq!(index.vault, vault_key, PristineError::WrongVault);
        let window = ctx.remaining_accounts.len().min(index.loan_ids.len());
        let mut keep: Vec<u64> = Vec::with_capacity(index.loan_ids.len());
        for (i, id) in index.loan_ids.iter().enumerate() {
            if i < window {
                let ai = &ctx.remaining_accounts[i];
                let (expected, _) = Pubkey::find_program_address(
                    &[b"loan", vault_key.as_ref(), &id.to_le_bytes()],
                    ctx.program_id,
                );
                require_keys_eq!(ai.key(), expected, PristineError::InvalidLoanAccount);
                require!(
                    ai.owner == ctx.program_id,
                    PristineError::InvalidLoanAccount
                );
                let loan = Loan::try_deserialize(&mut &ai.data.borrow()[..])?;
                require!(
                    loan.vault == vault_key && loan.loan_id == *id,
                    PristineError::InvalidLoanAccount
                );
                if loan.status == LoanStatus::Repaid
                    || loan.status == LoanStatus::ResolvedUnrecovered
                {
                    continue; // terminal: the slot is freed
                }
            }
            keep.push(*id);
        }
        index.loan_ids = keep;
        Ok(())
    }

    // ------------------------------------------------------------ staking ops

    /// Deactivate one stake position. The borrower may do this any time;
    /// anyone may do it while a surrender pends on the vault (the crank
    /// that moves a pending call toward completion).
    pub fn deactivate_stake(ctx: Context<DeactivateStake>) -> Result<()> {
        let vault = &ctx.accounts.vault;
        let authorized = ctx.accounts.crank.key() == vault.borrower
            || vault.pending_loan_id.is_some();
        require!(authorized, PristineError::NotBorrower);
        let position = &mut ctx.accounts.stake_position;
        require!(
            position.state == StakePositionState::Delegated,
            PristineError::StakePositionStateMismatch
        );
        let borrower_key = vault.borrower;
        let vault_bump = vault.bump;
        let seeds: &[&[u8]] = &[b"vault", borrower_key.as_ref(), &[vault_bump]];
        deactivate_stake_cpi(
            &ctx.accounts.vault.to_account_info(),
            &ctx.accounts.stake_account.to_account_info(),
            &ctx.accounts.clock.to_account_info(),
            &ctx.accounts.stake_program.to_account_info(),
            &[seeds],
        )?;
        position.state = StakePositionState::Deactivating;
        emit!(StakeDeactivated {
            vault: vault.key(),
            position_id: position.position_id,
            stake_account: position.stake_account,
        });
        Ok(())
    }

    /// Permissionless: once a deactivated stake account is fully inactive,
    /// withdraw it back to the vault's liquid balance. The staking spread
    /// is taken out of the reward only — never out of staked principal —
    /// and paid to the fee recipient in the same instruction.
    pub fn collect_stake(ctx: Context<CollectStake>) -> Result<()> {
        let position = &ctx.accounts.stake_position;
        require!(
            position.state == StakePositionState::Deactivating,
            PristineError::StakePositionStateMismatch
        );
        let clock = &ctx.accounts.clock;
        let (deactivation_epoch, _) = stake_deactivation(&ctx.accounts.stake_account.to_account_info())
            .ok_or(PristineError::StakeNotReady)?;
        require!(
            deactivation_epoch != u64::MAX && clock.epoch > deactivation_epoch,
            PristineError::StakeNotReady
        );
        let balance = ctx.accounts.stake_account.to_account_info().lamports();
        let principal = position.principal_lamports;
        let borrower_key = ctx.accounts.vault.borrower;
        let vault_bump = ctx.accounts.vault.bump;
        // Servicing checkpoint BEFORE the collection moves the balance
        // between staked and liquid (and any reward lands): the elapsed
        // interval is priced on the balance that held during it.
        accrue_vault_servicing(
            &mut ctx.accounts.vault,
            ctx.accounts.protocol.servicing_bps,
            clock.unix_timestamp,
        )?;
        let seeds: &[&[u8]] = &[b"vault", borrower_key.as_ref(), &[vault_bump]];
        withdraw_stake(
            &ctx.accounts.vault.to_account_info(),
            &ctx.accounts.stake_account.to_account_info(),
            balance,
            &ctx.accounts.clock.to_account_info(),
            &ctx.accounts.stake_history.to_account_info(),
            &ctx.accounts.stake_program.to_account_info(),
            &[seeds],
        )?;

        let reward = balance.saturating_sub(principal);
        let spread = (reward as u128
            * ctx.accounts.protocol.staking_spread_bps as u128
            / BPS_DENOMINATOR) as u64;
        let position_id = position.position_id;
        let position_delegated = position.delegated_lamports;
        {
            let vault = &mut ctx.accounts.vault;
            vault.liquid_lamports = vault
                .liquid_lamports
                .checked_add(balance)
                .ok_or(PristineError::Overflow)?;
            vault.staked_lamports = vault.staked_lamports.saturating_sub(principal);
            vault.delegated_lamports =
                vault.delegated_lamports.saturating_sub(position_delegated);
        }
        if spread > 0 {
            transfer_lamports(
                &ctx.accounts.vault.to_account_info(),
                &ctx.accounts.fee_recipient.to_account_info(),
                spread,
            )?;
            ctx.accounts.vault.liquid_lamports -= spread;
        }
        ctx.accounts.stake_position.state = StakePositionState::Collected;
        emit!(StakeCollected {
            vault: ctx.accounts.vault.key(),
            position_id,
            principal,
            reward,
            spread,
        });
        Ok(())
    }
}

/// Initialization binding (panel 8): the initializers read the
/// program's ProgramData account from the FIRST remaining account. When
/// it is supplied, the initializing signer must be the upgrade
/// authority recorded there — a random keypair can no longer become the
/// singleton authority on a fresh deploy. Deployment tooling passes it
/// (the Phase 3 runbook must keep doing so); whenever it IS passed the
/// check is enforced in full, including that the account really is this
/// program's ProgramData. It travels as a remaining account rather than
/// a struct account because its address is derived under the loader
/// program, which Anchor account structs cannot express, and struct
/// accounts would break every existing client's account list.
/// (LiteSVM loads programs with no upgrade authority at all —
/// `addProgramFromFile` writes a ProgramData whose authority option is
/// None — so the local suite initializes without it; on a real cluster
/// the ProgramData always names the deployer.)
fn require_upgrade_authority(
    programdata: Option<&AccountInfo>,
    authority: &Pubkey,
    program_id: &Pubkey,
) -> Result<()> {
    if let Some(pd) = programdata {
        let loader: Pubkey = "BPFLoaderUpgradeab1e11111111111111111111111"
            .parse()
            .unwrap();
        let (expected, _) = Pubkey::find_program_address(&[program_id.as_ref()], &loader);
        require_keys_eq!(pd.key(), expected, PristineError::NotUpgradeAuthority);
        require!(pd.owner == &loader, PristineError::NotUpgradeAuthority);
        let data = pd.try_borrow_data()?;
        // ProgramData layout: u32 state (3 = ProgramData) | u64 slot |
        // Option<Pubkey> upgrade_authority (tag byte, then 32 bytes).
        require!(
            data.len() >= 45
                && u32::from_le_bytes(data[0..4].try_into().unwrap()) == 3
                && data[12] == 1,
            PristineError::NotUpgradeAuthority
        );
        let recorded =
            Pubkey::try_from(&data[13..45]).map_err(|_| PristineError::NotUpgradeAuthority)?;
        require_keys_eq!(recorded, *authority, PristineError::NotUpgradeAuthority);
    }
    Ok(())
}

/// Validate the loan accounts passed for EVERY claim ahead of a caller
/// in the claim index (used by `repay_from_collateral`): the count must
/// equal the number of index entries ahead, and each account must be
/// the genuine loan PDA for the index entry at that position. An
/// omitted senior is therefore a hard error (panel 1).
fn parse_prior_loans(
    remaining: &[AccountInfo],
    expected_ids: &[u64],
    program_id: &Pubkey,
    vault_key: Pubkey,
) -> Result<Vec<Loan>> {
    require!(
        remaining.len() == expected_ids.len(),
        PristineError::InvalidLoanAccount
    );
    let mut loans = Vec::new();
    for (ai, expected_id) in remaining.iter().zip(expected_ids.iter()) {
        require!(ai.owner == program_id, PristineError::InvalidLoanAccount);
        let (expected_pda, _) = Pubkey::find_program_address(
            &[
                b"loan",
                vault_key.as_ref(),
                expected_id.to_le_bytes().as_ref(),
            ],
            program_id,
        );
        require_keys_eq!(ai.key(), expected_pda, PristineError::InvalidLoanAccount);
        let loan = Loan::try_deserialize(&mut &ai.data.borrow()[..])?;
        require!(loan.vault == vault_key, PristineError::WrongVault);
        require!(loan.loan_id == *expected_id, PristineError::InvalidLoanAccount);
        loans.push(loan);
    }
    Ok(loans)
}

/// Validate and parse ONE PAGE of senior-claim quads passed as remaining
/// accounts: [loan, holder token account, rate account, adapter holdings
/// account] per senior. The page must be exactly the claim-index slice
/// `index_ids[start .. start + page_len]`, where `start + page_len` may
/// not pass the caller's own index position (`caller_pos`): every loan
/// account must be the genuine PDA of the index entry at that position,
/// so completeness is proven against on-chain state the caller cannot
/// omit (panel 1) while each transaction carries only one page
/// (panel 2). Seniors already terminal (repaid directly, or settled by
/// an earlier page) are accepted and skipped by the waterfall.
fn parse_seniors<'info>(
    remaining: &[AccountInfo<'info>],
    program_id: &Pubkey,
    vault_key: Pubkey,
    adapter_key: Pubkey,
    index_ids: &[u64],
    start: usize,
    caller_pos: usize,
) -> Result<Vec<ClaimLeg<'info>>> {
    require!(
        remaining.len() % 4 == 0,
        PristineError::InvalidLoanAccount
    );
    let page_len = remaining.len() / 4;
    require!(
        start + page_len <= caller_pos,
        PristineError::InvalidLoanAccount
    );
    let mut legs: Vec<ClaimLeg> = Vec::new();
    for (i, quad) in remaining.chunks(4).enumerate() {
        let expected_id = index_ids[start + i];
        let loan_ai = &quad[0];
        let holder_token_ai = &quad[1];
        let rate_ai = &quad[2];
        let holdings_ai = &quad[3];
        require!(loan_ai.owner == program_id, PristineError::InvalidLoanAccount);
        let (expected_pda, _) = Pubkey::find_program_address(
            &[
                b"loan",
                vault_key.as_ref(),
                expected_id.to_le_bytes().as_ref(),
            ],
            program_id,
        );
        require_keys_eq!(
            loan_ai.key(),
            expected_pda,
            PristineError::InvalidLoanAccount
        );
        let loan = Loan::try_deserialize(&mut &loan_ai.data.borrow()[..])?;
        require!(loan.vault == vault_key, PristineError::WrongVault);
        require!(
            loan.loan_id == expected_id,
            PristineError::InvalidLoanAccount
        );
        require!(
            loan.status == LoanStatus::Active
                || loan.status == LoanStatus::Repaid
                || loan.status == LoanStatus::ResolvedUnrecovered,
            PristineError::LoanNotActive
        );
        let (expected_rate, _) = Pubkey::find_program_address(
            &[b"rate", loan.currency_mint.as_ref()],
            program_id,
        );
        require_keys_eq!(rate_ai.key(), expected_rate, PristineError::InvalidRateAccount);
        let rate = Rate::try_deserialize(&mut &rate_ai.data.borrow()[..])?;
        let (expected_holdings, _) = Pubkey::find_program_address(
            &[b"adapter_holdings", loan.currency_mint.as_ref()],
            program_id,
        );
        require_keys_eq!(
            holdings_ai.key(),
            expected_holdings,
            PristineError::InvalidHoldingsAccount
        );
        let (h_mint, h_owner, _) = parse_token_account(holdings_ai)?;
        require!(
            h_mint == loan.currency_mint && h_owner == adapter_key,
            PristineError::InvalidHoldingsAccount
        );
        let (t_mint, t_owner, _) = parse_token_account(holder_token_ai)?;
        require!(
            t_mint == loan.currency_mint && t_owner == loan.holder,
            PristineError::InvalidTokenAccount
        );
        legs.push(ClaimLeg {
            loan,
            loan_ai: loan_ai.clone(),
            io: LegIo {
                holder_token_ai: holder_token_ai.clone(),
                holdings_ai: holdings_ai.clone(),
                micro_rate: rate.micro_lamports_per_whole_token,
            },
        });
    }
    Ok(legs)
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct InitializeProtocol<'info> {
    #[account(init, payer = authority, space = 8 + Protocol::INIT_SPACE, seeds = [b"protocol"], bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateFees<'info> {
    #[account(mut, seeds = [b"protocol"], bump = protocol.bump, has_one = authority)]
    pub protocol: Account<'info, Protocol>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct AdminProtocol<'info> {
    #[account(mut, seeds = [b"protocol"], bump = protocol.bump, has_one = authority)]
    pub protocol: Account<'info, Protocol>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct InitializeAdapter<'info> {
    #[account(init, payer = authority, space = 8 + MockAdapter::INIT_SPACE, seeds = [b"adapter"], bump)]
    pub adapter: Account<'info, MockAdapter>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct WithdrawAdapterSink<'info> {
    #[account(seeds = [b"adapter"], bump = adapter.bump, constraint = adapter.authority == authority.key())]
    pub adapter: Account<'info, MockAdapter>,
    /// CHECK: no-data PDA holding the mock adapter's SOL sale proceeds;
    /// it signs the withdrawal via its PDA seeds.
    #[account(mut, seeds = [b"adapter_sink"], bump)]
    pub adapter_sink: UncheckedAccount<'info>,
    pub authority: Signer<'info>,
    /// CHECK: withdrawal destination (the adapter authority's account).
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitAdapterHoldings<'info> {
    #[account(seeds = [b"adapter"], bump = adapter.bump, constraint = adapter.authority == authority.key())]
    pub adapter: Account<'info, MockAdapter>,
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = authority,
        seeds = [b"adapter_holdings", mint.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = adapter,
    )]
    pub holdings: Account<'info, TokenAccount>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetRate<'info> {
    #[account(seeds = [b"adapter"], bump = adapter.bump, constraint = adapter.authority == authority.key())]
    pub adapter: Account<'info, MockAdapter>,
    pub mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = authority,
        space = 8 + Rate::INIT_SPACE,
        seeds = [b"rate", mint.key().as_ref()],
        bump,
    )]
    pub rate: Account<'info, Rate>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub clock: Sysvar<'info, Clock>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateVault<'info> {
    #[account(init, payer = borrower, space = 8 + Vault::INIT_SPACE, seeds = [b"vault", borrower.key().as_ref()], bump)]
    pub vault: Account<'info, Vault>,
    #[account(init, payer = borrower, space = 8 + ClaimIndex::INIT_SPACE, seeds = [b"claim_index", vault.key().as_ref()], bump)]
    pub claim_index: Account<'info, ClaimIndex>,
    #[account(mut)]
    pub borrower: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", borrower.key().as_ref()], bump = vault.bump, has_one = borrower)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub borrower: Signer<'info>,
    /// CHECK: the stake-position record PDA for the vault's next position
    /// id; created and validated inside the handler, and only touched when
    /// the deposit actually stakes.
    #[account(mut)]
    pub stake_position: UncheckedAccount<'info>,
    /// CHECK: the stake-account PDA for the same position id; created by
    /// the Stake program via CPI inside the handler when staking fires.
    #[account(mut)]
    pub stake_account: UncheckedAccount<'info>,
    /// CHECK: validator vote account; key is checked against the protocol
    /// config inside the handler when staking fires.
    pub validator_vote: UncheckedAccount<'info>,
    pub rent: Sysvar<'info, Rent>,
    pub clock: Sysvar<'info, Clock>,
    /// CHECK: stake history sysvar, consumed by the Stake program CPI.
    pub stake_history: UncheckedAccount<'info>,
    /// CHECK: stake config account, consumed by the Stake program CPI.
    pub stake_config: UncheckedAccount<'info>,
    /// CHECK: the native Stake program, target of the staking CPIs.
    #[account(address = solana_stake_interface::program::ID)]
    pub stake_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", borrower.key().as_ref()], bump = vault.bump, has_one = borrower)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub borrower: Signer<'info>,
    /// CHECK: must be the protocol fee recipient; checked by constraint.
    #[account(mut, constraint = fee_recipient.key() == protocol.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct PostOffer<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", borrower.key().as_ref()], bump = vault.bump, has_one = borrower)]
    pub vault: Account<'info, Vault>,
    #[account(
        init,
        payer = borrower,
        space = 8 + Offer::INIT_SPACE,
        seeds = [b"offer", vault.key().as_ref(), vault.offer_count.to_le_bytes().as_ref()],
        bump,
    )]
    pub offer: Account<'info, Offer>,
    #[account(mut)]
    pub borrower: Signer<'info>,
    pub clock: Sysvar<'info, Clock>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelOffer<'info> {
    #[account(seeds = [b"vault", borrower.key().as_ref()], bump = vault.bump, has_one = borrower)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"offer", vault.key().as_ref(), offer.offer_id.to_le_bytes().as_ref()], bump = offer.bump, constraint = offer.vault == vault.key())]
    pub offer: Account<'info, Offer>,
    pub borrower: Signer<'info>,
}

#[derive(Accounts)]
pub struct FundOffer<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"offer", vault.key().as_ref(), offer.offer_id.to_le_bytes().as_ref()], bump = offer.bump, constraint = offer.vault == vault.key())]
    pub offer: Account<'info, Offer>,
    #[account(
        init,
        payer = lender,
        space = 8 + Loan::INIT_SPACE,
        seeds = [b"loan", vault.key().as_ref(), vault.loan_count.to_le_bytes().as_ref()],
        bump,
    )]
    pub loan: Account<'info, Loan>,
    #[account(mut)]
    pub lender: Signer<'info>,
    #[account(constraint = mint.key() == offer.currency_mint)]
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = lender)]
    pub lender_token: Account<'info, TokenAccount>,
    /// CHECK: the vault borrower's pubkey; keys the borrower token account.
    #[account(constraint = borrower_account.key() == vault.borrower)]
    pub borrower_account: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint, token::authority = borrower_account)]
    pub borrower_token: Account<'info, TokenAccount>,
    /// CHECK: the protocol fee recipient's pubkey.
    #[account(constraint = fee_recipient_account.key() == protocol.fee_recipient)]
    pub fee_recipient_account: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint, token::authority = fee_recipient_account)]
    pub fee_token: Account<'info, TokenAccount>,
    #[account(seeds = [b"rate", offer.currency_mint.as_ref()], bump = rate.bump)]
    pub rate: Account<'info, Rate>,
    #[account(mut, seeds = [b"claim_index", vault.key().as_ref()], bump = claim_index.bump, constraint = claim_index.vault == vault.key())]
    pub claim_index: Account<'info, ClaimIndex>,
    pub clock: Sysvar<'info, Clock>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Repay<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"loan", vault.key().as_ref(), loan.loan_id.to_le_bytes().as_ref()], bump = loan.bump, constraint = loan.vault == vault.key())]
    pub loan: Account<'info, Loan>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, constraint = payer_token.mint == loan.currency_mint, constraint = payer_token.owner == payer.key())]
    pub payer_token: Account<'info, TokenAccount>,
    #[account(mut, constraint = holder_token.mint == loan.currency_mint, constraint = holder_token.owner == loan.holder)]
    pub holder_token: Account<'info, TokenAccount>,
    /// CHECK: must be the protocol fee recipient; checked by constraint.
    #[account(mut, constraint = fee_recipient.key() == protocol.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"claim_index", vault.key().as_ref()], bump = claim_index.bump, constraint = claim_index.vault == vault.key())]
    pub claim_index: Account<'info, ClaimIndex>,
    pub clock: Sysvar<'info, Clock>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct RepayFromCollateral<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", borrower.key().as_ref()], bump = vault.bump, has_one = borrower)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"loan", vault.key().as_ref(), loan.loan_id.to_le_bytes().as_ref()], bump = loan.bump, constraint = loan.vault == vault.key())]
    pub loan: Account<'info, Loan>,
    #[account(mut)]
    pub borrower: Signer<'info>,
    #[account(mut, seeds = [b"adapter"], bump = adapter.bump)]
    pub adapter: Account<'info, MockAdapter>,
    /// CHECK: no-data PDA that collects the mock adapter's SOL sale
    /// proceeds; it is never passed to a CPI (see mock_swap_pay).
    #[account(mut, seeds = [b"adapter_sink"], bump)]
    pub adapter_sink: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"adapter_holdings", loan.currency_mint.as_ref()], bump)]
    pub adapter_holdings: Account<'info, TokenAccount>,
    #[account(seeds = [b"rate", loan.currency_mint.as_ref()], bump = rate.bump)]
    pub rate: Account<'info, Rate>,
    #[account(mut, constraint = holder_token.mint == loan.currency_mint, constraint = holder_token.owner == loan.holder)]
    pub holder_token: Account<'info, TokenAccount>,
    /// CHECK: must be the protocol fee recipient; checked by constraint.
    #[account(mut, constraint = fee_recipient.key() == protocol.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
    #[account(seeds = [b"claim_index", vault.key().as_ref()], bump = claim_index.bump, constraint = claim_index.vault == vault.key())]
    pub claim_index: Account<'info, ClaimIndex>,
    pub clock: Sysvar<'info, Clock>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct TransferClaim<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"loan", vault.key().as_ref(), loan.loan_id.to_le_bytes().as_ref()], bump = loan.bump, constraint = loan.vault == vault.key(), constraint = loan.holder == holder.key())]
    pub loan: Account<'info, Loan>,
    #[account(mut)]
    pub holder: Signer<'info>,
    pub clock: Sysvar<'info, Clock>,
}

#[derive(Accounts)]
pub struct SurrenderClaim<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"loan", vault.key().as_ref(), loan.loan_id.to_le_bytes().as_ref()], bump = loan.bump, constraint = loan.vault == vault.key(), constraint = loan.holder == holder.key())]
    pub loan: Account<'info, Loan>,
    pub holder: Signer<'info>,
    #[account(mut, constraint = holder_token.mint == loan.currency_mint, constraint = holder_token.owner == loan.holder)]
    pub holder_token: Account<'info, TokenAccount>,
    #[account(mut, seeds = [b"adapter"], bump = adapter.bump)]
    pub adapter: Account<'info, MockAdapter>,
    /// CHECK: no-data PDA that collects the mock adapter's SOL sale
    /// proceeds; it is never passed to a CPI (see mock_swap_pay).
    #[account(mut, seeds = [b"adapter_sink"], bump)]
    pub adapter_sink: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"adapter_holdings", loan.currency_mint.as_ref()], bump)]
    pub adapter_holdings: Account<'info, TokenAccount>,
    #[account(seeds = [b"rate", loan.currency_mint.as_ref()], bump = rate.bump)]
    pub rate: Account<'info, Rate>,
    #[account(mut, seeds = [b"claim_index", vault.key().as_ref()], bump = claim_index.bump, constraint = claim_index.vault == vault.key())]
    pub claim_index: Account<'info, ClaimIndex>,
    pub clock: Sysvar<'info, Clock>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CompleteSurrender<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"loan", vault.key().as_ref(), loan.loan_id.to_le_bytes().as_ref()], bump = loan.bump, constraint = loan.vault == vault.key())]
    pub loan: Account<'info, Loan>,
    /// Permissionless crank: anyone may complete a pending surrender.
    pub crank: Signer<'info>,
    #[account(mut, constraint = holder_token.mint == loan.currency_mint, constraint = holder_token.owner == loan.holder)]
    pub holder_token: Account<'info, TokenAccount>,
    #[account(mut, seeds = [b"adapter"], bump = adapter.bump)]
    pub adapter: Account<'info, MockAdapter>,
    /// CHECK: no-data PDA that collects the mock adapter's SOL sale
    /// proceeds; it is never passed to a CPI (see mock_swap_pay).
    #[account(mut, seeds = [b"adapter_sink"], bump)]
    pub adapter_sink: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"adapter_holdings", loan.currency_mint.as_ref()], bump)]
    pub adapter_holdings: Account<'info, TokenAccount>,
    #[account(seeds = [b"rate", loan.currency_mint.as_ref()], bump = rate.bump)]
    pub rate: Account<'info, Rate>,
    #[account(mut, seeds = [b"claim_index", vault.key().as_ref()], bump = claim_index.bump, constraint = claim_index.vault == vault.key())]
    pub claim_index: Account<'info, ClaimIndex>,
    pub clock: Sysvar<'info, Clock>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CancelPendingSurrender<'info> {
    #[account(mut, seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"loan", vault.key().as_ref(), loan.loan_id.to_le_bytes().as_ref()], bump = loan.bump, constraint = loan.vault == vault.key(), constraint = loan.holder == holder.key())]
    pub loan: Account<'info, Loan>,
    #[account(mut, seeds = [b"claim_index", vault.key().as_ref()], bump = claim_index.bump, constraint = claim_index.vault == vault.key())]
    pub claim_index: Account<'info, ClaimIndex>,
    pub holder: Signer<'info>,
}

#[derive(Accounts)]
pub struct CompactClaimIndex<'info> {
    #[account(seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"claim_index", vault.key().as_ref()], bump = claim_index.bump, constraint = claim_index.vault == vault.key())]
    pub claim_index: Account<'info, ClaimIndex>,
    /// Permissionless crank: every removal is proven against the loan
    /// account itself, so anyone may pay for the compaction.
    pub crank: Signer<'info>,
}

#[derive(Accounts)]
pub struct DeactivateStake<'info> {
    #[account(mut, seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"stake_pos", vault.key().as_ref(), stake_position.position_id.to_le_bytes().as_ref()], bump = stake_position.bump, constraint = stake_position.vault == vault.key())]
    pub stake_position: Account<'info, StakePosition>,
    /// CHECK: the stake-program account recorded on the position; key is
    /// checked by constraint, state is enforced by the Stake program.
    #[account(mut, constraint = stake_account.key() == stake_position.stake_account)]
    pub stake_account: UncheckedAccount<'info>,
    pub crank: Signer<'info>,
    pub clock: Sysvar<'info, Clock>,
    /// CHECK: the native Stake program, target of the staking CPIs.
    #[account(address = solana_stake_interface::program::ID)]
    pub stake_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct CollectStake<'info> {
    #[account(seeds = [b"protocol"], bump = protocol.bump)]
    pub protocol: Account<'info, Protocol>,
    #[account(mut, seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"stake_pos", vault.key().as_ref(), stake_position.position_id.to_le_bytes().as_ref()], bump = stake_position.bump, constraint = stake_position.vault == vault.key())]
    pub stake_position: Account<'info, StakePosition>,
    /// CHECK: the stake-program account recorded on the position.
    #[account(mut, constraint = stake_account.key() == stake_position.stake_account)]
    pub stake_account: UncheckedAccount<'info>,
    /// CHECK: must be the protocol fee recipient; checked by constraint.
    #[account(mut, constraint = fee_recipient.key() == protocol.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
    pub crank: Signer<'info>,
    pub clock: Sysvar<'info, Clock>,
    /// CHECK: stake history sysvar, consumed by the Stake program CPI.
    pub stake_history: UncheckedAccount<'info>,
    /// CHECK: the native Stake program, target of the staking CPIs.
    #[account(address = solana_stake_interface::program::ID)]
    pub stake_program: UncheckedAccount<'info>,
}
