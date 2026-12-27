// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {PristineSolVault} from "../src/PristineSolVault.sol";
import {PristineSolFactory} from "../src/PristineSolFactory.sol";
import {SolStakingManager} from "../src/SolStakingManager.sol";
import {MockSwapAdapterSol} from "../src/adapters/MockSwapAdapterSol.sol";
import {TestToken} from "../src/tokens/TestToken.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Claim-NFT mechanics for Pristine Sol: the transfer haircut,
///         per-loan lockout, surrender (full / partial / pending), the
///         senior-first waterfall, and terminal shortfall — ported from the
///         Pristine Cash claims suite.
contract PristineSolClaimsTest is Test {
    address internal borrower = address(0xB0B);
    address internal lenderA = address(0xA11CE);
    address internal lenderB = address(0xB0B2);
    address internal holderC = address(0xCAFE);
    address internal feeRecipient = address(0xFEE);

    TestToken internal sol;
    TestToken internal usdc;
    MockSwapAdapterSol internal adapter;
    PristineSolFactory internal factory;

    function setUp() public {
        sol = new TestToken("Pristine Test SOL", "tSOL", 9);
        usdc = new TestToken("Pristine Test USDC", "tUSDC", 6);
        adapter = new MockSwapAdapterSol(sol);
        adapter.setRate(address(usdc), 5e18); // SOL $200
        usdc.mint(address(adapter), 100_000_000e6);
        factory = new PristineSolFactory(feeRecipient, adapter, sol);
        sol.mint(borrower, 1_000_000e9);
    }

    function makeVault(uint256 exitDelay) internal returns (PristineSolVault vault) {
        address v = factory.createVault(borrower, 300, exitDelay);
        vault = PristineSolVault(v);
        factory.setVaultToken(v, address(usdc), true);
        vm.startPrank(borrower);
        sol.approve(v, type(uint256).max);
        usdc.approve(v, type(uint256).max);
        vm.stopPrank();
    }

    function deposit(PristineSolVault vault, uint256 amount) internal {
        vm.prank(borrower);
        vault.deposit(amount);
    }

    mapping(bytes32 => address) internal offerFunder;

    function makeLoan(
        address lender,
        PristineSolVault vault,
        uint256 principal,
        uint256 rateBps,
        uint256 lockoutYears
    ) internal returns (uint256 loanId) {
        usdc.mint(lender, principal);
        vm.prank(lender);
        usdc.approve(address(vault), type(uint256).max);
        vm.prank(borrower);
        uint256 offerId = vault.proposeOffer(address(usdc), principal, rateBps, lockoutYears, block.timestamp + 30 days);
        offerFunder[keccak256(abi.encode(address(vault), offerId))] = lender;
        uint256 fee = (principal * vault.originationFeeBps() + 9_999) / 10_000;
        if (fee > 0) usdc.mint(borrower, fee);
        vm.prank(lender);
        loanId = vault.fundOffer(offerId);
    }

    function surrender(PristineSolVault vault, address holder, uint256 loanId, bytes memory data) internal {
        vm.prank(holder);
        vault.safeTransferFrom(holder, address(vault), loanId + 1, data);
    }

    // ---------------------------------------------------------------- tests

    function testTransferHaircutSameRankAndConserved() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, 1_000e6, 0, 0);
        vm.prank(lenderA);
        vault.transferFrom(lenderA, holderC, loanId + 1);
        // 0.5% shaved into a fee claim at the SAME rank; total claims conserved.
        assertEq(vault.debtOf(loanId), 995e6);
        assertEq(vault.loanCount(), 2);
        assertEq(vault.debtOf(1), 5e6);
        assertEq(vault.holderOf(1), feeRecipient);
        (,,,,,,, uint256 srcPriority,,,,) = vault.loans(loanId);
        (,,,,,,, uint256 feePriority,,,,) = vault.loans(1);
        assertEq(feePriority, srcPriority);
        assertEq(vault.debtOf(loanId) + vault.debtOf(1), 1_000e6);
        assertEq(vault.holderOf(loanId), holderC);
    }

    function testPlainTransferToVaultRefused() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, 1_000e6, 0, 0);
        vm.prank(lenderA);
        vm.expectRevert(PristineSolVault.SurrenderViaSafeTransferOnly.selector);
        vault.transferFrom(lenderA, address(vault), loanId + 1);
    }

    function testSurrenderRefusedBeforeOwnUnlock() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, 1_000e6, 0, 1); // 1-year lockout
        vm.prank(lenderA);
        vm.expectRevert(PristineSolVault.LoanLockoutActive.selector);
        vault.safeTransferFrom(lenderA, address(vault), loanId + 1, "");
        // After the loan's own unlock time, the same surrender is accepted.
        vm.warp(block.timestamp + 365 days);
        surrender(vault, lenderA, loanId, "");
        assertEq(usdc.balanceOf(lenderA), 1_000e6);
        assertEq(vault.debtOf(loanId), 0);
    }

    function testFullSurrenderBurnsToken() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, 1_000e6, 0, 0);
        surrender(vault, lenderA, loanId, "");
        assertEq(usdc.balanceOf(lenderA), 1_000e6);
        vm.expectRevert();
        vault.ownerOf(loanId + 1);
    }

    function testPartialSurrenderReturnsToken() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, 1_000e6, 0, 0);
        surrender(vault, lenderA, loanId, abi.encode(uint256(400e6)));
        assertEq(usdc.balanceOf(lenderA), 400e6);
        assertEq(vault.debtOf(loanId), 600e6);
        assertEq(vault.holderOf(loanId), lenderA); // instrument returned
    }

    function testWaterfallPaysSeniorFirst() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 senior = makeLoan(lenderA, vault, 400e6, 0, 0);
        uint256 junior = makeLoan(lenderB, vault, 400e6, 0, 0);
        // The JUNIOR surrenders; the senior is paid in full first, then the junior.
        surrender(vault, lenderB, junior, "");
        assertEq(usdc.balanceOf(lenderA), 400e6);
        assertEq(usdc.balanceOf(lenderB), 400e6);
        assertEq(vault.debtOf(senior), 0);
        assertEq(vault.debtOf(junior), 0);
    }

    function testSeniorPaidRegardlessOfOwnLockout() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 senior = makeLoan(lenderA, vault, 400e6, 0, 5); // senior locked 5y
        uint256 junior = makeLoan(lenderB, vault, 400e6, 0, 0); // junior unlocked now
        surrender(vault, lenderB, junior, "");
        // Senior settled in full by the junior's call despite its own clock.
        assertEq(usdc.balanceOf(lenderA), 400e6);
        assertEq(vault.debtOf(senior), 0);
    }

    function testShortfallWriteOffAndJuniorUntouched() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 6e9); // ~1,196 USDC of mock capacity — deliberately short
        uint256 senior = makeLoan(lenderA, vault, 1_000e6, 0, 0);
        uint256 caller = makeLoan(lenderB, vault, 1_000e6, 0, 0);
        uint256 junior = makeLoan(holderC, vault, 250e6, 0, 0);
        surrender(vault, lenderB, caller, "");
        // Senior paid in full first.
        assertEq(usdc.balanceOf(lenderA), 1_000e6);
        assertEq(vault.debtOf(senior), 0);
        // Caller partially recovered, remainder written off as a recorded loss.
        (,,,,,,,,, uint256 shortfall,,) = vault.loans(caller);
        assertGt(usdc.balanceOf(lenderB), 0);
        assertLt(usdc.balanceOf(lenderB), 1_000e6);
        assertGt(shortfall, 0);
        assertEq(vault.loansShorted(), 1);
        // Junior to the caller: untouched, priority intact, still active.
        assertEq(vault.debtOf(junior), 250e6);
        assertEq(vault.holderOf(junior), holderC);
    }

    function testPendingCallAgainstStakedCollateral() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 100e9); // 96 staked, 4 liquid — a 1,000 USDC call needs ~5.015
        uint256 loanId = makeLoan(lenderA, vault, 1_000e6, 500, 0);
        surrender(vault, lenderA, loanId, "");
        // The call pends: the NFT is escrowed in the vault, exits were requested.
        (bool active,,,,) = vault.pendingCall();
        assertTrue(active);
        assertEq(vault.holderOf(loanId), address(vault));
        // The surrendering holder can cancel and take the instrument back.
        vm.prank(lenderA);
        vault.cancelPendingCall();
        assertEq(vault.holderOf(loanId), lenderA);
        // Surrender again, let the exits mature, anyone completes the call.
        surrender(vault, lenderA, loanId, "");
        vm.warp(block.timestamp + 7 days + 1);
        vault.executePendingCall(type(uint256).max);
        (bool activeAfter,,,,) = vault.pendingCall();
        assertFalse(activeAfter);
        assertGe(usdc.balanceOf(lenderA), 1_000e6); // principal + 7d of interest
        assertEq(vault.debtOf(loanId), 0);
    }

    function testRepaymentGoesToCurrentHolder() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, 1_000e6, 0, 0);
        vm.prank(lenderA);
        vault.transferFrom(lenderA, holderC, loanId + 1); // haircut: claim now 995,000
        usdc.mint(borrower, 995e6);
        vm.prank(borrower);
        vault.repayDirect(loanId, 995e6);
        assertEq(usdc.balanceOf(holderC), 995e6); // current holder paid, not lenderA
        assertEq(usdc.balanceOf(lenderA), 0);
    }
}

/// @notice Minimal contract wallet: proves agent-controlled (non-EOA) wallets
///         are first-class — as lender and as borrower — with no signatures
///         and no tx.origin anywhere in the protocol.
contract AgentWallet {
    function exec(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        require(ok, "agent exec failed");
        return ret;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }
}

contract PristineSolAgentsTest is Test {
    address internal feeRecipient = address(0xFEE);
    TestToken internal sol;
    TestToken internal usdc;
    MockSwapAdapterSol internal adapter;
    PristineSolFactory internal factory;

    function setUp() public {
        sol = new TestToken("Pristine Test SOL", "tSOL", 9);
        usdc = new TestToken("Pristine Test USDC", "tUSDC", 6);
        adapter = new MockSwapAdapterSol(sol);
        adapter.setRate(address(usdc), 5e18);
        usdc.mint(address(adapter), 100_000_000e6);
        factory = new PristineSolFactory(feeRecipient, adapter, sol);
    }

    function testAgentWalletAsLenderAndBorrower() public {
        AgentWallet agentBorrower = new AgentWallet();
        AgentWallet agentLender = new AgentWallet();

        address v = factory.createVault(address(agentBorrower), 300, 7 days);
        PristineSolVault vault = PristineSolVault(v);
        factory.setVaultToken(v, address(usdc), true);

        // Borrower (agent) deposits collateral through exec calls only.
        sol.mint(address(agentBorrower), 100e9);
        agentBorrower.exec(address(sol), abi.encodeCall(IERC20.approve, (v, type(uint256).max)));
        agentBorrower.exec(v, abi.encodeCall(PristineSolVault.deposit, (20e9)));
        assertEq(vault.liquidSol(), 20e9);

        // Borrower (agent) posts terms; lender (agent) funds them.
        bytes memory ret = agentBorrower.exec(
            v, abi.encodeCall(PristineSolVault.proposeOffer, (address(usdc), 1_000e6, uint256(500), uint256(0), block.timestamp + 30 days))
        );
        uint256 offerId = abi.decode(ret, (uint256));
        usdc.mint(address(agentLender), 1_000e6);
        agentLender.exec(address(usdc), abi.encodeCall(IERC20.approve, (v, type(uint256).max)));
        usdc.mint(address(agentBorrower), 5e6); // origination fee funds
        agentBorrower.exec(address(usdc), abi.encodeCall(IERC20.approve, (v, type(uint256).max)));
        ret = agentLender.exec(v, abi.encodeCall(PristineSolVault.fundOffer, (offerId)));
        uint256 loanId = abi.decode(ret, (uint256));
        assertEq(vault.holderOf(loanId), address(agentLender));
        assertEq(usdc.balanceOf(address(agentBorrower)), 1_000e6);

        // Lender (agent) surrenders the claim; the waterfall pays the agent wallet.
        agentLender.exec(
            v,
            abi.encodeCall(
                PristineSolVault.safeTransferFrom,
                (address(agentLender), v, loanId + 1, bytes(""))
            )
        );
        assertEq(usdc.balanceOf(address(agentLender)), 1_000e6);
        assertEq(vault.debtOf(loanId), 0);
    }
}

contract PristineSolFuzzTest is Test {
    address internal borrower = address(0xB0B);
    address internal lenderA = address(0xA11CE);
    address internal feeRecipient = address(0xFEE);
    TestToken internal sol;
    TestToken internal usdc;
    MockSwapAdapterSol internal adapter;
    PristineSolFactory internal factory;

    function setUp() public {
        sol = new TestToken("Pristine Test SOL", "tSOL", 9);
        usdc = new TestToken("Pristine Test USDC", "tUSDC", 6);
        adapter = new MockSwapAdapterSol(sol);
        adapter.setRate(address(usdc), 5e18);
        usdc.mint(address(adapter), 100_000_000e6);
        factory = new PristineSolFactory(feeRecipient, adapter, sol);
        sol.mint(borrower, 1_000_000e9);
    }

    function testFuzz_DepositWithdrawRoundtrip(uint256 amount) public {
        amount = bound(amount, 1, 31e9); // below one tranche: stays liquid
        address v = factory.createVault(borrower, 300, 7 days);
        PristineSolVault vault = PristineSolVault(v);
        vm.startPrank(borrower);
        sol.approve(v, type(uint256).max);
        vault.deposit(amount);
        vault.withdraw(amount);
        vm.stopPrank();
        assertEq(vault.liquidSol(), 0);
        assertEq(sol.balanceOf(borrower), 1_000_000e9);
    }

    function testFuzz_HaircutConservesClaims(uint256 principal) public {
        principal = bound(principal, 1e6, 1e12);
        address v = factory.createVault(borrower, 300, 7 days);
        PristineSolVault vault = PristineSolVault(v);
        factory.setVaultToken(v, address(usdc), true);
        vm.startPrank(borrower);
        sol.approve(v, type(uint256).max);
        usdc.approve(v, type(uint256).max);
        vault.deposit(20e9);
        vm.stopPrank();
        usdc.mint(lenderA, principal);
        vm.prank(lenderA);
        usdc.approve(v, type(uint256).max);
        vm.prank(borrower);
        uint256 offerId = vault.proposeOffer(address(usdc), principal, 0, 0, block.timestamp + 30 days);
        uint256 fee = (principal * 50 + 9_999) / 10_000;
        usdc.mint(borrower, fee);
        vm.prank(lenderA);
        uint256 loanId = vault.fundOffer(offerId);
        vm.prank(lenderA);
        vault.transferFrom(lenderA, address(0xCAFE), loanId + 1);
        // Total claims against the vault are unchanged by the transfer.
        assertEq(vault.debtOf(loanId) + vault.debtOf(loanId + 1), principal);
    }
}
