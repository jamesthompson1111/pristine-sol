// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {ISwapAdapterSol} from "./interfaces/ISwapAdapterSol.sol";
import {SolStakingManager} from "./SolStakingManager.sol";

/// @title PristineSolVault — one borrower's native-SOL collateral vault.
/// @notice Implements the README/PROTOCOL rule set exactly:
///         - Collateral is native SOL only. The borrower adds SOL at any time and
///           may withdraw only while completely debt-free.
///         - Anyone may propose a funded ERC-20 loan offer; the borrower must
///           explicitly accept it. There is NO origination LTV cap. Priority is
///           the order of acceptance and never resets for the life of a claim.
///         - Interest is a fixed annual rate per loan, simple actual/365 on
///           remaining principal, rounded up to the smallest unit, applied
///           interest-first on repayment.
///         - Every accepted loan mints an ERC-721 CLAIM (this contract is the
///           claim registry; tokenId = loanId + 1) to the lender. All payments —
///           repayments and waterfall recoveries alike — pay the CURRENT HOLDER
///           of the claim token, never a stale address. Priority is bound to
///           the claim, not the wallet.
///         - Transferring a claim HAIRCUTS it: the claim's outstanding balance
///           shrinks by the transfer fee (default 0.5%) and the shaved slice is
///           minted to the protocol fee recipient as its own claim at the SAME
///           priority rank. Total claims against the vault are unchanged by a
///           transfer; no cash moves at transfer time. Repeated transfers
///           compound the haircut — claims are sticky by design.
///         - The enforcement lockout is a PRICED TERM OF EACH OFFER
///           (owner-directed, Dec 26, 2026): the borrower posts lockout years
///           alongside the rate, and each funded claim carries its own unlock
///           time (funding time + lockout years; 0 years allowed, 100 max).
///           There is no vault-wide clock. Before a claim's own unlock time
///           its holder cannot force a sale. THERE IS NO CALL FUNCTION:
///           enforcement is exercised by SURRENDERING the claim NFT to this
///           contract (see `onERC721Received`) — presenting the instrument is
///           the call, and before that claim's unlock time the contract
///           refuses receipt, so the instrument cannot be presented early. On
///           surrender the waterfall settles every senior claim in full
///           first (seniors are paid regardless of their own unlock times),
///           then only the surrendering holder's requested amount; juniors
///           below are never paid by that surrender and keep their claims.
///           Surrender is redemption, not a transfer: no haircut.
///         - If liquid SOL cannot cover a surrender and stake is locked, the
///           call pends (the surrendered NFT is escrowed here): validator
///           exits are requested for the deficit, new staking is blocked
///           (new junior lending is not), and anyone may execute once exits land.
///         - If collateral is truly exhausted, unpaid waterfall claims are written
///           down as recorded lender losses. The borrower owes nothing further on
///           them (non-recourse by construction — the code is the enforceability
///           opinion; see REALITY.md and VERIFICATION.md).
///         - COLLATERAL INVARIANT (protocol-wide, owner-directed): no fee EXCEPT
///           SERVICING is ever taken from the vault's SOL collateral — servicing
///           (0.1%/yr, drawn in SOL out of collateral, capped at its accrual) is
///           the one named exception, per the owner's rule: "The servicing fee
///           is always us taking SOL — it's always out of collateral."
///           Origination is paid by the borrower in the loan currency from the
///           borrower's own funds; the staking spread comes only out of reward
///           yield; the transfer fee is a claim haircut that moves no cash at
///           all. There is no repayment fee and no enforcement fee. Collateral
///           SOL moves only via borrower deposits, servicing draws (≤ accrued
///           servicing), waterfall payments to creditors, staking
///           allocation/exit, and debt-free withdrawal.
///         - Every fee executes automatically inside its triggering transaction —
///           no admin collection calls, no manual claiming, no off-chain steps.
contract PristineSolVault is ERC721, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant YEAR = 365 days;
    /// @notice SUPERSEDED (Dec 26, 2026): there is no vault-wide default
    ///         lockout anymore — the lockout is a priced term of each offer
    ///         (see Offer.lockoutYears and MAX_LOCKOUT_YEARS).

    // ------------------------------------------------------------- fee stack
    // Protocol fee policy — THE CLEAN STACK (owner-directed, Dec 26, 2026):
    // exactly FOUR fees exist. "Half a percent to open, a tenth a year, half
    // a percent when a claim changes hands, ten percent of the staking
    // yield. Nothing else." There is NO repayment fee and NO enforcement
    // fee: repaying costs the borrower nothing beyond the debt and accrued
    // servicing, and the waterfall pays creditors with no protocol cut of
    // recoveries. Every fee starts at its hard maximum and the dial only
    // turns DOWN: `setFeeParams` is a one-way ratchet — a fee can be lowered
    // (to zero) but never raised, not even back toward its starting value.
    // The MAX_* constants below are therefore both the initial values and
    // the permanent ceilings. ALL fees route to the single `feeRecipient`.
    // See REALITY.md.
    /// @notice Origination fee (bps of principal), paid by the borrower in the
    ///         loan currency from the borrower's own funds at acceptance.
    uint256 public originationFeeBps = 50; // 0.5%
    /// @notice Servicing fee (bps per year on the principal's SOL value —
    ///         see `loanPrincipalSol`), owed by the borrower to the fee
    ///         recipient; accrues on its own clock into a per-claim SOL ledger
    ///         and is drawn IN SOL OUT OF THE BORROWER'S COLLATERAL
    ///         automatically inside the borrower's repayment / withdrawal /
    ///         renewal transactions (the named exception to the collateral
    ///         invariant — see REALITY.md). It is never part of a lender's
    ///         claim and is never netted from a loan-token payment.
    uint256 public servicingFeeBps = 10; // 0.1%/yr
    /// @notice Staking spread (bps of staking REWARDS only — never principal).
    uint256 public stakingSpreadBps = 1_000; // 10%
    /// @notice Claim transfer haircut (bps of the claim's outstanding balance):
    ///         on every transfer the claim shrinks by this slice, which is
    ///         minted to the fee recipient as a fee claim at the same rank.
    uint256 public transferFeeBps = 50; // 0.5%

    uint256 public constant MAX_ORIGINATION_BPS = 50; // 0.5% — also the initial value
    uint256 public constant MAX_SERVICING_BPS = 10; // 0.1%/yr — also the initial value
    uint256 public constant MAX_STAKING_SPREAD_BPS = 1_000; // 10% — also the initial value
    uint256 public constant MAX_TRANSFER_FEE_BPS = 50; // 0.5% — also the initial value

    /// @notice The SOL collateral token (ERC-20): bridged SOL / cbSOL on the
    ///         intended Base mainnet; a labeled 9-decimal test token in tests
    ///         and on Sepolia. ALL collateral in this vault is this token.
    IERC20 public immutable collateral;

    address public immutable borrower;
    /// @notice The protocol's SINGLE fee recipient: every fee, in every
    ///         currency, routes here. Owner-repointable (see setFeeRecipient).
    address public feeRecipient;
    /// @notice Configuration admin (the factory): token allowlist + fee params
    ///         ONLY. The admin cannot move funds, change loan terms, or call.
    address public immutable admin;
    ISwapAdapterSol public immutable swapAdapter;
    SolStakingManager public immutable stakingManager;

    /// @notice Sanity ceiling on an offer's lockout term (owner-directed,
    ///         Dec 26, 2026): at most 100 years; no protocol minimum — a
    ///         0-year lockout is a legitimate term a borrower may post.
    uint256 public constant MAX_LOCKOUT_YEARS = 100;

    uint256 public epoch;
    uint256 public nextPriority = 1;

    mapping(address => bool) public allowedToken;

    enum LoanStatus {
        Active,
        Repaid,
        ResolvedUnrecovered
    }

    struct Loan {
        address lender; // ORIGINAL lender (informational; payee is the claim holder)
        address token;
        uint256 principal;
        uint256 accruedInterest;
        uint256 accruedServicing; // servicing ledger, SOL units (9 decimals) (drawn from collateral; NOT part of the claim)
        uint256 lastAccrual;
        uint256 rateBps;
        uint256 priority;
        LoanStatus status;
        uint256 shortfall; // recorded lender loss if ResolvedUnrecovered
        uint256 fundedAt;
        uint256 unlockTime; // this claim's own lockout end (funding time + the offer's lockout years)
    }

    /// @notice A borrower's posted terms. THE TERM SHEET (owner-directed,
    ///         Dec 26, 2026) is exactly four fields — currency (token),
    ///         amount (principal), rate (rateBps), lockout years
    ///         (lockoutYears). Nothing else is a term: expiry/epoch/open are
    ///         posting mechanics, and the funder is whoever funds the offer,
    ///         recorded on the loan at funding — never a term.
    struct Offer {
        address token;
        uint256 principal;
        uint256 rateBps;
        uint256 lockoutYears;
        uint256 expiry;
        uint256 epoch;
        bool open;
    }

    struct PendingCall {
        bool active;
        uint256 loanId;
        uint256 amount; // requested amount at filing (capped by live debt at execution)
        bool full; // true = call tracks the loan's full outstanding debt
        address surrenderedBy; // holder who surrendered the claim (its NFT is escrowed here)
    }

    Loan[] public loans;
    Offer[] public offers;
    PendingCall public pendingCall;

    /// @notice Servicing basis per loan: the principal's SOL value at
    ///         acceptance, quoted by the swap adapter
    ///         (`quoteCollateralForExactTokens` — the protocol's own execution
    ///         price). Servicing accrues on this amount and is drawn in SOL
    ///         out of collateral; the basis scales pro-rata as principal is
    ///         settled, and moves pro-rata to fee slices on claim transfers.
    mapping(uint256 => uint256) public loanPrincipalSol;

    /// @notice REPUTATION counters (owner-directed, Dec 26, 2026): the public
    ///         on-chain summary of this borrower's history — reputation is
    ///         the protocol's underwriting layer. `totalRepaid` and
    ///         `totalShortfall` are raw loan-token unit sums across the
    ///         vault's tokens (indicative; per-loan truth lives in `loans`
    ///         and in the repayment events).
    uint256 public loansTaken;
    uint256 public loansFullyRepaid;
    uint256 public loansShorted;
    uint256 public totalRepaid;
    uint256 public totalShortfall;

    /// @dev Set only while a claim token is mid-`safeTransferFrom` into this
    ///      contract, so `_update` can distinguish a surrender (allowed, and
    ///      never haircut) from a plain transfer to the contract (refused).
    bool private _inSurrender;

    event Deposited(address indexed from, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event TokenAllowed(address indexed token, bool allowed);
    event OfferProposed(
        uint256 indexed offerId, address indexed borrower, address token, uint256 principal, uint256 rateBps, uint256 lockoutYears, uint256 expiry
    );
    event OfferCancelled(uint256 indexed offerId);
    event OfferFunded(uint256 indexed offerId, uint256 indexed loanId, address indexed funder, uint256 priority, uint256 unlockTime);
    /// @notice REPUTATION LAYER (owner-directed, Dec 26, 2026): every repayment
    ///         path emits a complete public record — borrower, loan, amounts,
    ///         outcome — so a borrower's full history is reconstructible from
    ///         logs alone. `fullyRepaid` marks the payment that closed the loan.
    event DirectRepayment(uint256 indexed loanId, address indexed borrower, uint256 debtPaid, uint256 servicingSol, bool fullyRepaid);
    event CollateralRepayment(
        uint256 indexed loanId, address indexed borrower, uint256 debtPaid, uint256 servicingSol, uint256 solSpent, bool fullyRepaid
    );
    event CallExecuted(uint256 indexed loanId, address indexed caller, uint256 solSpent);
    event CallPending(uint256 indexed loanId, address indexed caller, uint256 amount, bool full);
    event CallCancelled(uint256 indexed loanId, address indexed caller);
    event CallSatisfied(uint256 indexed loanId);
    event ShortfallRecorded(uint256 indexed loanId, address indexed borrower, uint256 amount);
    event ProtectionRenewed(uint256 newEpoch);
    event OriginationFeePaid(uint256 indexed loanId, address token, uint256 amount);
    /// @notice Servicing settled: `solAmount` units drawn from the vault's SOL
    ///         collateral to the fee recipient (the DirectRepayment /
    ///         CollateralRepayment events' third field is this same SOL draw).
    event ServicingCollected(uint256 indexed loanId, uint256 solAmount);
    event TransferHaircut(uint256 indexed sourceLoanId, uint256 indexed feeLoanId, uint256 amount);
    event ClaimPaid(
        uint256 indexed loanId, address indexed borrower, address payee, uint256 amount, uint256 solSpent, bool fullyRepaid
    );
    event Staked(uint256 amount, uint256 positionId);
    event StakeExitRequested(uint256 indexed positionId);
    event StakeExitCompleted(uint256 indexed positionId, uint256 principalPaid, uint256 rewardsPaid, uint256 spreadPaid);
    event FeeParamsUpdated(uint256 originationBps, uint256 servicingBps, uint256 stakingSpreadBps, uint256 transferBps);
    event FeeRecipientUpdated(address newRecipient);
    event FeeForwardFailed(address indexed recipient, uint256 amount);

    // Custom errors (gas- and size-efficient; names mirror the failure).
    error OnlyBorrower();
    error OnlyAdmin();
    error ZeroAddress();
    error FeeAboveMaximum();
    error FeeCanOnlyDecrease();
    error ZeroRecipient();
    error EmptyDeposit();
    error PendingCallActive();
    error OutstandingDebt();
    error InsufficientLiquidSol();
    error WithdrawalFailed();
    error TokenNotAllowed();
    error EmptyOffer();
    error RateTooHigh();
    error LockoutTooLong();
    error ExpiryInPast();
    error OfferNotOpen();
    error OfferFromClosedPeriod();
    error OfferExpired();
    error LoanNotActive();
    error NothingToPay();
    error NoActiveLoan();
    error ExceedsMaxSolInput();
    error PendingCallBlocksStaking();
    error NotAClaimSurrender();
    error CallAlreadyPending();
    error ClaimNotActive();
    error LoanLockoutActive();
    error SurrenderExceedsClaim();
    error ExceedsMaxSol();
    error NoPendingCall();
    error ExitCompletionFailed();
    error ExitsStillPending();
    error OnlyTheCaller();
    error StakeStillLocked();
    error SurrenderViaSafeTransferOnly();

    modifier onlyBorrower() {
        require(msg.sender == borrower, OnlyBorrower());
        _;
    }

    modifier onlyAdmin() {
        require(msg.sender == admin, OnlyAdmin());
        _;
    }

    constructor(
        address borrower_,
        address feeRecipient_,
        address admin_,
        IERC20 collateral_,
        ISwapAdapterSol swapAdapter_,
        SolStakingManager stakingManager_
    ) ERC721("Pristine Sol Claim", "PSOL") {
        require(borrower_ != address(0) && feeRecipient_ != address(0) && address(collateral_) != address(0), ZeroAddress());
        collateral = collateral_;
        borrower = borrower_;
        feeRecipient = feeRecipient_;
        admin = admin_;
        swapAdapter = swapAdapter_;
        stakingManager = stakingManager_;
        epoch = 0;
    }

    // ------------------------------------------------------------------ admin

    /// @notice Allowlist management (PROTOCOL §2: approved token registry, no hostile
    ///         ERC-20s). Admin cannot touch funds or loan terms.
    function setAllowedToken(address token, bool allowed) external onlyAdmin {
        allowedToken[token] = allowed;
        emit TokenAllowed(token, allowed);
    }

    /// @notice Lower the fee stack. DOWNWARD-ONLY RATCHET (fee policy,
    ///         Dec 26, 2026): every new value must be at or below BOTH its
    ///         hard maximum (the MAX_* constants, which are also the initial
    ///         values) and its current value — a fee can be lowered or left
    ///         unchanged, never raised, not even back up after a lowering.
    ///         Changes apply prospectively: interest/servicing accruals
    ///         checkpoint under the rate in force at each accrual touch
    ///         (disclosed in REALITY.md).
    function setFeeParams(
        uint256 originationBps,
        uint256 servicingBps,
        uint256 stakingSpreadBps_,
        uint256 transferBps
    ) external onlyAdmin {
        _ratchetFee(originationBps, originationFeeBps, MAX_ORIGINATION_BPS);
        _ratchetFee(servicingBps, servicingFeeBps, MAX_SERVICING_BPS);
        _ratchetFee(stakingSpreadBps_, stakingSpreadBps, MAX_STAKING_SPREAD_BPS);
        _ratchetFee(transferBps, transferFeeBps, MAX_TRANSFER_FEE_BPS);
        originationFeeBps = originationBps;
        servicingFeeBps = servicingBps;
        stakingSpreadBps = stakingSpreadBps_;
        transferFeeBps = transferBps;
        emit FeeParamsUpdated(originationBps, servicingBps, stakingSpreadBps_, transferBps);
    }

    /// @dev The fee ratchet, applied per fee: the new value must respect the
    ///      hard maximum AND the downward-only rule against the current value.
    function _ratchetFee(uint256 next, uint256 current, uint256 cap) internal pure {
        require(next <= cap, FeeAboveMaximum());
        require(next <= current, FeeCanOnlyDecrease());
    }

    /// @notice Repoint the single fee recipient for the whole protocol.
    function setFeeRecipient(address newRecipient) external onlyAdmin {
        require(newRecipient != address(0), ZeroRecipient());
        feeRecipient = newRecipient;
        emit FeeRecipientUpdated(newRecipient);
    }

    // ------------------------------------------------------------- collateral

    /// @notice Deposit native SOL collateral. Only the borrower deposits (PROTOCOL §1).
    /// @dev AUTO-STAKE (owner-directed, Dec 26, 2026): ALL collateral is
    ///      automatically staked — after every deposit, the vault stakes
    ///      every whole 32 SOL tranche its liquid balance can form, leaving
    ///      only the sub-tranche remainder liquid. While a call is pending,
    ///      deposits stay liquid: that SOL is the pending waterfall's
    ///      funding, and staking is blocked then anyway.
    function deposit(uint256 amount) external onlyBorrower {
        require(amount > 0, EmptyDeposit());
        collateral.safeTransferFrom(borrower, address(this), amount);
        emit Deposited(msg.sender, amount);
        _autoStake();
    }

    /// @dev Stake every whole validator tranche the liquid balance can form
    ///      (positions capped at the manager's 2,048 SOL maximum). No-op
    ///      while a call is pending.
    function _autoStake() internal {
        if (pendingCall.active) return;
        uint256 unit = stakingManager.TRANCHE_UNIT();
        uint256 maxPos = stakingManager.MAX_POSITION();
        uint256 liquid = liquidSol();
        while (liquid >= unit) {
            uint256 amount = (liquid / unit) * unit;
            if (amount > maxPos) amount = maxPos;
            collateral.forceApprove(address(stakingManager), amount);
            uint256 positionId = stakingManager.stake(amount);
            emit Staked(amount, positionId);
            liquid -= amount;
        }
    }

    /// @notice Liquid collateral held directly by the vault (staked collateral
    ///         sits in the manager). The vault's SOL-token balance IS its liquid
    ///         collateral: loan tokens never rest here — they move through to
    ///         payees inside single transactions — and staking exits return
    ///         collateral by transfer, so this contract needs no receive().
    function liquidSol() public view returns (uint256) {
        return collateral.balanceOf(address(this));
    }

    /// @notice Withdraw liquid collateral. Requires zero outstanding debt on every
    ///         claim (PROTOCOL §7) — available even during the lockout when
    ///         debt-free. Any accrued servicing is collected from the borrower
    ///         automatically in the same transaction before SOL moves.
    function withdraw(uint256 amount) external onlyBorrower nonReentrant {
        require(!pendingCall.active, PendingCallActive());
        _collectAllServicing();
        require(totalOutstandingDebt() == 0, OutstandingDebt());
        require(amount <= liquidSol(), InsufficientLiquidSol());
        require(_tryTransferCollateral(borrower, amount), WithdrawalFailed());
        emit Withdrawn(borrower, amount);
    }

    // ---------------------------------------------------------------- offers

    /// @notice THE BORROWER POSTS THE TERMS (owner-directed, Dec 26, 2026:
    ///         "It's always the borrower setting the terms"). Only this
    ///         vault's borrower may post an offer, and the offer carries
    ///         exactly the four-field term sheet: currency (token), amount
    ///         (principal), rate (rateBps), lockout years (lockoutYears).
    ///         A lender's only counterparty action is FUNDING the posted
    ///         terms as-is — terms cannot be altered at funding, by anyone.
    function proposeOffer(address token, uint256 principal, uint256 rateBps, uint256 lockoutYears, uint256 expiry)
        external
        onlyBorrower
        returns (uint256 offerId)
    {
        require(allowedToken[token], TokenNotAllowed());
        require(principal > 0, EmptyOffer());
        require(rateBps <= BPS, RateTooHigh());
        require(lockoutYears <= MAX_LOCKOUT_YEARS, LockoutTooLong());
        require(expiry > block.timestamp, ExpiryInPast());
        offerId = offers.length;
        offers.push(
            Offer({
                token: token,
                principal: principal,
                rateBps: rateBps,
                lockoutYears: lockoutYears,
                expiry: expiry,
                epoch: epoch,
                open: true
            })
        );
        emit OfferProposed(offerId, borrower, token, principal, rateBps, lockoutYears, expiry);
    }

    /// @notice Only the borrower who posted an offer may cancel it while open.
    function cancelOffer(uint256 offerId) external onlyBorrower {
        Offer storage o = offers[offerId];
        require(o.open, OfferNotOpen());
        o.open = false;
        emit OfferCancelled(offerId);
    }

    /// @notice EIP-2612 permit bundle for one funding leg of an acceptance.
    ///         A zero `value` skips that leg (participant uses a standing
    ///         allowance instead). Permits are an OPTIONAL convenience for
    ///         agent signers — the protocol itself uses no signatures anywhere.
    struct PermitArgs {
        uint256 value;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @notice FUND a borrower-posted offer, exactly on its posted terms: the
    ///         caller (the lender) disburses the FULL principal to the
    ///         borrower, the borrower pays the origination fee from their own
    ///         funds in the same transaction, the obligation is created with
    ///         the next priority and its own unlock time (now + the posted
    ///         lockout years), and the claim NFT is minted to the funder.
    ///         Funding cannot alter any term. No LTV check of any kind is
    ///         performed (README rule).
    function fundOffer(uint256 offerId) external nonReentrant returns (uint256 loanId) {
        return _fundOffer(offerId, msg.sender);
    }

    /// @notice Single-transaction funding for agent-controlled wallets: the
    ///         caller presents EIP-2612 permits for BOTH funding legs (the
    ///         funder's disbursement allowance, signed by the funder; the
    ///         borrower's origination-fee allowance, signed by the borrower
    ///         when posting terms) and the funding completes atomically — no
    ///         prior approve transactions. Permit failures are ignored per
    ///         leg: a leg with a standing allowance still works, and a leg
    ///         with neither reverts the funding at its transfer, as it should.
    function fundOfferWithPermits(
        uint256 offerId,
        address funder,
        PermitArgs calldata funderPermit,
        PermitArgs calldata borrowerPermit
    ) external nonReentrant returns (uint256 loanId) {
        Offer storage o = offers[offerId];
        if (funderPermit.value > 0) {
            try IERC20Permit(o.token).permit(
                funder, address(this), funderPermit.value, funderPermit.deadline, funderPermit.v, funderPermit.r, funderPermit.s
            ) {} catch {}
        }
        if (borrowerPermit.value > 0) {
            try IERC20Permit(o.token).permit(
                borrower, address(this), borrowerPermit.value, borrowerPermit.deadline, borrowerPermit.v, borrowerPermit.r, borrowerPermit.s
            ) {} catch {}
        }
        return _fundOffer(offerId, funder);
    }

    function _fundOffer(uint256 offerId, address funder) internal returns (uint256 loanId) {
        Offer storage o = offers[offerId];
        require(o.open, OfferNotOpen());
        require(o.epoch == epoch, OfferFromClosedPeriod());
        require(block.timestamp <= o.expiry, OfferExpired());
        o.open = false;
        uint256 originationFee = _bpsCeil(o.principal, originationFeeBps);
        IERC20(o.token).safeTransferFrom(funder, borrower, o.principal);
        if (originationFee > 0) IERC20(o.token).safeTransferFrom(borrower, feeRecipient, originationFee);
        loanId = loans.length;
        uint256 unlockTime = block.timestamp + o.lockoutYears * YEAR;
        loans.push(
            Loan({
                lender: funder,
                token: o.token,
                principal: o.principal,
                accruedInterest: 0,
                accruedServicing: 0,
                lastAccrual: block.timestamp,
                rateBps: o.rateBps,
                priority: nextPriority++,
                status: LoanStatus.Active,
                shortfall: 0,
                fundedAt: block.timestamp,
                unlockTime: unlockTime
            })
        );
        // Servicing basis: the principal's SOL value at funding, at the
        // swap adapter's exact-output quote (the protocol's own execution
        // price; on the mock adapter this includes its 0.3% pool-fee markup).
        loanPrincipalSol[loanId] = swapAdapter.quoteCollateralForExactTokens(o.token, o.principal);
        loansTaken += 1;
        _mint(funder, loanId + 1);
        emit OfferFunded(offerId, loanId, funder, loans[loanId].priority, unlockTime);
        if (originationFee > 0) emit OriginationFeePaid(loanId, o.token, originationFee);
    }

    // ------------------------------------------------------------- accounting

    function _pendingInterest(Loan storage l) internal view returns (uint256) {
        if (l.principal == 0 || l.rateBps == 0) return 0;
        uint256 elapsed = block.timestamp - l.lastAccrual;
        if (elapsed == 0) return 0;
        // Simple actual/365, rounded UP to the smallest token unit (README).
        return Math.ceilDiv(l.principal * l.rateBps * elapsed, BPS * YEAR);
    }

    /// @notice Servicing accrual: same simple actual/365 convention as interest,
    ///         but on the loan's SOL principal basis (`loanPrincipalSol`) —
    ///         servicing is denominated in SOL and drawn from SOL collateral,
    ///         never from loan-token amounts. Accrues into the borrower's
    ///         servicing ledger — never into the lender's claim.
    function _pendingServicing(uint256 loanId) internal view returns (uint256) {
        Loan storage l = loans[loanId];
        uint256 solBasis = loanPrincipalSol[loanId];
        if (solBasis == 0 || servicingFeeBps == 0) return 0;
        uint256 elapsed = block.timestamp - l.lastAccrual;
        if (elapsed == 0) return 0;
        return Math.ceilDiv(solBasis * servicingFeeBps * elapsed, BPS * YEAR);
    }

    /// @notice Exact current amount due on a claim: principal + accrued interest.
    ///         Servicing is NOT part of the claim (see servicingOwedOf).
    function debtOf(uint256 loanId) public view returns (uint256) {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Active) return 0;
        return l.principal + l.accruedInterest + _pendingInterest(l);
    }

    /// @notice Servicing currently owed by the borrower to the fee recipient on
    ///         this claim (accrued ledger + pending accrual), in SOL units (9 decimals).
    function servicingOwedOf(uint256 loanId) public view returns (uint256) {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Active) return l.accruedServicing;
        return l.accruedServicing + _pendingServicing(loanId);
    }

    function totalServicingOwed() public view returns (uint256 total) {
        for (uint256 i = 0; i < loans.length; i++) {
            total += servicingOwedOf(i);
        }
    }

    function totalOutstandingDebt() public view returns (uint256 total) {
        for (uint256 i = 0; i < loans.length; i++) {
            total += debtOf(i);
        }
    }

    function loanCount() external view returns (uint256) {
        return loans.length;
    }

    /// @notice The claim token id for a loan (ERC-721 tokenId = loanId + 1).
    function claimTokenId(uint256 loanId) public pure returns (uint256) {
        return loanId + 1;
    }

    /// @notice Current holder of a claim NFT (raw token ownership).
    function holderOf(uint256 loanId) public view returns (address) {
        return ownerOf(loanId + 1);
    }

    /// @notice The address the protocol PAYS for a claim: the current holder —
    ///         except while the claim is surrendered into a pending call, when
    ///         the token sits in this contract's custody and payments route to
    ///         the surrendering holder.
    function payeeOf(uint256 loanId) public view returns (address) {
        if (pendingCall.active && pendingCall.loanId == loanId) return pendingCall.surrenderedBy;
        return ownerOf(loanId + 1);
    }

    function _accrue(uint256 loanId) internal {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Active) return;
        l.accruedInterest += _pendingInterest(l);
        l.accruedServicing += _pendingServicing(loanId);
        l.lastAccrual = block.timestamp;
    }

    /// @dev Applies `pay` to an already-accrued claim. Payment order: accrued
    ///      interest first, then principal. Servicing is a separate ledger and
    ///      is never taken out of claim payments. Returns the amount applied.
    function _settle(uint256 loanId, uint256 pay) internal returns (uint256 applied) {
        Loan storage l = loans[loanId];
        uint256 due = l.principal + l.accruedInterest;
        applied = pay > due ? due : pay;
        uint256 toInterest = applied > l.accruedInterest ? l.accruedInterest : applied;
        l.accruedInterest -= toInterest;
        uint256 toPrincipal = applied - toInterest;
        if (toPrincipal > 0 && l.principal > 0) {
            // The servicing SOL basis scales pro-rata with principal.
            loanPrincipalSol[loanId] = loanPrincipalSol[loanId] * (l.principal - toPrincipal) / l.principal;
            l.principal -= toPrincipal;
        }
        if (l.principal == 0 && l.accruedInterest == 0) {
            l.status = LoanStatus.Repaid;
            loansFullyRepaid += 1;
        }
        totalRepaid += applied;
        _maybeClearPendingCall();
    }

    /// @dev Settle a claim's accrued servicing IN SOL OUT OF THE BORROWER'S
    ///      COLLATERAL, to the single fee recipient (owner-directed rule,
    ///      Dec 26, 2026: "The servicing fee is always us taking SOL — it's
    ///      always out of collateral."). Servicing is the ONE named exception
    ///      to the fees-never-touch-collateral invariant, and the draw is
    ///      capped at the accrued servicing ledger — never more. Draws come
    ///      from liquid SOL; if liquid SOL cannot cover the ledger (the
    ///      collateral is staked), exits are requested for the deficit and
    ///      the remainder stays owed until a later settlement touch draws it.
    ///      Automatic: invoked inside repayment, withdrawal and renewal
    ///      transactions — no separate claiming step. A failed forward never
    ///      bricks the host transaction: the ledger is restored and the
    ///      failure is emitted.
    /// @return drawn SOL actually drawn and forwarded to the fee recipient.
    function _collectServicing(uint256 loanId) internal returns (uint256 drawn) {
        _accrue(loanId);
        Loan storage l = loans[loanId];
        uint256 owed = l.accruedServicing;
        if (owed == 0) return 0;
        drawn = Math.min(owed, liquidSol());
        if (drawn > 0) {
            l.accruedServicing = owed - drawn;
            bool ok = _tryTransferCollateral(feeRecipient, drawn);
            if (!ok) {
                l.accruedServicing = owed;
                emit FeeForwardFailed(feeRecipient, drawn);
                drawn = 0;
            } else {
                emit ServicingCollected(loanId, drawn);
            }
        }
        if (drawn < owed && stakingManager.totalLockedPrincipal() > 0) {
            // Collateral is staked: start exits so the remainder of the
            // ledger becomes drawable once they land.
            _requestExitsForDeficit(owed - drawn);
        }
    }

    function _collectAllServicing() internal {
        for (uint256 i = 0; i < loans.length; i++) {
            _collectServicing(i);
        }
    }

    /// @dev Non-reverting collateral transfer: fee forwards must never brick
    ///      their host transaction, so token failures are reported, not thrown.
    function _tryTransferCollateral(address to, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory data) = address(collateral).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        return ok && (data.length == 0 || abi.decode(data, (bool)));
    }

    /// @dev Percentage fee, rounded up to the smallest unit (protocol-favorable dust,
    ///      consistent with the interest rounding rule).
    function _bpsCeil(uint256 amount, uint256 bps) internal pure returns (uint256) {
        if (amount == 0 || bps == 0) return 0;
        return Math.ceilDiv(amount * bps, BPS);
    }

    function _maybeClearPendingCall() internal {
        if (pendingCall.active && debtOf(pendingCall.loanId) == 0) {
            uint256 loanId = pendingCall.loanId;
            emit CallSatisfied(loanId);
            delete pendingCall;
            // The claim was satisfied while surrendered: extinguish the
            // escrowed instrument.
            if (_ownerOf(loanId + 1) == address(this)) _burn(loanId + 1);
        }
    }

    /// @notice The currently senior active claim: lowest priority number; ties
    ///         (a claim and its own fee slices) break by creation order, so a
    ///         claim always ranks ahead of the slices shaved from it.
    function seniorLoanId() public view returns (uint256 id, bool found) {
        uint256 best = type(uint256).max;
        for (uint256 i = 0; i < loans.length; i++) {
            if (loans[i].status == LoanStatus.Active && loans[i].priority < best) {
                best = loans[i].priority;
                id = i;
                found = true;
            }
        }
    }

    // ------------------------------------------------------------- repayments

    /// @notice Direct token repayment of ANY claim (PROTOCOL §4): the loan-token
    ///         payment is externally funded by the borrower and goes WHOLE to
    ///         the claim's CURRENT HOLDER — servicing is never netted out of
    ///         it. The claim's accrued servicing is settled in the same
    ///         transaction by drawing SOL from the borrower's collateral (the
    ///         named exception; see _collectServicing). There is NO repayment
    ///         fee (clean stack, Dec 26, 2026): repaying costs nothing beyond
    ///         the debt itself and the accrued servicing.
    /// @param debtAmount Amount applied to the claim; servicing is drawn from
    ///        collateral in SOL, never netted out of the payment.
    function repayDirect(uint256 loanId, uint256 debtAmount) external onlyBorrower nonReentrant {
        Loan storage l = loans[loanId];
        require(l.status == LoanStatus.Active, LoanNotActive());
        uint256 servicing = _collectServicing(loanId);
        _accrue(loanId);
        uint256 due = l.principal + l.accruedInterest;
        uint256 pay = debtAmount > due ? due : debtAmount;
        require(pay > 0, NothingToPay());
        uint256 applied = _settle(loanId, pay);
        IERC20(l.token).safeTransferFrom(borrower, payeeOf(loanId), applied);
        emit DirectRepayment(loanId, borrower, applied, servicing, l.status == LoanStatus.Repaid);
    }

    /// @notice Collateral-funded repayment: targets ONLY the currently senior
    ///         claim (PROTOCOL §5) and pays its current holder. Acquires exactly
    ///         the claim amount through the swap adapter as an exact-output swap
    ///         bounded by `maxSolIn` — the senior claim's accrued servicing is
    ///         drawn in SOL from collateral first (the named exception; see
    ///         _collectServicing). There is NO repayment fee (clean
    ///         stack, Dec 26, 2026).
    function repayCollateral(uint256 debtAmount, uint256 maxSolIn) external onlyBorrower nonReentrant {
        (uint256 sid, bool found) = seniorLoanId();
        require(found, NoActiveLoan());
        Loan storage l = loans[sid];
        uint256 servicing = _collectServicing(sid);
        _accrue(sid);
        uint256 due = l.principal + l.accruedInterest;
        uint256 pay = debtAmount > due ? due : debtAmount;
        require(pay > 0, NothingToPay());
        uint256 solNeeded = swapAdapter.quoteCollateralForExactTokens(l.token, pay);
        require(solNeeded <= maxSolIn, ExceedsMaxSolInput());
        require(solNeeded <= liquidSol(), InsufficientLiquidSol());
        collateral.forceApprove(address(swapAdapter), solNeeded);
        uint256 solSpent = swapAdapter.swapExactCollateralForTokens(l.token, pay, maxSolIn);
        collateral.forceApprove(address(swapAdapter), 0);
        uint256 applied = _settle(sid, pay);
        IERC20(l.token).safeTransfer(payeeOf(sid), applied);
        emit CollateralRepayment(sid, borrower, applied, servicing, solSpent, l.status == LoanStatus.Repaid);
    }

    // ---------------------------------------------------------------- staking

    /// @notice Allocate liquid SOL to a validator-sized staking position.
    /// @dev Blocked while a call is pending (README); allowed during the lockout.
    function stake(uint256 amount) external onlyBorrower nonReentrant {
        require(!pendingCall.active, PendingCallBlocksStaking());
        require(amount <= liquidSol(), InsufficientLiquidSol());
        collateral.forceApprove(address(stakingManager), amount);
        uint256 positionId = stakingManager.stake(amount);
        emit Staked(amount, positionId);
    }

    /// @notice Borrower may request validator exits at any time (PROTOCOL §9).
    function requestStakeExit(uint256 positionId) external onlyBorrower {
        stakingManager.requestExit(positionId);
        emit StakeExitRequested(positionId);
    }

    function completeStakeExit(uint256 positionId) external onlyBorrower {
        (uint256 principalPaid, uint256 rewards) = stakingManager.completeExit(positionId);
        uint256 spread = _forwardSpread(rewards);
        emit StakeExitCompleted(positionId, principalPaid, rewards, spread);
    }

    /// @dev Skim the staking spread (a % of rewards ONLY — never of principal)
    ///      to the single fee recipient. A failed forward never bricks the exit
    ///      or a pending call: the SOL stays in the vault as collateral and the
    ///      failure is emitted.
    function _forwardSpread(uint256 rewards) internal returns (uint256 spread) {
        spread = _bpsCeil(rewards, stakingSpreadBps);
        if (spread == 0) return 0;
        bool ok = _tryTransferCollateral(feeRecipient, spread);
        if (!ok) emit FeeForwardFailed(feeRecipient, spread);
    }

    // ------------------------------------------------------- calls / waterfall

    /// @notice THERE IS NO CALL FUNCTION. Enforcement is exercised by
    ///         SURRENDERING the claim NFT to this contract: the holder
    ///         safe-transfers the claim token here, and `onERC721Received`
    ///         runs the enforcement waterfall in the same transaction.
    ///         Presenting the instrument IS the call — and before the lockout
    ///         expires the contract REFUSES receipt, so the instrument
    ///         physically cannot be presented early.
    /// @dev The surrender amount rides in the transfer's data field:
    ///      empty data or abi.encode(0) = the full claim;
    ///      abi.encode(amount) = a partial surrender of `amount`;
    ///      abi.encode(amount, maxSolTotal) additionally bounds the SOL the
    ///      waterfall may spend (per-call safeguard, PROTOCOL §6).
    ///      Surrender is redemption, NOT a holder-to-holder transfer: the
    ///      transfer haircut does NOT apply. The surrendered token is burned
    ///      if the claim is extinguished, returned to the surrendering holder
    ///      if a balance remains, or held in escrow while a call pends
    ///      against staking exits. The surrendering holder pays NOTHING on
    ///      top: there is no enforcement fee (clean stack, Dec 26, 2026), so
    ///      surrender needs no token approvals or extra funds from the holder.
    function onERC721Received(address, address from, uint256 tokenId, bytes calldata data)
        external
        nonReentrant
        returns (bytes4)
    {
        require(msg.sender == address(this), NotAClaimSurrender());
        require(!pendingCall.active, CallAlreadyPending());
        uint256 loanId = tokenId - 1;
        Loan storage l = loans[loanId];
        require(l.status == LoanStatus.Active, ClaimNotActive());
        // PER-LOAN LOCKOUT (owner-directed, Dec 26, 2026): surrender
        // eligibility is governed by THIS claim's own unlock time — the
        // lockout years the borrower posted on the offer it was funded
        // under. There is no vault-wide clock. (Being PAID by another
        // claim's surrender was never gated and is not gated now: the
        // waterfall pays seniors regardless of their own unlock times.)
        require(block.timestamp >= l.unlockTime, LoanLockoutActive());
        uint256 debt = debtOf(loanId);
        if (debt == 0) {
            _burn(tokenId); // presenting a settled instrument extinguishes it
            return this.onERC721Received.selector;
        }
        uint256 amount;
        uint256 maxSolTotal = type(uint256).max;
        if (data.length >= 64) (amount, maxSolTotal) = abi.decode(data, (uint256, uint256));
        else if (data.length >= 32) amount = abi.decode(data, (uint256));
        bool full = amount == 0;
        uint256 req = full ? debt : amount;
        require(req <= debt, SurrenderExceedsClaim());

        (uint256[] memory ids, uint256[] memory pays, uint256 totalQuote) = _planWaterfall(loanId, req);
        if (liquidSol() >= totalQuote) {
            require(totalQuote <= maxSolTotal, ExceedsMaxSol());
            _executeWaterfall(ids, pays, from, loanId, maxSolTotal);
            emit CallExecuted(loanId, from, totalQuote);
            _settleSurrenderedToken(loanId, from);
        } else if (stakingManager.totalLockedPrincipal() > 0) {
            pendingCall = PendingCall({active: true, loanId: loanId, amount: req, full: full, surrenderedBy: from});
            _requestExitsForDeficit(totalQuote - liquidSol());
            emit CallPending(loanId, from, req, full);
            // The token stays in this contract's custody until execution.
        } else {
            uint256 solBefore = liquidSol();
            _settleShortfall(ids, pays, maxSolTotal, from, loanId);
            emit CallExecuted(loanId, from, solBefore - liquidSol());
            _settleSurrenderedToken(loanId, from);
        }
        return this.onERC721Received.selector;
    }

    /// @dev After a surrender executes: burn the instrument if its claim is
    ///      extinguished; return it to the surrendering holder if a balance
    ///      remains. The return leg is a protocol transfer, never haircut.
    function _settleSurrenderedToken(uint256 loanId, address surrenderedBy) internal {
        uint256 tokenId = loanId + 1;
        if (debtOf(loanId) == 0) {
            // May already have been burned by `_maybeClearPendingCall` when
            // the settlement zeroed the claim mid-waterfall.
            if (_ownerOf(tokenId) == address(this)) _burn(tokenId);
        } else {
            _transfer(address(this), surrenderedBy, tokenId);
        }
    }

    /// @notice Complete a call that pended against staking exits, once the
    ///         exits have landed (callable by anyone — it can only complete a
    ///         surrender already made; it cannot initiate enforcement). The
    ///         waterfall runs exactly as if it had run in the surrender
    ///         transaction — no enforcement fee, as everywhere (clean stack).
    function executePendingCall(uint256 maxSolTotal) external nonReentrant {
        require(pendingCall.active, NoPendingCall());
        _sweepMaturedExits();
        uint256 loanId = pendingCall.loanId;
        address surrenderedBy = pendingCall.surrenderedBy;
        if (debtOf(loanId) == 0) {
            delete pendingCall;
            if (_ownerOf(loanId + 1) == address(this)) _burn(loanId + 1);
            return;
        }
        // Never declare collateral exhausted while a matured exit is still
        // recoverable in the staking manager (PROTOCOL acceptance gate).
        require(!stakingManager.hasMaturedUncompletedExits(), ExitCompletionFailed());
        uint256 req = pendingCall.full ? debtOf(loanId) : Math.min(pendingCall.amount, debtOf(loanId));
        (uint256[] memory ids, uint256[] memory pays, uint256 totalQuote) = _planWaterfall(loanId, req);
        if (liquidSol() >= totalQuote) {
            require(totalQuote <= maxSolTotal, ExceedsMaxSol());
            _executeWaterfall(ids, pays, surrenderedBy, loanId, maxSolTotal);
            delete pendingCall;
            emit CallExecuted(loanId, surrenderedBy, totalQuote);
            _settleSurrenderedToken(loanId, surrenderedBy);
        } else if (stakingManager.hasActivePositions()) {
            _requestExitsForDeficit(totalQuote - liquidSol());
        } else if (stakingManager.hasUnmaturedExits()) {
            revert ExitsStillPending();
        } else {
            uint256 solBefore = liquidSol();
            _settleShortfall(ids, pays, maxSolTotal, surrenderedBy, loanId);
            delete pendingCall;
            emit CallExecuted(loanId, surrenderedBy, solBefore - liquidSol());
            _settleSurrenderedToken(loanId, surrenderedBy);
        }
    }

    /// @notice The surrendering holder may cancel its pending call; the
    ///         escrowed claim NFT is returned. Exits already requested are
    ///         NOT rewound (README).
    function cancelPendingCall() external {
        require(pendingCall.active, NoPendingCall());
        require(msg.sender == pendingCall.surrenderedBy, OnlyTheCaller());
        uint256 loanId = pendingCall.loanId;
        emit CallCancelled(loanId, msg.sender);
        delete pendingCall;
        if (_ownerOf(loanId + 1) == address(this)) _transfer(address(this), msg.sender, loanId + 1);
    }

    /// @dev Waterfall plan: every active claim senior to the caller, in full —
    ///      seniority is (priority, creation order), so a claim's own fee slices
    ///      rank with it but behind it — then the caller's requested amount.
    ///      Claims junior to the caller are never in the plan.
    /// @dev NOT `view`: adapter quotes are non-view calls (the canonical
    ///      QuoterV2 quote functions write state; see ISwapAdapterSol). The plan
    ///      itself changes no protocol state — it only reads claims and sums
    ///      the per-step quotes the aggregate `maxSolTotal` check needs.
    function _planWaterfall(uint256 callerLoanId, uint256 callerReq)
        internal
        returns (uint256[] memory ids, uint256[] memory pays, uint256 totalQuote)
    {
        uint256 callerPriority = loans[callerLoanId].priority;
        uint256 count;
        for (uint256 p = 1; p <= callerPriority; p++) {
            for (uint256 i = 0; i < loans.length; i++) {
                if (loans[i].status != LoanStatus.Active || loans[i].priority != p) continue;
                if (p == callerPriority && i >= callerLoanId) continue;
                count++;
            }
        }
        ids = new uint256[](count + 1);
        pays = new uint256[](count + 1);
        uint256 n;
        for (uint256 p = 1; p <= callerPriority; p++) {
            for (uint256 i = 0; i < loans.length; i++) {
                if (loans[i].status != LoanStatus.Active || loans[i].priority != p) continue;
                if (p == callerPriority && i >= callerLoanId) continue;
                ids[n] = i;
                pays[n] = debtOf(i);
                totalQuote += swapAdapter.quoteCollateralForExactTokens(loans[i].token, pays[n]);
                n++;
            }
        }
        ids[n] = callerLoanId;
        pays[n] = callerReq;
        totalQuote += swapAdapter.quoteCollateralForExactTokens(loans[callerLoanId].token, callerReq);
    }

    /// @dev One waterfall step: acquire exactly the claim amount, settle the claim
    ///      in full, and pay the claim's CURRENT HOLDER the full amount. There
    ///      is NO enforcement fee (clean stack, Dec 26, 2026): the protocol
    ///      takes no cut of recoveries, and the surrendering holder pays
    ///      nothing on top. Creditors are never netted; collateral buys claim
    ///      amounts only.
    /// @dev Payee for a claim inside a surrender-driven waterfall: the
    ///      surrendered claim's token sits in this contract's custody, so its
    ///      payee is the surrendering holder; every other claim pays its
    ///      current holder as usual.
    function _surrenderPayee(uint256 id, uint256 surrenderedId, address surrenderedBy) internal view returns (address) {
        return id == surrenderedId ? surrenderedBy : holderOf(id);
    }

    /// @dev No per-step re-quote here: `_planWaterfall` already quoted every
    ///      step for the aggregate `maxSolTotal` check, and a same-transaction
    ///      re-quote reads identical state — it buys nothing the router's
    ///      `amountInMaximum` doesn't already enforce, at a full simulated
    ///      swap of gas per step. Instead the step is funded with the
    ///      REMAINING waterfall budget (capped at liquid SOL) as both the
    ///      value sent and the swap's maximum input; the adapter refunds the
    ///      unspent remainder in the same transaction, and the step returns
    ///      the SOL actually spent so the budget decrements by reality, not
    ///      by a stale quote. Sequential steps move the pool price, so a
    ///      later step may legitimately cost more than its plan-time quote;
    ///      the shared remaining budget absorbs that, and if the budget truly
    ///      runs out the router reverts the surrender (the holder retries
    ///      with a higher `maxSolTotal`) rather than overspending it.
    function _waterfallStep(uint256 id, uint256 pay, address surrenderedBy, uint256 surrenderedId, uint256 budget)
        internal
        returns (uint256 solSpent)
    {
        Loan storage l = loans[id];
        uint256 value = Math.min(budget, liquidSol());
        collateral.forceApprove(address(swapAdapter), value);
        solSpent = swapAdapter.swapExactCollateralForTokens(l.token, pay, value);
        collateral.forceApprove(address(swapAdapter), 0);
        _accrue(id);
        uint256 applied = _settle(id, pay);
        address holder = _surrenderPayee(id, surrenderedId, surrenderedBy);
        IERC20(l.token).safeTransfer(holder, applied);
        emit ClaimPaid(id, borrower, holder, applied, solSpent, l.status == LoanStatus.Repaid);
    }

    function _executeWaterfall(
        uint256[] memory ids,
        uint256[] memory pays,
        address surrenderedBy,
        uint256 surrenderedId,
        uint256 maxSolTotal
    ) internal {
        uint256 budget = maxSolTotal;
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 solSpent = _waterfallStep(ids[k], pays[k], surrenderedBy, surrenderedId, budget);
            budget -= solSpent;
        }
    }

    /// @dev Terminal settlement when collateral cannot cover the waterfall: pay
    ///      steps in order while SOL lasts (the last affordable step may be
    ///      partial, bought exact-input), then write down the unpaid remainder
    ///      of every attempted claim as a recorded, non-recourse lender loss.
    ///      Claims junior to the caller are untouched and keep their priority
    ///      (documented in REALITY.md). No enforcement fee is taken on amounts
    ///      recovered here either (clean stack, Dec 26, 2026).
    function _settleShortfall(
        uint256[] memory ids,
        uint256[] memory pays,
        uint256 spendCap,
        address surrenderedBy,
        uint256 surrenderedId
    ) internal {
        uint256 spent;
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[k];
            Loan storage l = loans[id];
            uint256 budget = Math.min(liquidSol(), spendCap - spent);
            uint256 solNeeded = swapAdapter.quoteCollateralForExactTokens(l.token, pays[k]);
            if (budget >= solNeeded && solNeeded > 0) {
                collateral.forceApprove(address(swapAdapter), solNeeded);
                swapAdapter.swapExactCollateralForTokens(l.token, pays[k], solNeeded);
                collateral.forceApprove(address(swapAdapter), 0);
                spent += solNeeded;
                _accrue(id);
                uint256 applied = _settle(id, pays[k]);
                address holder = _surrenderPayee(id, surrenderedId, surrenderedBy);
                IERC20(l.token).safeTransfer(holder, applied);
                emit ClaimPaid(id, borrower, holder, applied, solNeeded, l.status == LoanStatus.Repaid);
            } else {
                if (budget > 0) {
                    collateral.forceApprove(address(swapAdapter), budget);
                    uint256 tokensOut = swapAdapter.swapExactInputCollateralForTokens(l.token, budget);
                    collateral.forceApprove(address(swapAdapter), 0);
                    spent += budget;
                    if (tokensOut > 0) {
                        _accrue(id);
                        uint256 applied = _settle(id, tokensOut);
                        address holder = _surrenderPayee(id, surrenderedId, surrenderedBy);
                        IERC20(l.token).safeTransfer(holder, applied);
                        emit ClaimPaid(id, borrower, holder, applied, budget, l.status == LoanStatus.Repaid);
                    }
                }
                // Write off the unpaid remainder of this and every later attempted claim.
                for (uint256 j = k; j < ids.length; j++) {
                    _writeOff(ids[j]);
                }
                return;
            }
        }
    }

    function _writeOff(uint256 loanId) internal {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Active) return;
        _accrue(loanId);
        uint256 remaining = l.principal + l.accruedInterest;
        if (remaining == 0) {
            l.status = LoanStatus.Repaid;
            return;
        }
        l.shortfall = remaining;
        l.principal = 0;
        l.accruedInterest = 0;
        // Servicing stops accruing on a written-off claim (basis zeroed);
        // the borrower's accrued servicing ledger survives the write-off:
        // it is the borrower's own obligation to the fee recipient, drawn
        // from collateral at the borrower's next withdrawal/renewal.
        loanPrincipalSol[loanId] = 0;
        l.status = LoanStatus.ResolvedUnrecovered;
        loansShorted += 1;
        totalShortfall += remaining;
        emit ShortfallRecorded(loanId, borrower, remaining);
    }

    function _requestExitsForDeficit(uint256 deficitSol) internal {
        uint256 covered;
        uint256 n = stakingManager.positionCount();
        for (uint256 i = 0; i < n && covered < deficitSol; i++) {
            (uint256 principal,, SolStakingManager.PositionState state,) = stakingManager.getPosition(i);
            if (state == SolStakingManager.PositionState.Active) {
                stakingManager.requestExit(i);
                covered += principal;
            }
        }
    }

    function _sweepMaturedExits() internal {
        uint256 n = stakingManager.positionCount();
        for (uint256 i = 0; i < n; i++) {
            if (stakingManager.exitReady(i)) {
                try stakingManager.completeExit(i) returns (uint256 principalPaid, uint256 rewards) {
                    uint256 spread = _forwardSpread(rewards);
                    emit StakeExitCompleted(i, principalPaid, rewards, spread);
                } catch {}
            }
        }
    }

    // ---------------------------------------------------------------- renewal

    /// @notice Debt-free renewal (PROTOCOL §7): closes all unfunded offers from
    ///         the current period by advancing the epoch. SEMANTICS CHANGED
    ///         (Dec 26, 2026): with per-loan lockout clocks there is no vault
    ///         clock to restart — renewal no longer extends any protection;
    ///         each claim's unlock time is fixed at its funding. Staked SOL
    ///         must be exited and resolved first if any claim existed; with
    ///         zero debt, staking may continue across renewal only if no
    ///         position is mid-exit — v1 keeps it simple and requires no
    ///         locked stake at renewal. Accrued servicing is drawn
    ///         automatically first.
    function renewProtectionPeriod() external onlyBorrower {
        _collectAllServicing();
        require(totalOutstandingDebt() == 0, OutstandingDebt());
        require(!pendingCall.active, PendingCallActive());
        require(stakingManager.totalLockedPrincipal() == 0, StakeStillLocked());
        epoch += 1;
        emit ProtectionRenewed(epoch);
    }

    // ------------------------------------------------------------ claim NFTs

    /// @notice On-chain claim terms: the essentials any holder or marketplace
    ///         needs, straight from contract storage.
    /// @dev Surrender entry points. A safe transfer of a claim token TO this
    ///      contract is a surrender: flag it so `_update` admits it (without
    ///      the haircut), then the receiver callback runs the waterfall — or
    ///      reverts, refusing receipt, before the lockout expires.
    function safeTransferFrom(address from, address to, uint256 tokenId, bytes memory data) public override {
        if (to == address(this)) {
            _inSurrender = true;
            super.safeTransferFrom(from, to, tokenId, data);
            _inSurrender = false;
        } else {
            super.safeTransferFrom(from, to, tokenId, data);
        }
    }

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        Loan storage l = loans[tokenId - 1];
        return string(
            abi.encodePacked(
                "data:application/json;utf8,{\"name\":\"Pristine Sol Claim #",
                Strings.toString(tokenId),
                "\",\"vault\":\"",
                Strings.toHexString(address(this)),
                "\",\"currency\":\"",
                Strings.toHexString(l.token),
                "\",\"principal\":",
                Strings.toString(l.principal),
                ",\"rateBps\":",
                Strings.toString(l.rateBps),
                ",\"priority\":",
                Strings.toString(l.priority),
                ",\"fundedAt\":",
                Strings.toString(l.fundedAt),
                "}"
            )
        );
    }

    /// @dev THE TRANSFER HAIRCUT — hooked into OpenZeppelin's single transfer
    ///      choke point, so EVERY path (transferFrom, both safeTransferFrom
    ///      variants, operator/approved moves) passes through here. There is no
    ///      way to move a claim NFT except through this contract, so there is
    ///      no way around the haircut. Mints (from == 0) and self-transfers
    ///      are exempt. No cash moves: the claim itself shrinks and the slice
    ///      becomes a fee claim (see _applyTransferHaircut).
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address from = _ownerOf(tokenId);
        // Claims enter this contract ONLY by surrender (safeTransferFrom,
        // flagged); a plain transfer to the contract is refused outright.
        if (to == address(this) && from != address(this) && !_inSurrender) {
            revert SurrenderViaSafeTransferOnly();
        }
        // The haircut hits holder-to-holder transfers only: mints, burns,
        // self-transfers, and any leg touching this contract (surrender in,
        // protocol return out) are exempt — surrender is redemption.
        if (
            from != address(0) && to != address(0) && from != to && from != address(this) && to != address(this)
        ) {
            _applyTransferHaircut(tokenId - 1);
        }
        return super._update(to, tokenId, auth);
    }

    /// @dev Shave `transferFeeBps` off a claim's outstanding balance —
    ///      proportionally across principal and accrued interest (remainder
    ///      to principal, so the shave is exact) — and mint the slice to the
    ///      fee recipient as its own claim at the SAME priority rank. Total
    ///      claims against the vault are unchanged; the borrower's total
    ///      obligation does not drop. The servicing ledger is NOT shaved: it
    ///      is the borrower's SOL obligation, never part of a claim — the
    ///      source claim keeps it whole, the slice starts with none, and
    ///      only the servicing SOL basis moves pro-rata with the principal.
    ///      Settled claims (nothing outstanding) transfer without a haircut.
    function _applyTransferHaircut(uint256 loanId) internal {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Active) return;
        _accrue(loanId);
        uint256 outstanding = l.principal + l.accruedInterest;
        if (outstanding == 0) return;
        uint256 shave = _bpsCeil(outstanding, transferFeeBps);
        if (shave == 0) return;
        uint256 shaveInterest = shave * l.accruedInterest / outstanding;
        uint256 shavePrincipal = shave - shaveInterest;
        uint256 sliceSol = l.principal == 0 ? 0 : loanPrincipalSol[loanId] * shavePrincipal / l.principal;
        l.principal -= shavePrincipal;
        l.accruedInterest -= shaveInterest;
        loanPrincipalSol[loanId] -= sliceSol;
        uint256 feeLoanId = loans.length;
        loans.push(
            Loan({
                lender: feeRecipient,
                token: l.token,
                principal: shavePrincipal,
                accruedInterest: shaveInterest,
                accruedServicing: 0,
                lastAccrual: block.timestamp,
                rateBps: l.rateBps,
                priority: l.priority,
                status: LoanStatus.Active,
                shortfall: 0,
                fundedAt: block.timestamp,
                unlockTime: l.unlockTime
            })
        );
        loanPrincipalSol[feeLoanId] = sliceSol;
        _mint(feeRecipient, feeLoanId + 1);
        emit TransferHaircut(loanId, feeLoanId, shave);
    }
}
