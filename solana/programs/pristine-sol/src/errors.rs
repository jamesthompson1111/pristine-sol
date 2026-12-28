use anchor_lang::prelude::*;

#[error_code]
pub enum PristineError {
    #[msg("fee values may only be lowered, never raised")]
    FeeRaiseNotAllowed,
    #[msg("fee value exceeds the clean-stack hard maximum")]
    FeeAboveCap,
    #[msg("lockout exceeds the 100-year sanity cap")]
    LockoutTooLong,
    #[msg("amount must be greater than zero")]
    ZeroAmount,
    #[msg("offer is not open")]
    OfferClosed,
    #[msg("offer has expired")]
    OfferExpired,
    #[msg("signer is not the vault borrower")]
    NotBorrower,
    #[msg("signer is not the claim holder")]
    NotHolder,
    #[msg("lockout active: the program will not accept this instrument yet")]
    LockoutActive,
    #[msg("loan is not active")]
    LoanNotActive,
    #[msg("a surrender is already pending on this vault")]
    PendingCallExists,
    #[msg("no surrender is pending on this vault")]
    NoPendingCall,
    #[msg("insufficient liquid collateral")]
    InsufficientLiquid,
    #[msg("vault still has outstanding debt")]
    DebtOutstanding,
    #[msg("nothing to stake: liquid balance is below one tranche")]
    NothingToStake,
    #[msg("stake is not fully deactivated yet")]
    StakeNotReady,
    #[msg("surrender still pending: stake exits have not completed")]
    StillPending,
    #[msg("invalid loan account in claimant list")]
    InvalidLoanAccount,
    #[msg("invalid token account in claimant list")]
    InvalidTokenAccount,
    #[msg("invalid rate account in claimant list")]
    InvalidRateAccount,
    #[msg("invalid adapter holdings account in claimant list")]
    InvalidHoldingsAccount,
    #[msg("claimants must be passed in ascending (rank, loan_id) order")]
    UnsortedClaimants,
    #[msg("claimant is not senior to the surrendering claim")]
    ClaimantNotSenior,
    #[msg("account belongs to a different vault")]
    WrongVault,
    #[msg("no adapter rate set for this currency")]
    RateNotSet,
    #[msg("arithmetic overflow")]
    Overflow,
    #[msg("adapter holdings are short of the required currency amount")]
    AdapterInventoryShort,
    #[msg("stake position is not in the expected state")]
    StakePositionStateMismatch,
    #[msg("a senior claim is still active")]
    SeniorStillActive,
    #[msg("surrender refused: it would recover nothing for the surrendering holder")]
    SurrenderRecoversNothing,
    #[msg("signer is not the program's upgrade authority")]
    NotUpgradeAuthority,
    #[msg("rate exceeds the sanity cap")]
    RateTooHigh,
    #[msg("amount is below the protocol minimum loan size")]
    AmountBelowMinimum,
    #[msg("mint is not on the protocol allowlist")]
    MintNotAllowed,
    #[msg("mint has a freeze authority and cannot be used with the adapter")]
    MintHasFreezeAuthority,
    #[msg("mint allowlist is full")]
    AllowlistFull,
    #[msg("claim index is full")]
    IndexFull,
    #[msg("settlement rate snapshot table is full")]
    SnapshotFull,
    #[msg("new holder must be a signable on-curve key, not a PDA or the vault")]
    InvalidHolder,
    #[msg("a senior claim was terminally settled under this pending surrender; it can no longer be cancelled")]
    SeniorSettledUnderPending,
}
