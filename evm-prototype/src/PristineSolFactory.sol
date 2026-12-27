// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISwapAdapterSol} from "./interfaces/ISwapAdapterSol.sol";
import {SolStakingManager} from "./SolStakingManager.sol";
import {PristineSolVault} from "./PristineSolVault.sol";
import {SolVaultDeployer} from "./SolVaultDeployer.sol";

/// @title PristineSolFactory — creates borrower vaults and holds the protocol-admin role.
/// @notice The factory (its owner) is each vault's `admin`: it manages ONLY the
///         loan-token allowlist and fee parameters. It holds no funds and cannot
///         move collateral, alter loans, or force any action in a vault.
///         Creation itself is delegated to a SolVaultDeployer (deployed in this
///         constructor) so no contract exceeds the EIP-170 runtime limit; each
///         vault's staking manager is an EIP-1167 clone of one shared
///         implementation, owned by this factory — so reward rate and exit
///         delay are fixed at creation for the life of the vault.
contract PristineSolFactory is Ownable {
    /// @notice Staking tranche geometry for the shared manager implementation:
    ///         32 SOL tranches (32e9 at the collateral token's 9 decimals),
    ///         positions capped at 2,048 SOL — mirroring Pristine Cash's
    ///         32 ETH / 2,048 ETH validator geometry.
    uint256 public constant TRANCHE_UNIT = 32e9;
    uint256 public constant MAX_POSITION = 2_048e9;

    address public immutable feeRecipient;
    ISwapAdapterSol public immutable swapAdapter;
    IERC20 public immutable collateral;
    SolVaultDeployer public immutable deployer;

    address[] public vaults;

    event VaultCreated(address indexed vault, address indexed borrower, address stakingManager);

    constructor(address feeRecipient_, ISwapAdapterSol swapAdapter_, IERC20 collateral_) Ownable(msg.sender) {
        require(feeRecipient_ != address(0), "factory: zero fee recipient");
        require(address(collateral_) != address(0), "factory: zero collateral");
        feeRecipient = feeRecipient_;
        swapAdapter = swapAdapter_;
        collateral = collateral_;
        SolStakingManager managerImplementation = new SolStakingManager(0, 0, collateral_, TRANCHE_UNIT, MAX_POSITION);
        deployer = new SolVaultDeployer(address(managerImplementation));
    }

    /// @notice Create a vault for `borrower` with its own staking manager.
    ///         There is NO vault-wide lockout parameter: the lockout is a
    ///         priced term of each borrower-posted offer, in years, capped at
    ///         PristineSolVault.MAX_LOCKOUT_YEARS.
    /// @param stakeRewardBps Illustrative staking reward rate (default 300 = 3%).
    /// @param stakeExitDelay Illustrative staking exit delay (default 7 days).
    function createVault(address borrower, uint256 stakeRewardBps, uint256 stakeExitDelay)
        external
        returns (address vaultAddr)
    {
        vaultAddr =
            deployer.deployVault(borrower, feeRecipient, address(this), collateral, swapAdapter, stakeRewardBps, stakeExitDelay);
        PristineSolVault vault = PristineSolVault(vaultAddr);
        vaults.push(vaultAddr);
        emit VaultCreated(vaultAddr, borrower, address(vault.stakingManager()));
    }

    /// @notice Allowlist a loan token on a vault created by this factory.
    function setVaultToken(address vault, address token, bool allowed) external onlyOwner {
        PristineSolVault(vault).setAllowedToken(token, allowed);
    }

    /// @notice Lower a vault's fee stack (hard maximums + downward-only
    ///         ratchet enforced inside the vault; fees can never be raised).
    ///         The clean stack has exactly four fees: origination, servicing,
    ///         staking spread, transfer haircut.
    function setVaultFees(
        address vault,
        uint256 originationBps,
        uint256 servicingBps,
        uint256 stakingSpreadBps,
        uint256 transferBps
    ) external onlyOwner {
        PristineSolVault(vault).setFeeParams(originationBps, servicingBps, stakingSpreadBps, transferBps);
    }

    /// @notice Repoint a vault's single fee recipient.
    function setVaultFeeRecipient(address vault, address recipient) external onlyOwner {
        PristineSolVault(vault).setFeeRecipient(recipient);
    }

    function vaultCount() external view returns (uint256) {
        return vaults.length;
    }
}
