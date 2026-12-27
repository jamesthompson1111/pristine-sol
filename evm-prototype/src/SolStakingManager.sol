// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title SolStakingManager — escrow model of SOL staking for one Pristine Sol vault.
/// @notice HONEST SCOPE (v1, and doubly so in this EVM design prototype): this
///         contract ESCROWS the vault's SOL collateral token in tranche-sized
///         positions and accrues an illustrative reward rate. It does NOT stake
///         to any validator, hold signing keys, or verify consensus state.
///         On the intended Base mainnet, "staking" SOL would in practice mean
///         holding a liquid-staked SOL position (or an equivalent route); that
///         integration is a separate component and is NOT built here. Rewards
///         are paid out of this contract's token balance, which in tests is a
///         pre-funded reserve (`fundRewards`) — disclosed simulation, not
///         yield. All principal and rewards return ONLY to the vault.
/// @dev Port of Pristine Cash's StakingManager with native ETH replaced by the
///      SOL ERC-20 collateral token: the manager pulls collateral from the
///      vault with transferFrom and pays exits back with transfer.
contract SolStakingManager is Ownable {
    using SafeERC20 for IERC20;

    uint256 public constant YEAR = 365 days;
    uint256 public constant BPS = 10_000;

    /// @notice The SOL collateral token escrowed by this manager (immutable:
    ///         baked into the shared implementation's code, so EIP-1167 clones
    ///         all serve vaults of the same collateral token).
    IERC20 public immutable collateral;
    /// @notice Tranche size (smallest units of the collateral token). The
    ///         factory sets 32 SOL (32e9 at 9 decimals) for the shared
    ///         implementation, mirroring Pristine Cash's 32 ETH validator unit.
    uint256 public immutable TRANCHE_UNIT;
    /// @notice Maximum single position, in collateral units (2,048 SOL).
    uint256 public immutable MAX_POSITION;

    enum PositionState {
        Active,
        Exiting,
        Completed
    }

    struct Position {
        uint256 principal;
        uint256 accruedRewards; // finalized rewards (accrual stopped or checkpointed)
        uint256 lastAccrual;
        uint256 availableAt; // exit completion timestamp (Exiting only)
        PositionState state;
    }

    address public vault;
    /// @notice Illustrative simple annual reward rate, basis points (default 3% = 300).
    uint256 public rewardRateBps;
    /// @notice Illustrative exit delay (default 7 days).
    uint256 public exitDelay;

    Position[] public positions;

    event VaultSet(address vault);
    event Staked(uint256 indexed positionId, uint256 amount);
    event ExitRequested(uint256 indexed positionId, uint256 availableAt);
    event ExitCompleted(uint256 indexed positionId, uint256 principal, uint256 rewards);
    event PenaltyApplied(uint256 indexed positionId, uint256 amount);
    event RewardsFunded(address indexed from, uint256 amount);

    modifier onlyVault() {
        require(msg.sender == vault, "staking: only vault");
        _;
    }

    constructor(uint256 rewardRateBps_, uint256 exitDelay_, IERC20 collateral_, uint256 trancheUnit_, uint256 maxPosition_)
        Ownable(msg.sender)
    {
        require(address(collateral_) != address(0), "staking: zero collateral");
        require(trancheUnit_ > 0 && maxPosition_ >= trancheUnit_, "staking: bad tranche params");
        rewardRateBps = rewardRateBps_;
        exitDelay = exitDelay_;
        collateral = collateral_;
        TRANCHE_UNIT = trancheUnit_;
        MAX_POSITION = maxPosition_;
    }

    bool private _initialized;

    /// @notice One-time initialization for EIP-1167 clones (per-vault managers
    ///         are clones of one shared implementation — identical code,
    ///         per-vault storage). Called by the SolVaultDeployer in the same
    ///         transaction that creates the clone and its vault, so the
    ///         init-once guard cannot be raced. Direct (non-clone) deployments
    ///         use the constructor + setVault instead and never call this.
    function initialize(uint256 rewardRateBps_, uint256 exitDelay_, address vault_, address owner_) external {
        require(!_initialized, "staking: already initialized");
        require(vault_ != address(0) && owner_ != address(0), "staking: zero address");
        require(rewardRateBps_ <= BPS, "staking: rate too high");
        _initialized = true;
        rewardRateBps = rewardRateBps_;
        exitDelay = exitDelay_;
        vault = vault_;
        _transferOwnership(owner_);
        emit VaultSet(vault_);
    }

    /// @notice One-time wiring by the factory/deployer. The manager serves exactly one vault.
    function setVault(address vault_) external onlyOwner {
        require(vault == address(0), "staking: vault already set");
        require(vault_ != address(0), "staking: zero vault");
        vault = vault_;
        emit VaultSet(vault_);
    }

    function setRewardRateBps(uint256 bps) external onlyOwner {
        require(bps <= BPS, "staking: rate too high");
        rewardRateBps = bps;
    }

    function setExitDelay(uint256 delay) external onlyOwner {
        exitDelay = delay;
    }

    /// @notice Fund the reward reserve with the collateral token. In tests this
    ///         is how "rewards" are sourced; see the contract notice — this is
    ///         disclosed simulation, not yield.
    function fundRewards(uint256 amount) external {
        collateral.safeTransferFrom(msg.sender, address(this), amount);
        emit RewardsFunded(msg.sender, amount);
    }

    /// @notice Escrow `amount` of the vault's collateral into a new tranche-sized position.
    /// @dev Amount must be a whole number of tranches, 1..MAX_POSITION/TRANCHE_UNIT
    ///      tranches. The vault approves this contract first; the collateral is
    ///      pulled from the vault.
    function stake(uint256 amount) external onlyVault returns (uint256 positionId) {
        require(amount >= TRANCHE_UNIT && amount <= MAX_POSITION, "staking: position size");
        require(amount % TRANCHE_UNIT == 0, "staking: whole tranches");
        collateral.safeTransferFrom(vault, address(this), amount);
        positionId = positions.length;
        positions.push(
            Position({
                principal: amount,
                accruedRewards: 0,
                lastAccrual: block.timestamp,
                availableAt: 0,
                state: PositionState.Active
            })
        );
        emit Staked(positionId, amount);
    }

    /// @notice Rewards accrued (view) for a position, simple interest on principal.
    function pendingRewards(uint256 positionId) public view returns (uint256) {
        Position storage p = positions[positionId];
        if (p.state != PositionState.Active || p.principal == 0 || rewardRateBps == 0) {
            return p.accruedRewards;
        }
        uint256 elapsed = block.timestamp - p.lastAccrual;
        return p.accruedRewards + (p.principal * rewardRateBps * elapsed) / (BPS * YEAR);
    }

    /// @notice Begin an exit: accrual stops, principal+rewards unlock after `exitDelay`.
    /// @dev Existing exit requests are never rewound by later parameter changes
    ///      (availableAt is fixed at request time).
    function requestExit(uint256 positionId) external onlyVault {
        Position storage p = positions[positionId];
        require(p.state == PositionState.Active, "staking: not active");
        p.accruedRewards = pendingRewards(positionId);
        p.lastAccrual = block.timestamp;
        p.state = PositionState.Exiting;
        p.availableAt = block.timestamp + exitDelay;
        emit ExitRequested(positionId, p.availableAt);
    }

    function exitReady(uint256 positionId) public view returns (bool) {
        Position storage p = positions[positionId];
        return p.state == PositionState.Exiting && block.timestamp >= p.availableAt;
    }

    /// @notice Complete a matured exit: principal + rewards return to the vault only.
    /// @return principalPaid Position principal returned.
    /// @return rewardsPaid Rewards returned (the vault skims the protocol's staking
    ///         spread from this portion before crediting the rest as collateral).
    function completeExit(uint256 positionId) external onlyVault returns (uint256 principalPaid, uint256 rewardsPaid) {
        Position storage p = positions[positionId];
        require(p.state == PositionState.Exiting, "staking: not exiting");
        require(block.timestamp >= p.availableAt, "staking: exit not matured");
        uint256 paid = p.principal + p.accruedRewards;
        require(collateral.balanceOf(address(this)) >= paid, "staking: reward reserve insufficient");
        principalPaid = p.principal;
        rewardsPaid = p.accruedRewards;
        p.principal = 0;
        p.accruedRewards = 0;
        p.state = PositionState.Completed;
        collateral.safeTransfer(vault, paid);
        emit ExitCompleted(positionId, principalPaid, rewardsPaid);
    }

    /// @notice LAB/DEMO ONLY — simulate a consensus penalty against a position.
    /// @dev The prototype's simulator exposes penalty simulation; on a real
    ///      deployment this function must not exist — penalties arrive from the
    ///      staking layer, not from a callable. The tokens stay in this
    ///      contract (they become reserve surplus), mirroring that slashed
    ///      value is destroyed for the position, not redirected.
    function applyPenalty(uint256 positionId, uint256 amount) external onlyVault {
        Position storage p = positions[positionId];
        require(p.state == PositionState.Active, "staking: not active");
        require(amount <= p.principal, "staking: penalty exceeds principal");
        p.accruedRewards = pendingRewards(positionId);
        p.lastAccrual = block.timestamp;
        p.principal -= amount;
        emit PenaltyApplied(positionId, amount);
    }

    function positionCount() external view returns (uint256) {
        return positions.length;
    }

    function getPosition(uint256 positionId)
        external
        view
        returns (uint256 principal, uint256 rewards, PositionState state, uint256 availableAt)
    {
        Position storage p = positions[positionId];
        return (p.principal, pendingRewards(positionId), p.state, p.availableAt);
    }

    /// @notice Principal in positions not yet completed (Active + Exiting).
    function totalLockedPrincipal() external view returns (uint256 total) {
        for (uint256 i = 0; i < positions.length; i++) {
            if (positions[i].state != PositionState.Completed) total += positions[i].principal;
        }
    }

    function hasActivePositions() external view returns (bool) {
        for (uint256 i = 0; i < positions.length; i++) {
            if (positions[i].state == PositionState.Active) return true;
        }
        return false;
    }

    function hasUnmaturedExits() external view returns (bool) {
        for (uint256 i = 0; i < positions.length; i++) {
            if (positions[i].state == PositionState.Exiting && block.timestamp < positions[i].availableAt) {
                return true;
            }
        }
        return false;
    }

    /// @notice True while a matured exit has not completed (e.g. reward reserve short).
    /// @dev The vault uses this to refuse shortfall settlement while staked funds are
    ///      still recoverable.
    function hasMaturedUncompletedExits() external view returns (bool) {
        for (uint256 i = 0; i < positions.length; i++) {
            if (positions[i].state == PositionState.Exiting && block.timestamp >= positions[i].availableAt) {
                return true;
            }
        }
        return false;
    }
}
