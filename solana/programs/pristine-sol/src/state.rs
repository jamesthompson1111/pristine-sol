use anchor_lang::prelude::*;

/// Basis-point denominator for every fee / rate in the protocol.
pub const BPS_DENOMINATOR: u128 = 10_000;
/// Simple interest is actual/365, as in the EVM original.
pub const SECONDS_PER_YEAR: i64 = 365 * 24 * 3600;

/// Clean-stack hard maximums. Initial values EQUAL these maximums and the
/// fee-update instruction is a one-way ratchet: values may only ever be
/// lowered. (Owner-directed, Dec 26 2026.)
pub const MAX_ORIGINATION_BPS: u16 = 50; // 0.5% of principal, borrower-paid, loan currency
pub const MAX_SERVICING_BPS: u16 = 10; // 0.1%/yr on the vault's ENTIRE collateral balance while >=1 loan is active, out of collateral (owner correction, Dec 27 2026)
pub const MAX_STAKING_SPREAD_BPS: u16 = 1000; // 10% of staking rewards only

/// Lockout is a borrower-set term, in years. 100 is the sanity cap (posting
/// above it fails); there is no protocol minimum — 0 years is legitimate.
pub const MAX_LOCKOUT_YEARS: u32 = 100;

/// Rate sanity cap for borrower-posted offers, matching the EVM side
/// (`rateBps <= BPS` in PristineSolVault): 10_000 bps = 100%/yr. Terms are
/// borrower-set; this is a sanity bound like the lockout cap, not a price.
pub const MAX_RATE_BPS: u32 = 10_000;

/// Minimum offer size in loan-currency smallest units. Dust offers below
/// this cannot be posted (they would occupy a loan account and a seniority
/// slot for no economic weight).
pub const MIN_LOAN_AMOUNT: u64 = 1_000_000;

/// Sane upper bound for the mock adapter's rate: micro-lamports per whole
/// token may not exceed 1e18 (= 1e12 lamports = 1,000 SOL per whole token).
pub const MAX_ADAPTER_RATE_MICRO: u64 = 1_000_000_000_000_000_000;

/// Capacity of the per-vault ordered claim index (loan ids, priority order).
pub const MAX_INDEXED_CLAIMS: usize = 512;

/// Capacity of the per-vault settlement rate-snapshot table (distinct mints
/// whose adapter rates are frozen when a surrender opens).
pub const MAX_RATE_SNAPSHOTS: usize = 8;

/// Space of a native stake account (StakeStateV2), for rent computation.
pub const STAKE_ACCOUNT_SPACE: usize = 200;

/// Auto-stake tranche: the Solana mapping of the EVM 32-ETH tranche. Whole
/// tranches of liquid collateral are delegated on deposit; the sub-tranche
/// remainder stays liquid. 1 SOL is a practical delegation unit (a stake
/// account's rent-exempt reserve is ~0.0023 SOL and is funded out of the
/// tranche itself).
pub const STAKE_TRANCHE_LAMPORTS: u64 = 1_000_000_000;

#[account]
#[derive(InitSpace)]
pub struct Protocol {
    pub authority: Pubkey,
    pub fee_recipient: Pubkey,
    pub validator_vote: Pubkey,
    pub origination_bps: u16,
    pub servicing_bps: u16,
    pub staking_spread_bps: u16,
    /// Protocol mint allowlist, managed by the protocol authority
    /// (`set_mint_allowance`). EMPTY means every mint is allowed (the
    /// bootstrap state); once at least one mint is listed, only listed
    /// mints may be offered or funded.
    #[max_len(32)]
    pub allowed_mints: Vec<Pubkey>,
    pub bump: u8,
}

/// Mock swap adapter configuration. On devnet there is no DEX liquidity, so
/// enforcement sales convert SOL -> loan currency through this adapter at an
/// operator-set rate, against pre-funded token inventory held in the
/// adapter's holdings accounts. The adapter boundary (rate read + holdings
/// payout) is the exact seam where Jupiter CPI replaces the mock on mainnet.
#[account]
#[derive(InitSpace)]
pub struct MockAdapter {
    pub authority: Pubkey,
    pub bump: u8,
}

/// Operator-set rate for one loan currency.
/// `micro_lamports_per_whole_token` = lamports of SOL per 1.0 whole token,
/// scaled by 1e6 (so a $150 SOL and $1 token => 6_666_667 lamports/token
/// => micro rate 6_666_667_000_000... stored value = lamports * 1e6).
#[account]
#[derive(InitSpace)]
pub struct Rate {
    pub mint: Pubkey,
    pub micro_lamports_per_whole_token: u64,
    /// Unix timestamp of the last `set_rate` for this mint, so consumers
    /// can judge freshness. (Settlements additionally snapshot the rate
    /// when a surrender opens — see ClaimIndex.)
    pub updated_at: i64,
    pub bump: u8,
}

/// The vault's ordered claim index: loan ids in strict priority order
/// (ascending (rank, loan_id) — funding order). This is the on-chain
/// source of truth for seniority COMPLETENESS: surrender / completion
/// pages and collateral repayments are validated against slices of this
/// index, never against caller-supplied lists alone, so a senior can no
/// longer be omitted by simply not passing its account. Settlement is
/// paged against this index (see `Vault::pending_cursor`), so any number
/// of seniors fits the transaction account limits.
///
/// The index also carries the settlement rate snapshots: when a
/// surrender opens, the adapter rate of the caller's mint and of every
/// senior mint processed is frozen here, and that settlement keeps using
/// the frozen rates even if `set_rate` moves afterwards.
#[account]
#[derive(InitSpace)]
pub struct ClaimIndex {
    pub vault: Pubkey,
    #[max_len(MAX_INDEXED_CLAIMS)]
    pub loan_ids: Vec<u64>,
    #[max_len(MAX_RATE_SNAPSHOTS)]
    pub snapshot_mints: Vec<Pubkey>,
    #[max_len(MAX_RATE_SNAPSHOTS)]
    pub snapshot_rates: Vec<u64>,
    pub bump: u8,
}

impl ClaimIndex {
    /// Freeze `rate` for `mint` in the snapshot table if not already
    /// frozen; returns the rate this settlement must use for `mint`.
    pub fn snapshot_rate(&mut self, mint: Pubkey, live_rate: u64) -> Result<u64> {
        if let Some(i) = self.snapshot_mints.iter().position(|m| *m == mint) {
            return Ok(self.snapshot_rates[i]);
        }
        require!(
            self.snapshot_mints.len() < MAX_RATE_SNAPSHOTS,
            crate::errors::PristineError::SnapshotFull
        );
        self.snapshot_mints.push(mint);
        self.snapshot_rates.push(live_rate);
        Ok(live_rate)
    }

    /// The frozen rate for `mint`, if this settlement has one.
    pub fn snapshotted_rate(&self, mint: &Pubkey) -> Option<u64> {
        self.snapshot_mints
            .iter()
            .position(|m| m == mint)
            .map(|i| self.snapshot_rates[i])
    }

    pub fn clear_snapshots(&mut self) {
        self.snapshot_mints.clear();
        self.snapshot_rates.clear();
    }

    /// Evict every snapshot except `mint`'s (Wonder Full fix, Dec 28,
    /// 2026 — H-19a). Snapshots used to accumulate across ALL pages of a
    /// settlement until it ended, so a senior stack spanning more than
    /// MAX_RATE_SNAPSHOTS distinct mints bricked enforcement with
    /// SnapshotFull no matter how small each page was. Settlement pages
    /// now re-freeze only the current page's mints: at each page start
    /// every snapshot except the surrendering claim's own mint (whose
    /// rate stays frozen from the moment the surrender opened) is
    /// dropped, and the page's senior mints are frozen fresh. A single
    /// page spanning more distinct mints than the table still returns
    /// SnapshotFull, but the caller can always pass a smaller page, so
    /// an enforcement path always exists.
    pub fn retain_only_mint(&mut self, mint: Pubkey) {
        let mut i = self.snapshot_mints.len();
        while i > 0 {
            i -= 1;
            if self.snapshot_mints[i] != mint {
                self.snapshot_mints.remove(i);
                self.snapshot_rates.remove(i);
            }
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub borrower: Pubkey,
    pub offer_count: u64,
    /// Next loan id; also the count of claim records ever created on this
    /// vault (one per funded loan; transfers mint nothing).
    pub loan_count: u64,
    pub stake_position_count: u64,
    /// SOL held directly on the vault PDA and available now.
    pub liquid_lamports: u64,
    /// Principal lamports currently inside stake accounts (not yet collected).
    pub staked_lamports: u64,
    /// Delegated stake principal across the vault's stake accounts
    /// (funded lamports minus each account's rent-exempt reserve). Tranche
    /// math is done against this so deposits accumulate toward the next
    /// full tranche of DELEGATED stake.
    pub delegated_lamports: u64,
    /// Loans in Active or PendingSurrender status.
    pub outstanding_loans: u64,
    /// The one pending surrender, if any (one pending call at a time).
    pub pending_loan_id: Option<u64>,
    /// Settlement cursor for the pending surrender: the position in the
    /// vault's ClaimIndex of the next senior still to be processed.
    /// Settlement is complete only when the cursor reaches the pending
    /// claim's own index position. Meaningful only while
    /// `pending_loan_id` is set; reset to 0 when the slot clears.
    pub pending_cursor: u64,
    /// Aggregate accrued-but-unpaid servicing for this vault. Servicing
    /// is ONE vault-level accrual (owner correction, Dec 27 2026): it
    /// accrues at the servicing rate on the vault's ENTIRE collateral
    /// balance (liquid + staked lamports) — the loans have the entire
    /// collateral available — and only while at least one loan is
    /// active. There is no per-loan servicing basis and no stacking
    /// across concurrent loans.
    pub servicing_outstanding_lamports: u64,
    /// Last timestamp the vault-level servicing accrual was checkpointed
    /// to. 0 = never checkpointed; the first servicing touch sets it
    /// without accruing (no interval before the first touch can count).
    pub last_servicing_ts: i64,
    // --- reputation counters (public record; reputation is the underwriting)
    pub loans_taken: u64,
    pub loans_fully_repaid: u64,
    pub loans_shorted: u64,
    /// Raw loan-currency units summed across currencies (indicative only;
    /// per-loan truth lives on the Loan accounts and in the event stream).
    pub total_repaid: u128,
    pub total_shortfall: u128,
    pub bump: u8,
}

/// A borrower's posted terms. The term sheet is exactly four fields —
/// currency, amount, rate, lockout years — and a lender's only action is to
/// fund them unchanged.
#[account]
#[derive(InitSpace)]
pub struct Offer {
    pub vault: Pubkey,
    pub offer_id: u64,
    pub currency_mint: Pubkey,
    pub amount: u64,
    pub rate_bps: u32,
    pub lockout_years: u32,
    /// 0 = no expiry.
    pub expires_at: i64,
    pub open: bool,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum LoanStatus {
    Active,
    PendingSurrender,
    Repaid,
    ResolvedUnrecovered,
}

/// A funded loan AND the claim instrument in one program account. On Solana
/// a bare SPL token could be transferred outside the program, bypassing
/// accrual, seniority and the surrender rules, so the claim is a
/// program-owned account whose `holder` field is authoritative and which
/// moves only through `transfer_claim`.
/// The PDA address (vault, loan_id) is the claim's identity — the analogue
/// of the EVM claim NFT's tokenId.
#[account]
#[derive(InitSpace)]
pub struct Loan {
    pub vault: Pubkey,
    pub loan_id: u64,
    /// Priority rank: funding order of the originating loan. Ranks are
    /// unique per loan and never change; within the waterfall, claims pay
    /// in ascending (rank, loan_id) order.
    pub rank: u64,
    pub borrower: Pubkey,
    /// Original funder.
    pub lender: Pubkey,
    /// Current claim holder. Every payment goes to the current holder.
    pub holder: Pubkey,
    pub currency_mint: Pubkey,
    pub currency_decimals: u8,
    pub principal: u64,
    pub rate_bps: u32,
    pub funded_at: i64,
    /// funding time + borrower's lockout years. Surrender is refused before
    /// this instant — the program will not accept the instrument early.
    pub unlock_time: i64,
    /// u128 (Wonder Full fix, Dec 28, 2026 — H-17/H-21): at legal terms
    /// (100%/yr, up to 100-year lockouts, high-decimals mints) accrued
    /// interest exceeds u64 in ordinary time; as a u64 every accrual
    /// touch errored Overflow and the loan — and its enforcement —
    /// froze permanently. Interest accrues in u128 end to end; checked
    /// conversion to u64 happens only at the SPL transfer boundary
    /// (payments themselves are u64 amounts).
    pub accrued_interest: u128,
    pub last_accrual_ts: i64,
    // Servicing is vault-level (see Vault::servicing_outstanding_lamports):
    // a loan carries NO servicing basis or servicing ledger of its own.
    // The old per-loan `servicing_basis_lamports` (principal's SOL value
    // at funding, scaled pro-rata as principal settled — Phase 2 fix 11b)
    // was removed by the owner's Dec 27, 2026 correction.
    pub status: LoanStatus,
    /// Valid while status == PendingSurrender: the amount (currency units)
    /// the surrendering holder asked for; 0 = the full claim. u128 for
    /// the same reason as `accrued_interest`: the ask is capped by the
    /// claim's outstanding, which is now a u128 quantity.
    pub pending_ask: u128,
    /// Valid while status == PendingSurrender (Wonder Full fix, Dec 28,
    /// 2026 — H-27): true once any senior claim has been TERMINALLY
    /// settled (paid in full or written off short) under this pending
    /// surrender. Terminal settlements cannot be unwound, so once this
    /// is set `cancel_pending_surrender` is barred — the surrender must
    /// complete (or be released by the zero-recovery gate, which is the
    /// program's own remedy, not a holder walk-back).
    pub pending_senior_settled: bool,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum StakePositionState {
    /// Placeholder record created alongside a deposit that did not stake.
    Empty,
    Delegated,
    Deactivating,
    Collected,
}

#[account]
#[derive(InitSpace)]
pub struct StakePosition {
    pub vault: Pubkey,
    pub position_id: u64,
    pub stake_account: Pubkey,
    /// Lamports moved into the stake account (rent reserve included).
    pub principal_lamports: u64,
    /// Delegated stake principal inside the account (principal minus the
    /// rent-exempt reserve) — what the Stake program actually delegates.
    pub delegated_lamports: u64,
    pub state: StakePositionState,
    pub bump: u8,
    pub stake_bump: u8,
}

// ---------------------------------------------------------------- events
// Every state-changing path emits a complete public record: borrower, loan,
// amounts and outcome — reputation is reconstructed from logs alone.

#[event]
pub struct ProtocolInitialized {
    pub authority: Pubkey,
    pub fee_recipient: Pubkey,
    pub validator_vote: Pubkey,
}

#[event]
pub struct FeesUpdated {
    pub origination_bps: u16,
    pub servicing_bps: u16,
    pub staking_spread_bps: u16,
}

#[event]
pub struct VaultCreated {
    pub vault: Pubkey,
    pub borrower: Pubkey,
}

#[event]
pub struct Deposited {
    pub vault: Pubkey,
    pub borrower: Pubkey,
    pub amount: u64,
    pub staked_amount: u64,
    pub position_id: Option<u64>,
}

#[event]
pub struct Withdrawn {
    pub vault: Pubkey,
    pub borrower: Pubkey,
    pub amount: u64,
    pub servicing_paid: u64,
}

#[event]
pub struct StakeDeactivated {
    pub vault: Pubkey,
    pub position_id: u64,
    pub stake_account: Pubkey,
}

#[event]
pub struct StakeCollected {
    pub vault: Pubkey,
    pub position_id: u64,
    pub principal: u64,
    pub reward: u64,
    pub spread: u64,
}

#[event]
pub struct OfferPosted {
    pub vault: Pubkey,
    pub offer_id: u64,
    pub borrower: Pubkey,
    pub currency_mint: Pubkey,
    pub amount: u64,
    pub rate_bps: u32,
    pub lockout_years: u32,
}

#[event]
pub struct OfferCancelled {
    pub vault: Pubkey,
    pub offer_id: u64,
}

#[event]
pub struct OfferFunded {
    pub vault: Pubkey,
    pub offer_id: u64,
    pub loan_id: u64,
    pub borrower: Pubkey,
    pub lender: Pubkey,
    pub currency_mint: Pubkey,
    pub amount: u64,
    pub rate_bps: u32,
    pub lockout_years: u32,
    pub unlock_time: i64,
    pub origination_fee: u64,
}

#[event]
pub struct Repayment {
    pub vault: Pubkey,
    pub borrower: Pubkey,
    pub loan_id: u64,
    pub payer: Pubkey,
    pub holder: Pubkey,
    pub amount: u64,
    pub interest_portion: u64,
    pub principal_portion: u64,
    pub fully_repaid: bool,
}

#[event]
pub struct ClaimTransferred {
    pub vault: Pubkey,
    pub loan_id: u64,
    pub from: Pubkey,
    pub to: Pubkey,
}

#[event]
pub struct ServicingSettled {
    pub vault: Pubkey,
    /// u64::MAX when settled in aggregate at withdrawal.
    pub loan_id: u64,
    pub amount_lamports: u64,
}

#[event]
pub struct SurrenderPending {
    pub vault: Pubkey,
    pub loan_id: u64,
    pub ask: u64,
}

#[event]
pub struct SurrenderCancelled {
    pub vault: Pubkey,
    pub loan_id: u64,
}

#[event]
pub struct WaterfallPayment {
    pub vault: Pubkey,
    pub borrower: Pubkey,
    pub loan_id: u64,
    pub holder: Pubkey,
    pub currency_mint: Pubkey,
    pub amount: u64,
    pub sol_spent: u64,
    pub fully_paid: bool,
}

#[event]
pub struct SurrenderExecuted {
    pub vault: Pubkey,
    pub loan_id: u64,
    pub ask: u64,
    pub paid: u64,
}

#[event]
pub struct ShortfallRecorded {
    pub vault: Pubkey,
    pub borrower: Pubkey,
    pub loan_id: u64,
    /// u128 (Wonder Full fix, Dec 28, 2026 — H-17): a written-off
    /// balance is principal + accrued interest, and the interest side
    /// is a u128 quantity now.
    pub amount: u128,
}

#[event]
pub struct AdapterSinkWithdrawn {
    pub adapter: Pubkey,
    pub to: Pubkey,
    pub amount: u64,
}

#[event]
pub struct MintAllowanceSet {
    pub mint: Pubkey,
    pub allowed: bool,
}
