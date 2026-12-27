use anchor_lang::prelude::*;

/// Basis-point denominator for every fee / rate in the protocol.
pub const BPS_DENOMINATOR: u128 = 10_000;
/// Simple interest is actual/365, as in the EVM original.
pub const SECONDS_PER_YEAR: i64 = 365 * 24 * 3600;

/// Clean-stack hard maximums. Initial values EQUAL these maximums and the
/// fee-update instruction is a one-way ratchet: values may only ever be
/// lowered. (Owner-directed, Dec 26 2026.)
pub const MAX_ORIGINATION_BPS: u16 = 50; // 0.5% of principal, borrower-paid, loan currency
pub const MAX_SERVICING_BPS: u16 = 10; // 0.1%/yr on the SOL value of principal, out of collateral
pub const MAX_TRANSFER_BPS: u16 = 50; // 0.5% claim haircut on holder-to-holder transfer
pub const MAX_STAKING_SPREAD_BPS: u16 = 1000; // 10% of staking rewards only

/// Lockout is a borrower-set term, in years. 100 is the sanity cap (posting
/// above it fails); there is no protocol minimum — 0 years is legitimate.
pub const MAX_LOCKOUT_YEARS: u32 = 100;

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
    pub transfer_bps: u16,
    pub staking_spread_bps: u16,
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
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub borrower: Pubkey,
    pub offer_count: u64,
    /// Next loan id; also the count of claim records ever created on this
    /// vault (funded loans + haircut slices share the id space, as in the
    /// EVM original where tokenId = loanId + 1 over one sequence).
    pub loan_count: u64,
    pub stake_position_count: u64,
    /// SOL held directly on the vault PDA and available now.
    pub liquid_lamports: u64,
    /// Principal lamports currently inside stake accounts (not yet collected).
    pub staked_lamports: u64,
    /// Loans in Active or PendingSurrender status.
    pub outstanding_loans: u64,
    /// The one pending surrender, if any (one pending call at a time).
    pub pending_loan_id: Option<u64>,
    /// Aggregate accrued-but-unpaid servicing across this vault's loans.
    pub servicing_outstanding_lamports: u64,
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
/// a bare SPL token could be transferred outside the program, bypassing the
/// transfer haircut, so the claim is a program-owned account whose `holder`
/// field is authoritative and which moves only through `transfer_claim`.
/// The PDA address (vault, loan_id) is the claim's identity — the analogue
/// of the EVM claim NFT's tokenId.
#[account]
#[derive(InitSpace)]
pub struct Loan {
    pub vault: Pubkey,
    pub loan_id: u64,
    /// Priority rank: funding order of the originating loan. Haircut slices
    /// inherit their source claim's rank; within a rank, lower loan_id pays
    /// first (a claim before its own slices).
    pub rank: u64,
    pub borrower: Pubkey,
    /// Original funder (for a fee slice: the source claim's funder).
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
    pub accrued_interest: u64,
    pub last_accrual_ts: i64,
    /// SOL value of the principal at funding (adapter quote). Servicing
    /// accrues on this basis; it moves pro-rata to haircut slices.
    pub servicing_basis_lamports: u64,
    pub accrued_servicing_lamports: u64,
    pub servicing_paid_lamports: u64,
    pub last_servicing_ts: i64,
    pub is_fee_claim: bool,
    pub status: LoanStatus,
    /// Valid while status == PendingSurrender: the amount (currency units)
    /// the surrendering holder asked for; 0 = the full claim.
    pub pending_ask: u64,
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
    pub transfer_bps: u16,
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
    pub servicing_basis_lamports: u64,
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
    pub haircut_amount: u64,
    pub fee_loan_id: u64,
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
    pub amount: u64,
}
