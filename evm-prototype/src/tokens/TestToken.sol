// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title TestToken — clearly-labeled Sepolia stand-in for a loan currency.
/// @notice TESTNET ONLY. Permissionless mint exists so anyone can fund offers in tests;
///         these tokens are worthless and must never be presented as USDC/WBTC/WSOL.
///         Production uses a verified token registry instead (see PROTOCOL.md).
contract TestToken is ERC20 {
    uint8 private immutable _decimals;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    /// @notice Testnet faucet mint. Anyone can mint; the token is a labeled stand-in.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
