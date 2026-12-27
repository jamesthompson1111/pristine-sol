// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {PristineSolVault} from "../src/PristineSolVault.sol";
import {PristineSolFactory} from "../src/PristineSolFactory.sol";
import {SolStakingManager} from "../src/SolStakingManager.sol";
import {MockSwapAdapterSol} from "../src/adapters/MockSwapAdapterSol.sol";
import {TestToken} from "../src/tokens/TestToken.sol";

/// @notice Core acceptance tests for Pristine Sol (EVM design prototype):
///         collateral deposits + auto-stake, borrower-posted terms, funding,
///         interest, repayments, servicing-from-collateral, renewal, rep
///         counters, and the fee ratchet.
contract PristineSolTest is Test {
    address internal borrower = address(0xB0B);
    address internal lenderA = address(0xA11CE);
    address internal lenderB = address(0xB0B2);
    address internal holderC = address(0xCAFE);
    address internal feeRecipient = address(0xFEE);
    address internal stranger = address(0x57A9);

    TestToken internal sol; // 9 decimals — the collateral token (bridged-SOL stand-in)
    TestToken internal usdc; // 6 decimals
    TestToken internal wbtc; // 8 decimals
    TestToken internal eth; // 18 decimals
    TestToken internal rogue; // never allowlisted

    MockSwapAdapterSol internal adapter;
    PristineSolFactory internal factory;

    // Mock rates (SOL $200; BTC $100,000; ETH $3,300), collateral units per
    // token unit x 1e18.
    uint256 internal constant USDC_RATE = 5e18;
    uint256 internal constant WBTC_RATE = 5e21;
    uint256 internal constant ETH_RATE = 1.65e10;

    function setUp() public {
        sol = new TestToken("Pristine Test SOL", "tSOL", 9);
        usdc = new TestToken("Pristine Test USDC", "tUSDC", 6);
        wbtc = new TestToken("Pristine Test WBTC", "tWBTC", 8);
        eth = new TestToken("Pristine Test ETH", "tETH", 18);
        rogue = new TestToken("Rogue Token", "RGT", 18);

        adapter = new MockSwapAdapterSol(sol);
        adapter.setRate(address(usdc), USDC_RATE);
        adapter.setRate(address(wbtc), WBTC_RATE);
        adapter.setRate(address(eth), ETH_RATE);
        // Simulated liquidity inventory for the mock pool.
        usdc.mint(address(adapter), 100_000_000e6);
        wbtc.mint(address(adapter), 100_000e8);
        eth.mint(address(adapter), 1_000_000e18);

        factory = new PristineSolFactory(feeRecipient, adapter, sol);

        // The borrower holds plenty of collateral and approves each vault as made.
        sol.mint(borrower, 1_000_000e9);
    }

    // -------------------------------------------------------------- helpers

    function makeVault(uint256 exitDelay) internal returns (PristineSolVault vault) {
        address v = factory.createVault(borrower, 300, exitDelay);
        vault = PristineSolVault(v);
        factory.setVaultToken(v, address(usdc), true);
        factory.setVaultToken(v, address(wbtc), true);
        factory.setVaultToken(v, address(eth), true);
        vm.startPrank(borrower);
        sol.approve(v, type(uint256).max);
        usdc.approve(v, type(uint256).max);
        wbtc.approve(v, type(uint256).max);
        eth.approve(v, type(uint256).max);
        vm.stopPrank();
    }

    function deposit(PristineSolVault vault, uint256 amount) internal {
        vm.prank(borrower);
        vault.deposit(amount);
    }

    function fundLender(address lender, TestToken token, PristineSolVault vault, uint256 amount) internal {
        token.mint(lender, amount);
        vm.prank(lender);
        token.approve(address(vault), type(uint256).max);
    }

    mapping(bytes32 => address) internal offerFunder;

    function _post(
        address lender,
        PristineSolVault vault,
        TestToken token,
        uint256 principal,
        uint256 rateBps,
        uint256 lockoutYears
    ) internal returns (uint256 offerId) {
        // The BORROWER posts the terms (Jim's rule); the lender only funds.
        vm.prank(borrower);
        offerId = vault.proposeOffer(address(token), principal, rateBps, lockoutYears, block.timestamp + 30 days);
        offerFunder[keccak256(abi.encode(address(vault), offerId))] = lender;
    }

    function accept(PristineSolVault vault, uint256 offerId) internal returns (uint256 loanId) {
        (address token, uint256 principal,,,,,) = vault.offers(offerId);
        uint256 fee = (principal * vault.originationFeeBps() + 9_999) / 10_000;
        if (fee > 0) {
            TestToken(token).mint(borrower, fee);
            // borrower approvals were set in makeVault
        }
        address funder = offerFunder[keccak256(abi.encode(address(vault), offerId))];
        vm.prank(funder);
        loanId = vault.fundOffer(offerId);
    }

    function makeLoan(
        address lender,
        PristineSolVault vault,
        TestToken token,
        uint256 principal,
        uint256 rateBps,
        uint256 lockoutYears
    ) internal returns (uint256 loanId) {
        fundLender(lender, token, vault, principal);
        uint256 offerId = _post(lender, vault, token, principal, rateBps, lockoutYears);
        loanId = accept(vault, offerId);
    }

    // ---------------------------------------------------------------- tests

    function testDepositStaysLiquidBelowTranche() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        assertEq(vault.liquidSol(), 20e9);
        assertEq(vault.stakingManager().totalLockedPrincipal(), 0);
    }

    function testAutoStakeOnDeposit() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 100e9); // 3 whole tranches (96) staked, 4 stays liquid
        assertEq(vault.stakingManager().totalLockedPrincipal(), 96e9);
        assertEq(vault.liquidSol(), 4e9);
        deposit(vault, 10e9); // liquid 14 — below a tranche, stays
        assertEq(vault.liquidSol(), 14e9);
        assertEq(vault.stakingManager().totalLockedPrincipal(), 96e9);
        deposit(vault, 20e9); // liquid 34 — one more tranche stakes
        assertEq(vault.liquidSol(), 2e9);
        assertEq(vault.stakingManager().totalLockedPrincipal(), 128e9);
    }

    function testOnlyBorrowerPostsTerms() public {
        PristineSolVault vault = makeVault(7 days);
        vm.prank(lenderA);
        vm.expectRevert(PristineSolVault.OnlyBorrower.selector);
        vault.proposeOffer(address(usdc), 1_000e6, 500, 0, block.timestamp + 30 days);
    }

    function testFundOfferFlowAndOriginationFee() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, usdc, 1_000e6, 500, 0);
        assertEq(loanId, 0);
        // Borrower received the full principal; lender disbursed it in full.
        assertEq(usdc.balanceOf(borrower), 1_000e6);
        assertEq(usdc.balanceOf(lenderA), 0);
        // Origination fee 0.5% paid by the borrower to the single fee recipient.
        assertEq(usdc.balanceOf(feeRecipient), 5e6);
        // Claim NFT minted to the funder; terms recorded.
        assertEq(vault.holderOf(0), lenderA);
        assertEq(vault.debtOf(0), 1_000e6);
        (,,,,,,,,,,, uint256 unlockTime) = vault.loans(0);
        assertEq(unlockTime, block.timestamp); // 0-year lockout
        assertEq(vault.loansTaken(), 1);
    }

    function testNoLtvCap() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 1e9); // 1 SOL of collateral
        uint256 loanId = makeLoan(lenderA, vault, usdc, 1_000_000e6, 500, 0); // $1M against it
        assertEq(vault.debtOf(loanId), 1_000_000e6);
    }

    function testInterestAccruesActual365() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, usdc, 1_000e6, 500, 0);
        vm.warp(block.timestamp + 365 days);
        assertEq(vault.debtOf(loanId), 1_050e6); // +5% simple
    }

    function testWithdrawBlockedByDebtThenAllowed() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, usdc, 100e6, 0, 0);
        vm.prank(borrower);
        vm.expectRevert(PristineSolVault.OutstandingDebt.selector);
        vault.withdraw(1e9);
        // Repay in full (same timestamp: no interest), then withdraw.
        usdc.mint(borrower, 100e6);
        vm.prank(borrower);
        vault.repayDirect(loanId, 100e6);
        uint256 before = sol.balanceOf(borrower);
        vm.prank(borrower);
        vault.withdraw(20e9);
        assertEq(sol.balanceOf(borrower), before + 20e9);
        assertEq(vault.loansFullyRepaid(), 1);
        assertEq(vault.totalRepaid(), 100e6);
    }

    function testServicingDrawnFromCollateralInSol() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 loanId = makeLoan(lenderA, vault, usdc, 1_000e6, 500, 0);
        // Servicing basis: adapter quote for 1,000 USDC at funding.
        uint256 basis = adapter.quoteCollateralForExactTokens(address(usdc), 1_000e6);
        assertEq(vault.loanPrincipalSol(loanId), basis);
        vm.warp(block.timestamp + 365 days);
        uint256 owed = vault.servicingOwedOf(loanId);
        assertEq(owed, (basis * 10 + 9_999) / 10_000); // 0.1%/yr, rounded up
        assertGt(owed, 0);
        // Repay the full debt; the lender is paid WHOLE (servicing never netted).
        usdc.mint(borrower, 1_050e6);
        uint256 feeBefore = sol.balanceOf(feeRecipient);
        vm.prank(borrower);
        vault.repayDirect(loanId, 1_050e6);
        assertEq(usdc.balanceOf(lenderA), 1_050e6);
        // Servicing arrived at the fee recipient IN SOL, out of the collateral.
        assertEq(sol.balanceOf(feeRecipient), feeBefore + owed);
        assertEq(vault.liquidSol(), 20e9 - owed);
        assertEq(vault.servicingOwedOf(loanId), 0);
    }

    function testRepayCollateralSeniorOnly() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 senior = makeLoan(lenderA, vault, usdc, 400e6, 0, 0);
        uint256 junior = makeLoan(lenderB, vault, usdc, 400e6, 0, 0);
        uint256 quote = adapter.quoteCollateralForExactTokens(address(usdc), 400e6);
        vm.prank(borrower);
        vault.repayCollateral(400e6, quote);
        assertEq(vault.debtOf(senior), 0);
        assertEq(vault.debtOf(junior), 400e6); // junior untouched
        assertEq(usdc.balanceOf(lenderA), 400e6);
        assertEq(vault.liquidSol(), 20e9 - quote);
    }

    function testRenewalClosesOldOffers() public {
        PristineSolVault vault = makeVault(7 days);
        uint256 offerId = _post(lenderA, vault, usdc, 100e6, 500, 0);
        vm.prank(borrower);
        vault.renewProtectionPeriod();
        fundLender(lenderA, usdc, vault, 100e6);
        vm.prank(lenderA);
        vm.expectRevert(PristineSolVault.OfferFromClosedPeriod.selector);
        vault.fundOffer(offerId);
    }

    function testRogueTokenRejected() public {
        PristineSolVault vault = makeVault(7 days);
        vm.prank(borrower);
        vm.expectRevert(PristineSolVault.TokenNotAllowed.selector);
        vault.proposeOffer(address(rogue), 100e6, 500, 0, block.timestamp + 30 days);
    }

    function testLockoutYearsCap() public {
        PristineSolVault vault = makeVault(7 days);
        vm.prank(borrower);
        vm.expectRevert(PristineSolVault.LockoutTooLong.selector);
        vault.proposeOffer(address(usdc), 100e6, 500, 101, block.timestamp + 30 days);
    }

    // ------------------------------------------------------------ fee ratchet

    function testFeeRatchetDownOnly() public {
        PristineSolVault vault = makeVault(7 days);
        assertEq(vault.originationFeeBps(), 50);
        assertEq(vault.servicingFeeBps(), 10);
        assertEq(vault.transferFeeBps(), 50);
        assertEq(vault.stakingSpreadBps(), 1_000);
        // Lowering works.
        factory.setVaultFees(address(vault), 25, 5, 500, 25);
        assertEq(vault.originationFeeBps(), 25);
        assertEq(vault.servicingFeeBps(), 5);
        // Raising back up reverts — the dial never turns up.
        vm.expectRevert(PristineSolVault.FeeCanOnlyDecrease.selector);
        factory.setVaultFees(address(vault), 50, 5, 500, 25);
        // Above the hard maximum reverts even from a fresh vault.
        PristineSolVault vault2 = makeVault(7 days);
        vm.expectRevert(PristineSolVault.FeeAboveMaximum.selector);
        factory.setVaultFees(address(vault2), 50, 11, 1_000, 50); // servicing cap is 10
    }

    function testStakingSpreadFromYieldOnly() public {
        PristineSolVault vault = makeVault(0); // exits complete immediately
        SolStakingManager manager = vault.stakingManager();
        // Fund the reward reserve (disclosed simulation) so rewards can pay out.
        sol.mint(address(this), 5e9);
        sol.approve(address(manager), type(uint256).max);
        manager.fundRewards(5e9);
        deposit(vault, 32e9); // exactly one tranche, auto-staked
        assertEq(manager.totalLockedPrincipal(), 32e9);
        vm.warp(block.timestamp + 365 days); // 3% on 32 SOL = 0.96 SOL of rewards
        vm.prank(borrower);
        vault.requestStakeExit(0);
        uint256 feeBefore = sol.balanceOf(feeRecipient);
        vm.prank(borrower);
        vault.completeStakeExit(0);
        // Spread = 10% of the 0.96 SOL yield; principal untouched by the fee.
        assertEq(sol.balanceOf(feeRecipient), feeBefore + 96e6);
        assertEq(vault.liquidSol(), 32e9 + 960e6 - 96e6);
    }

    function testWbtcAndEthLoans() public {
        PristineSolVault vault = makeVault(7 days);
        deposit(vault, 20e9);
        uint256 l1 = makeLoan(lenderA, vault, wbtc, 1e8, 500, 0); // 1 BTC
        uint256 l2 = makeLoan(lenderB, vault, eth, 1e18, 500, 0); // 1 ETH
        assertEq(vault.debtOf(l1), 1e8);
        assertEq(vault.debtOf(l2), 1e18);
        assertEq(wbtc.balanceOf(feeRecipient), 5e5); // 0.5% origination
        assertEq(eth.balanceOf(feeRecipient), 5e15);
    }
}
