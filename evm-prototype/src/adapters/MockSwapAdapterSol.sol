// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ISwapAdapterSol} from "../interfaces/ISwapAdapterSol.sol";

/// @title MockSwapAdapterSol — deterministic test double for the Base production adapter.
/// @notice SIMULATED LIQUIDITY. Prices are operator-set constants and inventory is
///         whatever test tokens were transferred in. This adapter exists so the
///         protocol's exact-output accounting can be tested end to end on Sepolia;
///         it is NOT a market and must never be used with real value. The production
///         path on Base is a Uniswap v3 / Aerodrome adapter behind this same
///         interface (interface only in this build — see REALITY.md).
contract MockSwapAdapterSol is ISwapAdapterSol, Ownable {
    using SafeERC20 for IERC20;

    /// @notice The SOL collateral token this adapter accepts as payment.
    IERC20 public immutable collateral;

    /// @notice Smallest units of collateral per smallest token unit, scaled by 1e18.
    mapping(address => uint256) public collateralPerUnitX18;
    /// @notice Simulated pool fee in basis points (illustrative 0.30% = 30).
    uint256 public poolFeeBps = 30;

    constructor(IERC20 collateral_) Ownable(msg.sender) {
        require(address(collateral_) != address(0), "mock: zero collateral");
        collateral = collateral_;
    }

    function setRate(address token, uint256 rateX18) external onlyOwner {
        collateralPerUnitX18[token] = rateX18;
    }

    function setPoolFeeBps(uint256 bps) external onlyOwner {
        require(bps <= 10_000, "fee too high");
        poolFeeBps = bps;
    }

    function quoteCollateralForExactTokens(address token, uint256 amountOut) public view returns (uint256) {
        uint256 rate = collateralPerUnitX18[token];
        require(rate > 0, "mock: no rate set");
        uint256 base = Math.ceilDiv(amountOut * rate, 1e18);
        return Math.ceilDiv(base * (10_000 + poolFeeBps), 10_000);
    }

    function swapExactCollateralForTokens(address token, uint256 amountOut, uint256 maxCollateralIn)
        external
        returns (uint256 collateralSpent)
    {
        collateralSpent = quoteCollateralForExactTokens(token, amountOut);
        require(collateralSpent <= maxCollateralIn, "mock: exceeds max input");
        require(IERC20(token).balanceOf(address(this)) >= amountOut, "mock: insufficient liquidity");
        collateral.safeTransferFrom(msg.sender, address(this), collateralSpent);
        IERC20(token).safeTransfer(msg.sender, amountOut);
    }

    function quoteTokensForExactCollateral(address token, uint256 collateralIn) public view returns (uint256) {
        uint256 rate = collateralPerUnitX18[token];
        require(rate > 0, "mock: no rate set");
        uint256 net = (collateralIn * 10_000) / (10_000 + poolFeeBps);
        return (net * 1e18) / rate;
    }

    function swapExactInputCollateralForTokens(address token, uint256 collateralIn) external returns (uint256 tokensOut) {
        tokensOut = quoteTokensForExactCollateral(token, collateralIn);
        require(IERC20(token).balanceOf(address(this)) >= tokensOut, "mock: insufficient liquidity");
        collateral.safeTransferFrom(msg.sender, address(this), collateralIn);
        if (tokensOut > 0) IERC20(token).safeTransfer(msg.sender, tokensOut);
    }
}
