use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub mod errors;
pub mod logic;
pub mod state;

use errors::PristineError;
use logic::*;
use state::*;

declare_id!("3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN");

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
        let protocol = &mut ctx.accounts.protocol;
        protocol.authority = ctx.accounts.authority.key();
        protocol.fee_recipient = fee_recipient;
        protocol.validator_vote = validator_vote;
        // Clean stack: initial values ARE the hard maximums.
        protocol.origination_bps = MAX_ORIGINATION_BPS;
        protocol.servicing_bps = MAX_SERVICING_BPS;
        protocol.transfer_bps = MAX_TRANSFER_BPS;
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
        transfer_bps: u16,
        staking_spread_bps: u16,
    ) -> Result<()> {
        let protocol = &mut ctx.accounts.protocol;
        for (new, current, cap) in [
            (origination_bps, protocol.origination_bps, MAX_ORIGINATION_BPS),
            (servicing_bps, protocol.servicing_bps, MAX_SERVICING_BPS),
            (transfer_bps, protocol.transfer_bps, MAX_TRANSFER_BPS),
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
        protocol.transfer_bps = transfer_bps;
        protocol.staking_spread_bps = staking_spread_bps;
        emit!(FeesUpdated {
            origination_bps,
            servicing_bps,
            transfer_bps,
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
        let adapter = &mut ctx.accounts.adapter;
        adapter.authority = ctx.accounts.authority.key();
        adapter.bump = ctx.bumps.adapter;
        Ok(())
    }

    pub fn init_adapter_holdings(_ctx: Context<InitAdapterHoldings>) -> Result<()> {
        Ok(())
    }

    pub fn set_rate(ctx: Context<SetRate>, micro_lamports_per_whole_token: u64) -> Result<()> {
        require!(
            micro_lamports_per_whole_token > 0,
            PristineError::RateNotSet
        );
        let rate = &mut ctx.accounts.rate;
        rate.mint = ctx.accounts.mint.key();
        rate.micro_lamports_per_whole_token = micro_lamports_per_whole_token;
        rate.bump = ctx.bumps.rate;
        Ok(())
    }

    // ------------------------------------------------------------ vault

    pub fn create_vault(ctx: Context<CreateVault>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.borrower = ctx.accounts.borrower.key();
        vault.bump = ctx.bumps.vault;
        emit!(VaultCreated {
            vault: vault.key(),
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
    /// Funding route: the system program will not move lamports out of the
    /// data-carrying vault PDA, so a stake tranche is funded by the
    /// borrower directly out of this deposit (the stake account's
    /// create_account names the borrower as the funding signer), and only
    /// the liquid remainder moves borrower -> vault. A tranche is staked
    /// only when this deposit alone covers it; a tranche that would need
    /// lamports already sitting in the vault is deferred to a later
    /// deposit. The vault's accounting is identical either way.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, PristineError::ZeroAmount);
        let vault_key = ctx.accounts.vault.key();
        let borrower_key = ctx.accounts.borrower.key();

        let mut staked_amount = 0u64;
        let mut staked_position: Option<u64> = None;

        // Decide the staking split BEFORE moving any SOL: tranches are
        // computed on the post-deposit liquid balance, but a tranche is
        // only staked when this deposit alone can fund it (see the
        // funding-route note above).
        let frozen = ctx.accounts.vault.pending_loan_id.is_some();
        let projected_liquid = ctx
            .accounts
            .vault
            .liquid_lamports
            .checked_add(amount)
            .ok_or(PristineError::Overflow)?;
        let tranches = projected_liquid / STAKE_TRANCHE_LAMPORTS;
        let desired_stake = if frozen {
            0
        } else {
            tranches
                .checked_mul(STAKE_TRANCHE_LAMPORTS)
                .ok_or(PristineError::Overflow)?
        };
        let stake_amount = if desired_stake <= amount {
            desired_stake
        } else {
            0
        };

        // SOL in: the liquid remainder moves borrower -> vault PDA. The
        // staked tranche (if any) is funded by the borrower straight into
        // the stake account inside create_and_delegate_stake below.
        let liquid_in = amount - stake_amount;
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
            .checked_sub(stake_amount)
            .ok_or(PristineError::InsufficientLiquid)?;

        if stake_amount > 0 {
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
                    principal_lamports: stake_amount,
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
                stake_amount,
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
                .checked_add(stake_amount)
                .ok_or(PristineError::Overflow)?;
            vault.stake_position_count = vault
                .stake_position_count
                .checked_add(1)
                .ok_or(PristineError::Overflow)?;
            staked_amount = stake_amount;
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
    /// accrued aggregate), then the borrower withdraws.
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
        require!(amount > 0, PristineError::ZeroAmount);
        require!(lockout_years <= MAX_LOCKOUT_YEARS, PristineError::LockoutTooLong);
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
    /// no term parameters: principal moves lender -> borrower in full, and
    /// the origination fee is pulled from the borrower (in the loan
    /// currency, from the borrower's own funds — via the SPL delegate the
    /// borrower set to the vault PDA when posting) in the same transaction.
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

        // principal: lender -> borrower, in full
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.lender_token.to_account_info(),
                    to: ctx.accounts.borrower_token.to_account_info(),
                    authority: ctx.accounts.lender.to_account_info(),
                },
            ),
            amount,
        )?;

        // origination fee: borrower -> fee recipient, pulled by the vault
        // PDA as the borrower's SPL delegate. Never netted from proceeds.
        let fee = if protocol.origination_bps > 0 {
            ceil_div(
                amount as u128 * protocol.origination_bps as u128,
                BPS_DENOMINATOR,
            ) as u64
        } else {
            0
        };
        if fee > 0 {
            let borrower_key = ctx.accounts.vault.borrower;
            let vault_bump = ctx.accounts.vault.bump;
            let seeds: &[&[u8]] = &[b"vault", borrower_key.as_ref(), &[vault_bump]];
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.borrower_token.to_account_info(),
                        to: ctx.accounts.fee_token.to_account_info(),
                        authority: ctx.accounts.vault.to_account_info(),
                    },
                    &[seeds],
                ),
                fee,
            )?;
        }

        let basis = quote_sol_for_units(
            amount,
            ctx.accounts.mint.decimals,
            ctx.accounts.rate.micro_lamports_per_whole_token,
        )?;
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
        loan.servicing_basis_lamports = basis;
        loan.accrued_servicing_lamports = 0;
        loan.servicing_paid_lamports = 0;
        loan.last_servicing_ts = now;
        loan.is_fee_claim = false;
        loan.status = LoanStatus::Active;
        loan.pending_ask = 0;
        loan.bump = ctx.bumps.loan;

        let loan_id = loan.loan_id;
        offer.open = false;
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
            servicing_basis_lamports: basis,
        });
        Ok(())
    }

    // ------------------------------------------------------------ repayment

    /// Direct repayment of a claim, in the loan currency, paid to the
    /// claim's CURRENT holder. Interest settles first. The borrower's
    /// accrued servicing on this claim is drawn from liquid collateral in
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
        let servicing_bps = ctx.accounts.protocol.servicing_bps;
        let vault_ai = ctx.accounts.vault.to_account_info();
        let fee_ai = ctx.accounts.fee_recipient.to_account_info();
        {
            let vault = &mut ctx.accounts.vault;
            accrue_interest(loan, now);
            accrue_servicing(loan, vault, servicing_bps, now);
            settle_servicing(loan, vault, &vault_ai, &fee_ai)?;
        }

        let debt = loan
            .principal
            .checked_add(loan.accrued_interest)
            .ok_or(PristineError::Overflow)?;
        let applied = amount.min(debt);
        require!(applied > 0, PristineError::ZeroAmount);
        let interest_portion = applied.min(loan.accrued_interest);
        let principal_portion = applied - interest_portion;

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
            let vault = &mut ctx.accounts.vault;
            vault.outstanding_loans = vault.outstanding_loans.saturating_sub(1);
            vault.loans_fully_repaid = vault.loans_fully_repaid.saturating_add(1);
            if was_pending {
                vault.pending_loan_id = None;
            }
        }
        ctx.accounts.vault.total_repaid = ctx
            .accounts
            .vault
            .total_repaid
            .checked_add(applied as u128)
            .ok_or(PristineError::Overflow)?;
        emit!(Repayment {
            vault: loan.vault,
            borrower,
            loan_id,
            payer: ctx.accounts.payer.key(),
            holder,
            amount: applied,
            interest_portion,
            principal_portion,
            fully_repaid: fully,
        });
        Ok(())
    }

    /// Collateral-funded repayment of the SENIOR claim only: the vault
    /// sells its own SOL through the adapter and pays the senior holder,
    /// bounded by the borrower's maximum SOL input.
    pub fn repay_from_collateral(
        ctx: Context<RepayFromCollateral>,
        currency_amount: u64,
        max_sol_in: u64,
    ) -> Result<()> {
        require!(currency_amount > 0, PristineError::ZeroAmount);
        let now = ctx.accounts.clock.unix_timestamp;
        // seniority check: no other active claim may rank ahead of this one
        for ai in ctx.remaining_accounts.iter() {
            if ai.key() == ctx.accounts.loan.key() {
                continue;
            }
            require!(
                ai.owner == ctx.program_id,
                PristineError::InvalidLoanAccount
            );
            let other = Loan::try_deserialize(&mut &ai.data.borrow()[..])?;
            if other.vault == ctx.accounts.loan.vault
                && other.status == LoanStatus::Active
                && (other.rank, other.loan_id)
                    < (ctx.accounts.loan.rank, ctx.accounts.loan.loan_id)
            {
                return err!(PristineError::SeniorStillActive);
            }
        }

        let loan = &mut ctx.accounts.loan;
        require!(loan.status == LoanStatus::Active, PristineError::LoanNotActive);
        let servicing_bps = ctx.accounts.protocol.servicing_bps;
        let vault_ai = ctx.accounts.vault.to_account_info();
        let fee_ai = ctx.accounts.fee_recipient.to_account_info();
        {
            let vault = &mut ctx.accounts.vault;
            accrue_interest(loan, now);
            accrue_servicing(loan, vault, servicing_bps, now);
            settle_servicing(loan, vault, &vault_ai, &fee_ai)?;
        }
        let debt = loan
            .principal
            .checked_add(loan.accrued_interest)
            .ok_or(PristineError::Overflow)?;
        let applied = currency_amount.min(debt);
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

        let interest_portion = applied.min(loan.accrued_interest);
        let principal_portion = applied - interest_portion;
        loan.accrued_interest -= interest_portion;
        loan.principal -= principal_portion;
        let fully = loan.principal == 0 && loan.accrued_interest == 0;
        let holder = loan.holder;
        let loan_id = loan.loan_id;
        let borrower = loan.borrower;
        if fully {
            loan.status = LoanStatus::Repaid;
            let vault = &mut ctx.accounts.vault;
            vault.outstanding_loans = vault.outstanding_loans.saturating_sub(1);
            vault.loans_fully_repaid = vault.loans_fully_repaid.saturating_add(1);
        }
        ctx.accounts.vault.total_repaid = ctx
            .accounts
            .vault
            .total_repaid
            .checked_add(applied as u128)
            .ok_or(PristineError::Overflow)?;
        emit!(Repayment {
            vault: loan.vault,
            borrower,
            loan_id,
            payer: borrower,
            holder,
            amount: applied,
            interest_portion,
            principal_portion,
            fully_repaid: fully,
        });
        Ok(())
    }

    // ------------------------------------------------------------ claim transfer

    /// The ONLY way a claim changes hands. The claim itself pays: its
    /// outstanding balance (principal + interest) shrinks by the transfer
    /// fee, and the shaved slice is created as a fee claim at the SAME rank,
    /// held by the fee recipient. Total claims against the vault are
    /// unchanged; no cash moves at transfer time.
    pub fn transfer_claim(ctx: Context<TransferClaim>, new_holder: Pubkey) -> Result<()> {
        let now = ctx.accounts.clock.unix_timestamp;
        let transfer_bps = ctx.accounts.protocol.transfer_bps;
        let fee_recipient = ctx.accounts.protocol.fee_recipient;
        let loan = &mut ctx.accounts.loan;
        require!(loan.status == LoanStatus::Active, PristineError::LoanNotActive);
        let servicing_bps = ctx.accounts.protocol.servicing_bps;
        {
            let vault = &mut ctx.accounts.vault;
            accrue_interest(loan, now);
            accrue_servicing(loan, vault, servicing_bps, now);
        }
        let from = loan.holder;
        let outstanding = loan
            .principal
            .checked_add(loan.accrued_interest)
            .ok_or(PristineError::Overflow)?;
        let haircut = if transfer_bps > 0 {
            ceil_div(outstanding as u128 * transfer_bps as u128, BPS_DENOMINATOR) as u64
        } else {
            0
        };
        // shave, interest first
        let interest_part = haircut.min(loan.accrued_interest);
        loan.accrued_interest -= interest_part;
        loan.principal -= haircut - interest_part;
        // the slice takes a pro-rata share of the servicing basis; the
        // source claim's accrued servicing ledger stays whole with it
        let slice_basis = if outstanding > 0 {
            (loan.servicing_basis_lamports as u128 * haircut as u128 / outstanding as u128)
                as u64
        } else {
            0
        };
        loan.servicing_basis_lamports -= slice_basis;

        let slice = &mut ctx.accounts.fee_loan;
        slice.vault = loan.vault;
        slice.loan_id = ctx.accounts.vault.loan_count;
        slice.rank = loan.rank;
        slice.borrower = loan.borrower;
        slice.lender = loan.lender;
        slice.holder = fee_recipient;
        slice.currency_mint = loan.currency_mint;
        slice.currency_decimals = loan.currency_decimals;
        slice.principal = haircut;
        slice.rate_bps = loan.rate_bps;
        slice.funded_at = now;
        slice.unlock_time = loan.unlock_time;
        slice.accrued_interest = 0;
        slice.last_accrual_ts = now;
        slice.servicing_basis_lamports = slice_basis;
        slice.accrued_servicing_lamports = 0;
        slice.servicing_paid_lamports = 0;
        slice.last_servicing_ts = now;
        slice.is_fee_claim = true;
        slice.status = if haircut == 0 {
            LoanStatus::Repaid
        } else {
            LoanStatus::Active
        };
        slice.pending_ask = 0;
        slice.bump = ctx.bumps.fee_loan;
        let fee_loan_id = slice.loan_id;

        let vault = &mut ctx.accounts.vault;
        vault.loan_count = vault
            .loan_count
            .checked_add(1)
            .ok_or(PristineError::Overflow)?;
        if haircut > 0 {
            vault.outstanding_loans = vault
                .outstanding_loans
                .checked_add(1)
                .ok_or(PristineError::Overflow)?;
        }
        loan.holder = new_holder;
        emit!(ClaimTransferred {
            vault: loan.vault,
            loan_id: loan.loan_id,
            from,
            to: new_holder,
            haircut_amount: haircut,
            fee_loan_id,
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
    /// Remaining accounts: for each senior claim, a quad of
    /// [loan account, holder token account, rate account, adapter holdings
    /// account], in ascending (rank, loan_id) order.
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
        let mut seniors = parse_seniors(
            ctx.remaining_accounts,
            ctx.program_id,
            vault_key,
            ctx.accounts.adapter.key(),
            ctx.accounts.loan.rank,
            ctx.accounts.loan.loan_id,
        )?;
        // plan: full settlement cost of seniors + the caller's attempted ask
        let mut legs: Vec<(u64, u8, u64)> = Vec::new();
        for leg in seniors.iter() {
            legs.push((
                outstanding_at(&leg.loan, now),
                leg.loan.currency_decimals,
                leg.io.micro_rate,
            ));
        }
        let caller_outstanding = outstanding_at(&ctx.accounts.loan, now);
        let attempted = if ask == 0 {
            caller_outstanding
        } else {
            ask.min(caller_outstanding)
        };
        legs.push((
            attempted,
            ctx.accounts.loan.currency_decimals,
            ctx.accounts.rate.micro_lamports_per_whole_token,
        ));
        let cost = plan_sol_cost(&legs)?;

        if ctx.accounts.vault.liquid_lamports < cost && ctx.accounts.vault.staked_lamports > 0 {
            // collateral exists but is staked: pend while exits run
            let loan = &mut ctx.accounts.loan;
            loan.status = LoanStatus::PendingSurrender;
            loan.pending_ask = ask;
            ctx.accounts.vault.pending_loan_id = Some(loan.loan_id);
            emit!(SurrenderPending {
                vault: vault_key,
                loan_id: loan.loan_id,
                ask,
            });
            return Ok(());
        }

        let caller_io = LegIo {
            holder_token_ai: ctx.accounts.holder_token.to_account_info(),
            holdings_ai: ctx.accounts.adapter_holdings.to_account_info(),
            micro_rate: ctx.accounts.rate.micro_lamports_per_whole_token,
        };
        let vault_ai = ctx.accounts.vault.to_account_info();
        let paid = {
            let vault = &mut ctx.accounts.vault;
            let loan = &mut ctx.accounts.loan;
            run_waterfall(
                vault,
                &vault_ai,
                vault_key,
                &ctx.accounts.adapter.to_account_info(),
                ctx.accounts.adapter.bump,
                &ctx.accounts.adapter_sink.to_account_info(),
                &ctx.accounts.token_program.to_account_info(),
                ctx.program_id,
                loan,
                &caller_io,
                &mut seniors,
                ask,
                now,
            )?
        };
        emit!(SurrenderExecuted {
            vault: vault_key,
            loan_id: ctx.accounts.loan.loan_id,
            ask,
            paid,
        });
        Ok(())
    }

    /// Permissionless completion of a pending surrender, once stake exits
    /// have been collected back to liquid. If stake is still locked that
    /// could cover the plan, this fails with StillPending; if total
    /// collateral genuinely cannot cover it, the waterfall settles
    /// terminally with what is liquid.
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
        let mut seniors = parse_seniors(
            ctx.remaining_accounts,
            ctx.program_id,
            vault_key,
            ctx.accounts.adapter.key(),
            ctx.accounts.loan.rank,
            ctx.accounts.loan.loan_id,
        )?;
        let mut legs: Vec<(u64, u8, u64)> = Vec::new();
        for leg in seniors.iter() {
            legs.push((
                outstanding_at(&leg.loan, now),
                leg.loan.currency_decimals,
                leg.io.micro_rate,
            ));
        }
        let caller_outstanding = outstanding_at(&ctx.accounts.loan, now);
        let attempted = if ask == 0 {
            caller_outstanding
        } else {
            ask.min(caller_outstanding)
        };
        legs.push((
            attempted,
            ctx.accounts.loan.currency_decimals,
            ctx.accounts.rate.micro_lamports_per_whole_token,
        ));
        let cost = plan_sol_cost(&legs)?;
        if ctx.accounts.vault.liquid_lamports < cost && ctx.accounts.vault.staked_lamports > 0 {
            return err!(PristineError::StillPending);
        }

        let caller_io = LegIo {
            holder_token_ai: ctx.accounts.holder_token.to_account_info(),
            holdings_ai: ctx.accounts.adapter_holdings.to_account_info(),
            micro_rate: ctx.accounts.rate.micro_lamports_per_whole_token,
        };
        let vault_ai = ctx.accounts.vault.to_account_info();
        let paid = {
            let vault = &mut ctx.accounts.vault;
            let loan = &mut ctx.accounts.loan;
            run_waterfall(
                vault,
                &vault_ai,
                vault_key,
                &ctx.accounts.adapter.to_account_info(),
                ctx.accounts.adapter.bump,
                &ctx.accounts.adapter_sink.to_account_info(),
                &ctx.accounts.token_program.to_account_info(),
                ctx.program_id,
                loan,
                &caller_io,
                &mut seniors,
                ask,
                now,
            )?
        };
        ctx.accounts.vault.pending_loan_id = None;
        emit!(SurrenderExecuted {
            vault: vault_key,
            loan_id: ctx.accounts.loan.loan_id,
            ask,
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
        loan.status = LoanStatus::Active;
        loan.pending_ask = 0;
        ctx.accounts.vault.pending_loan_id = None;
        emit!(SurrenderCancelled {
            vault: loan.vault,
            loan_id: loan.loan_id,
        });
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
        {
            let vault = &mut ctx.accounts.vault;
            vault.liquid_lamports = vault
                .liquid_lamports
                .checked_add(balance)
                .ok_or(PristineError::Overflow)?;
            vault.staked_lamports = vault.staked_lamports.saturating_sub(principal);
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

/// Validate and parse the senior-claim quads passed as remaining accounts:
/// [loan, holder token account, rate account, adapter holdings account] per
/// senior, strictly ascending by (rank, loan_id), every one senior to the
/// surrendering claim, every account the genuine PDA / holder account.
fn parse_seniors<'info>(
    remaining: &[AccountInfo<'info>],
    program_id: &Pubkey,
    vault_key: Pubkey,
    adapter_key: Pubkey,
    caller_rank: u64,
    caller_loan_id: u64,
) -> Result<Vec<ClaimLeg<'info>>> {
    require!(
        remaining.len() % 4 == 0,
        PristineError::InvalidLoanAccount
    );
    let mut legs: Vec<ClaimLeg> = Vec::new();
    let mut prev: Option<(u64, u64)> = None;
    for quad in remaining.chunks(4) {
        let loan_ai = &quad[0];
        let holder_token_ai = &quad[1];
        let rate_ai = &quad[2];
        let holdings_ai = &quad[3];
        require!(loan_ai.owner == program_id, PristineError::InvalidLoanAccount);
        let loan = Loan::try_deserialize(&mut &loan_ai.data.borrow()[..])?;
        require!(loan.vault == vault_key, PristineError::WrongVault);
        require!(
            loan.status == LoanStatus::Active,
            PristineError::LoanNotActive
        );
        let key = (loan.rank, loan.loan_id);
        require!(
            key < (caller_rank, caller_loan_id),
            PristineError::ClaimantNotSenior
        );
        if let Some(p) = prev {
            require!(key > p, PristineError::UnsortedClaimants);
        }
        prev = Some(key);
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
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateVault<'info> {
    #[account(init, payer = borrower, space = 8 + Vault::INIT_SPACE, seeds = [b"vault", borrower.key().as_ref()], bump)]
    pub vault: Account<'info, Vault>,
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
    #[account(
        init,
        payer = holder,
        space = 8 + Loan::INIT_SPACE,
        seeds = [b"loan", vault.key().as_ref(), vault.loan_count.to_le_bytes().as_ref()],
        bump,
    )]
    pub fee_loan: Account<'info, Loan>,
    #[account(mut)]
    pub holder: Signer<'info>,
    pub clock: Sysvar<'info, Clock>,
    pub system_program: Program<'info, System>,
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
    pub clock: Sysvar<'info, Clock>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CancelPendingSurrender<'info> {
    #[account(mut, seeds = [b"vault", vault.borrower.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"loan", vault.key().as_ref(), loan.loan_id.to_le_bytes().as_ref()], bump = loan.bump, constraint = loan.vault == vault.key(), constraint = loan.holder == holder.key())]
    pub loan: Account<'info, Loan>,
    pub holder: Signer<'info>,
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
