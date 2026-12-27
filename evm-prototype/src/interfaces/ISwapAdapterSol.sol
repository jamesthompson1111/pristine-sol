// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title ISwapAdapterSol — exact-output SOL-collateral -> loan-token swap boundary for Pristine Sol.
/// @notice The vault acquires EXACT amounts of a loan token, paying with the SOL
///         collateral token (an ERC-20: bridged SOL / cbSOL on Base; a labeled
///         test token on Sepolia). Unlike Pristine Cash (native ETH, msg.value),
///         the adapter PULLS the collateral from the caller with transferFrom:
///         the caller approves up to `maxCollateralIn` (or exactly
///         `collateralIn` on the exact-input path) and the adapter takes only
///         what the swap actually spends.
///         No adapter output is ever used as a price oracle: nothing in Pristine
///         Sol reads a price to trigger enforcement, caps, or seizures. Quotes
///         only bound how much collateral a voluntary repayment or a
///         post-lockout waterfall call consumes, and every swap is bounded by
///         a caller-supplied maximum collateral input.
/// @dev The quote functions are deliberately NOT `view`, mirroring Pristine
///      Cash: the canonical production quoters (Uniswap QuoterV2 on Ethereum;
///      the equivalent quoter surface for Uniswap v3 / Aerodrome Slipstream on
///      Base) expose non-view, state-writing quote functions that revert under
///      STATICCALL, so a `view` declaration here would make a production
///      adapter unusable. Quotes remain read-only in effect — they change no
///      protocol state — but they must be callable with a regular CALL.
interface ISwapAdapterSol {
    /// @notice Acquire exactly `amountOut` of `token`, delivered to the caller (the vault).
    /// @dev The caller MUST have approved this adapter to pull at least the
    ///      required collateral from the caller before calling. Only the actual
    ///      spend is pulled; the caller's leftover approval is the caller's to
    ///      clear (the vault resets it to zero after every swap).
    /// @param token Loan-token address.
    /// @param amountOut Exact token amount (smallest units) to acquire.
    /// @param maxCollateralIn Maximum collateral the caller authorizes for this swap. Revert if exceeded.
    /// @return collateralSpent Collateral actually consumed.
    function swapExactCollateralForTokens(address token, uint256 amountOut, uint256 maxCollateralIn)
        external
        returns (uint256 collateralSpent);

    /// @notice Collateral required to acquire exactly `amountOut` of `token` (quote only).
    function quoteCollateralForExactTokens(address token, uint256 amountOut) external returns (uint256 collateralRequired);

    /// @notice Token amount acquirable by spending exactly `collateralIn` collateral (quote only).
    /// @dev Used ONLY by terminal shortfall settlement, where the remaining collateral
    ///      cannot cover the next waterfall step in full.
    function quoteTokensForExactCollateral(address token, uint256 collateralIn) external returns (uint256 tokensOut);

    /// @notice Spend exactly `collateralIn` of collateral (pulled from the caller,
    ///         who must have approved it) to acquire as much `token` as possible,
    ///         delivered to the caller. Used only by terminal shortfall settlement.
    /// @dev Implementations MUST bound the output from below: derive a minimum-out
    ///      from a fresh quote and the implementation's slippage bound, and revert
    ///      rather than fill below it. A zero minimum-out on this path — the one
    ///      that spends the last of the collateral — is a critical execution leak
    ///      (sandwich target), not a simplification.
    function swapExactInputCollateralForTokens(address token, uint256 collateralIn) external returns (uint256 tokensOut);
}
