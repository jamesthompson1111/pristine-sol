# Pristine Sol (EVM) — DESIGN PROTOTYPE

**⚠️ DESIGN PROTOTYPE — NOT THE PRODUCTION BUILD.** Per Jim's redirect
(Dec 26, 2026, 23:50 ET), Pristine Sol will be built **Solana-native**. This
Foundry/Solidity project is the design prototype and executable spec for that
build: it ports Pristine Cash's protocol design wholesale to a SOL-collateral
asset and proves the mechanics compile and behave. It was **never deployed**
(the Sepolia deployment step was cancelled by the redirect — no transactions
were broadcast, no deployer funds were spent) and it is **superseded by the
Solana-native build for production**. Read it as the spec, not the product.

**Status: built and tested locally — 28/28 Foundry tests passing (15 core,
10 claims/surrender, 1 agent-wallet, 2 fuzz at 256 runs each). Nothing is
deployed anywhere. No real funds are involved.**

## What Pristine Sol is

The SOL-collateral sibling of Pristine Cash: perpetual loans against SOL
collateral with **no price-triggered liquidation or enforcement of any kind,
ever**. In this EVM prototype the collateral is an ERC-20 SOL token (the
design's intended EVM home was Base, where bridged SOL / cbSOL and real SOL
liquidity live; loan currencies named for Base are USDC, cbBTC/WBTC, ETH —
on the test bench they are labeled TestTokens: tSOL 9-decimals as collateral,
tUSDC / tWBTC / tETH as loan currencies).

## The spec, as implemented here

- **Terms are ALWAYS borrower-set** (Jim's rule: "It's always the borrower
  setting the terms"). The borrower posts an offer carrying exactly the
  four-field term sheet — **currency, amount, rate, lockout years** — and
  nothing else. A lender's only counterparty action is FUNDING the posted
  terms as-is (`fundOffer`, or `fundOfferWithPermits` for single-transaction
  agent funding via EIP-2612); funding cannot alter any term.
- **Per-loan lockout.** Each funded claim carries its own unlock time =
  funding time + the offer's lockout years (0 allowed, 100-year sanity cap).
  There is no vault-wide clock. Enforcement eligibility is governed by the
  surrendered claim's own clock; being PAID by another claim's surrender is
  never gated.
- **Enforcement by surrender — there is NO call function.** A holder enforces
  by safe-transferring the claim NFT to the vault; the receiver callback runs
  the waterfall in the same transaction. Before the claim's unlock time the
  contract REFUSES receipt (safe surrenders revert in the callback; plain
  transfers to the vault revert in the transfer hook). The surrender amount
  rides in the transfer's data field (empty/0 = full claim; optional second
  word bounds the collateral the waterfall may spend). Partial surrenders
  return the instrument with its priority intact; full surrenders burn it.
  If liquid collateral cannot cover a surrender and collateral is staked,
  the call PENDS: the NFT is escrowed in the vault, staking exits are
  requested for the deficit, and anyone may complete the call once exits land
  (`executePendingCall` — a completion trigger only; it cannot initiate
  enforcement). The surrendering holder may cancel a pending call and take
  the instrument back.
- **Waterfall.** Senior-first, always: every active claim senior to the
  caller is settled IN FULL first (priority = funding order, bound to the
  claim, never to a wallet; ties within a rank break by creation order, a
  claim ahead of its own fee slices), then the surrendering holder's
  requested amount. Juniors below the caller are never paid by that
  surrender and keep their claims and priority against future collateral.
  All payments — repayments and waterfall recoveries — pay the claim's
  CURRENT HOLDER.
- **Shortfall.** If collateral is truly exhausted, the unpaid remainder of
  every claim the waterfall attempted is written down as a recorded,
  per-claim lender loss (`ResolvedUnrecovered`, `ShortfallRecorded`). The
  borrower owes nothing further on them — non-recourse by construction.
  Claims junior to the caller are NOT written off.
- **Claims are ERC-721 NFTs** (the vault is the registry; tokenId = loanId +
  1), terms in contract storage, JSON data-URI metadata. **Transfer
  haircut:** every holder-to-holder transfer (single `_update` choke point)
  shaves 0.5% of the claim's outstanding balance (principal + accrued
  interest, proportionally) and mints the slice to the fee recipient as its
  own claim at the SAME priority rank. Total claims against the vault are
  conserved; the borrower's obligation does not drop; no cash moves at
  transfer time. Surrender is redemption, not a transfer — no haircut.
- **CLEAN FEE STACK — exactly four fees, nothing else** (all to a single
  `feeRecipient`; every fee executes automatically inside its triggering
  transaction):
  - *Origination* — 0.5% of principal, paid by the borrower in the loan
    currency from the borrower's own funds at funding. The lender disburses
    the full principal; the borrower receives it in full; the fee is a
    separate pull, never netted.
  - *Servicing* — 0.1% per year, accruing on the principal's collateral
    value at funding (the swap adapter's exact-output quote) on the same
    simple actual/365, rounded-up convention as interest, into a per-claim
    ledger that is never part of a lender's claim. **Servicing is always
    taken in the collateral asset OUT OF the collateral** (Jim's rule,
    applied to SOL: "The servicing fee is always us taking ETH — it's always
    out of collateral"), drawn from liquid collateral automatically inside
    the borrower's repayment / withdrawal / renewal transactions, capped at
    the accrued ledger; if liquid collateral is short because collateral is
    staked, exits are requested and the remainder stays owed until a later
    settlement touch. It is the ONE named exception to the collateral
    invariant below.
  - *Transfer haircut* — 0.5%, as above.
  - *Staking spread* — 10% of staking rewards only, taken out of reward
    yield at exit completion, never out of staked principal. A failed
    forward never bricks an exit (the SOL stays in the vault as collateral;
    `FeeForwardFailed` is emitted).
  - There is **NO repayment fee and NO enforcement fee**: repaying costs
    nothing beyond the debt and accrued servicing, and the waterfall pays
    creditors with no protocol cut of recoveries.
  - **Downward-only ratchet:** every fee starts AT its hard maximum
    (50 / 10 / 50 / 1000 bps) and `setFeeParams` enforces new ≤ maximum AND
    new ≤ current — a fee can be lowered (to zero) but never raised, not
    even back up after a lowering. Fees can never go up.
  - **THE COLLATERAL INVARIANT:** no fee EXCEPT SERVICING is ever taken from
    the vault's SOL collateral. Collateral moves only via borrower deposits,
    servicing draws (≤ accrued servicing), waterfall payments to creditors,
    staking allocation/exit, and debt-free withdrawal.
- **ALL collateral auto-stakes on deposit.** After every deposit the vault
  stakes every whole tranche (32 SOL; positions capped at 2,048 SOL) its
  liquid balance can form, leaving only the sub-tranche remainder liquid.
  While a call is pending, deposits stay liquid and new staking is blocked
  (new junior lending is not). Withdrawal requires zero outstanding debt;
  debt-free renewal closes unfunded offers by advancing the epoch (per-loan
  clocks are unaffected — there is no vault clock to restart).
- **No origination LTV cap.** A borrower may post (and be funded on) amounts
  above the collateral's market value. **Reputation ("rep") is the
  underwriting layer:** every repayment path emits a complete public event
  (borrower, loan, amounts, servicing drawn, outcome — `DirectRepayment`,
  `CollateralRepayment`, `ClaimPaid`, `ShortfallRecorded`), and the vault
  keeps public per-borrower counters (`loansTaken`, `loansFullyRepaid`,
  `loansShorted`, `totalRepaid`, `totalShortfall`) so a borrower's history
  is reconstructible from logs and readable on-chain.
- **Interest:** fixed annual rate per loan, simple actual/365 on remaining
  principal, rounded up to the smallest unit at each accrual touch, applied
  interest-first on settlement. Parameter changes apply prospectively
  (accruals checkpoint under the rate in force at each touch).
- **Agent-controlled wallets are first-class.** No EOA assumptions, no
  `tx.origin`, no signatures in the core protocol — authorization is
  on-chain state (borrower address, claim ownership). Every action is a
  single atomic contract call; a complete event stream lets an agent
  reconstruct protocol state from logs alone. Tested: a mock contract
  wallet acts as borrower (deposits, posts terms) and as lender (funds,
  surrenders) end-to-end.
- **Contract sizing:** vault runtime 22,364 B; the factory delegates creation
  to a `SolVaultDeployer` (24,511 B — 65 B under EIP-170; tight, flagged)
  which clones one shared `SolStakingManager` implementation per vault
  (EIP-1167). The factory is each vault's admin for the token allowlist and
  fee parameters ONLY — it holds no funds and cannot move collateral, alter
  loans, or force any action.

## What is simulated or mocked — plainly

- **Staking is escrow + accrual ONLY.** `SolStakingManager` escrows the SOL
  token in tranche-sized positions and accrues an illustrative 3% simple
  rate with a 7-day exit delay (both fixed at vault creation). It stakes
  NOTHING to any validator or liquid-staking protocol, holds no keys, and
  verifies no consensus state. Rewards are paid from a pre-funded reserve
  (`fundRewards`). On a real EVM/Base deployment, SOL "staking" would mean
  holding a liquid-staked SOL position (or equivalent route) — that
  integration is NOT built here and is labeled simulated wherever it
  appears. The manager also carries a clearly-labeled `applyPenalty`
  lab function for simulating staking penalties; it must not exist in a
  production build.
- **Swap liquidity is a mock.** `MockSwapAdapterSol` (operator-set constant
  rates, pre-funded test-token inventory) sits behind the `ISwapAdapterSol`
  interface so the exact-output accounting can be exercised end to end. It
  proves the accounting, not a market. A production Base adapter (Uniswap
  v3 / Aerodrome Slipstream quoter+router behind the same interface, with
  deadlines and TWAP-band execution guardrails as in Pristine Cash's
  adapter work) is interface-only in this prototype — NOT built, NOT
  fork-tested here.
- **Tokens are TestTokens** — permissionless-mint stand-ins labeled
  "Pristine Test …". They are not SOL, USDC, WBTC, or ETH.
- **No deployment.** No Sepolia (or any other) deployment of these contracts
  exists; the deploy step was cancelled by the Solana-native redirect
  before any broadcast. There are no addresses or tx hashes to record.
- **Not ported from Pristine Cash:** the Halmos formal-verification layer,
  the invariant test campaign, the Uniswap fork tests, and Cash's
  wSOL-settlement-cap policy (an Ethereum-mainnet-wSOL concern; bridged-SOL
  liquidity on Base is a different profile and no cap is specified for Sol
  in this prototype). The test suite here is 28 tests: core flows, claims /
  surrender / waterfall / shortfall, the pending-call path against staked
  collateral, the fee ratchet (lower works, raise reverts, above-max
  reverts), servicing-from-collateral exactness, auto-stake tranche
  behavior, agent wallets, and two fuzz properties (deposit/withdraw
  roundtrip; haircut claim conservation).

## Layout

- `src/PristineSolVault.sol` — the protocol (vault + ERC-721 claim registry)
- `src/PristineSolFactory.sol` / `src/SolVaultDeployer.sol` — creation (EIP-170 split)
- `src/SolStakingManager.sol` — staking escrow model (simulated yield)
- `src/interfaces/ISwapAdapterSol.sol` / `src/adapters/MockSwapAdapterSol.sol` — swap boundary + mock
- `src/tokens/TestToken.sol` — labeled test stand-ins
- `test/PristineSol.t.sol`, `test/PristineSolClaims.t.sol` — the suites above
- Run: `forge build --sizes`, `forge test`
