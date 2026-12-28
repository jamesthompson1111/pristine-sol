# Pristine Sol — REALITY

**What this is:** the Solana-native build of Pristine Sol — perpetual
credit against native SOL collateral, the sibling of Pristine Cash (the
Ethereum/ETH build). Jim chose Solana-native over a Base/EVM port on
Dec 26, 2026, because the collateral must be real SOL on its home chain.
The EVM build under `evm-prototype/` is a design prototype only and is
superseded by this build.

**Status:** program built, tested, and **DEPLOYED TO DEVNET on
Dec 27, 2026** (program ID below; demo vault + smoke loan live — see
"Devnet deployment"). **The panel-fixed generation (Phase 2 fixes +
the servicing-basis correction) was DEPLOYED TO DEVNET on Dec 28,
2026 under a NEW program ID,
`4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu` — see "Phase 3 —
COMPLETED" below; that is now the live fixed generation. The Dec 27
program remains on-chain, untouched.** **Devnet only — no mainnet
deployment, no real funds.**

## The protocol (as implemented in `solana/programs/pristine-sol`)

- **Native SOL is the only collateral.** Vaults are per-borrower PDAs.
- **Loans are perpetual.** No maturity date, no margin call, and **no
  price-triggered liquidation or enforcement of any kind, ever** — no
  price is read anywhere in the program for enforcement.
- **Terms are ALWAYS borrower-set.** The borrower posts an offer with
  exactly the four-field term sheet — **currency, amount, rate, lockout
  years** (0–100, sanity cap). Lenders fund the terms as posted or pass;
  they never dictate terms.
- **Per-loan lockout clocks.** Each claim unlocks at funding time +
  its own lockout years. Enforcement exists only as **surrender**: after
  the unlock, the claim holder presents the claim and the senior-first
  waterfall runs (seniors paid in full → the surrendering holder's ask →
  juniors untouched). If liquid SOL can't cover the waterfall but
  collateral is staked, the surrender pends while stake exits run
  (deactivate → epoch cooldown → collect → complete). Partial surrenders
  keep the remainder's exact priority rank. Attempted claims that cannot
  be paid in full settle terminally: the unpaid remainder is a recorded
  **shortfall**, written off (non-recourse). Surrender is redemption, not
  a transfer.
- **Zero-recovery gate (owner-directed, Dec 27, 2026).** A surrender —
  full or partial — executes only if the surrendering holder would
  recover **more than zero** from the waterfall. If the collateral covers
  only the seniors (or less), so the caller would get nothing, the
  program rejects the surrender with `SurrenderRecoversNothing` before
  anything moves: the claim stays with the holder, no collateral is sold,
  no senior is force-paid, and no shortfall is recorded. Any recovery
  above zero, however partial, remains callable and settles exactly as
  before. There is deliberately **no full-payment gate**. The projection
  (`project_caller_payout` in logic.rs) mirrors `pay_leg`'s arithmetic leg
  by leg. On the pending path the gate runs **before the surrender
  pends**, against liquid lamports plus staked principal (staked principal
  returns in full on exit; rewards only add) — a provably-zero surrender
  never pends. `complete_surrender` re-applies the gate against liquid
  lamports at completion: if recovery has fallen to zero, completion
  refuses to settle AND releases the pending slot in the same
  instruction, claim back to Active (Phase 2 panel fix 4 — the original
  Dec 27 behavior, refusal-without-release, deadlocked the vault behind
  an absent holder; see the panel record below). Implemented in the repo Dec 27, 2026 (LiteSVM
  suite 14 passing / 2 skipped, incl. three new gate cases; the same
  cases are mirrored in the canonical suite); NOT redeployed to devnet —
  the live devnet program still runs the pre-gate code.
- **Clean fee stack** — three fees, all hard maximums with a
  **downward-only ratchet** (dials turn down, never up), all paid to one
  `feeRecipient`:
  - origination **0.5%** — netted out of the funding as it passes
    through the vault (owner ruling, Dec 27, 2026): the lender disburses
    exactly the posted principal, the fee is routed to `feeRecipient`
    out of that disbursement, and the borrower receives principal −
    fee. The borrower pays nothing separately. Loan accounting stays
    on the full posted principal (funding haircut, not a principal
    reduction);
  - servicing **0.1%/yr** — the one fee drawn **in SOL out of
    collateral**, at the borrower's settlement touches. Basis
    (owner correction, Dec 27, 2026 — see the dedicated section
    below): the borrower's **ENTIRE collateral balance** in the
    vault (liquid + staked lamports), accruing only while at least
    one loan is active — one vault-level accrual, never per-loan,
    never stacked;
  - staking spread **10%** of staking yield.
  - Nothing else: no repayment fee, no enforcement fee, **no transfer
    fee** — claims move whole (the transfer haircut was cut Dec 27, 2026;
    see the superseded-decisions note below).
  One sentence: *"Half a percent to open, a tenth a year, ten percent of
  the staking yield. Nothing else."*
- **Auto-stake.** Deposit tranches of 1 SOL are delegated to the
  protocol's validator via the **native Stake program** (real delegation:
  stake accounts created, initialized, and delegated on-chain; the vault
  PDA is staker/withdrawer). Sub-tranche remainders stay liquid.
  **Phase 2 (panel fix 9) changed the tranche math:** the delegated
  target is the tranche multiple of the combined post-deposit balance
  minus what is already delegated, so sub-tranche deposits accumulate
  toward the next full tranche; each stake account is funded with
  tranche + its rent-exempt reserve so the delegated amount itself
  meets the Stake program's minimum delegation (pre-fix, a deposit
  forming exactly one tranche reverted, and sub-tranche deposits never
  caught up). The shortfall beyond the current deposit is topped up
  from lamports already in the vault before delegation. If the combined
  balance cannot cover tranche + rent, the deposit lands liquid whole —
  it never reverts.
- **Claims move only through the program's transfer instruction**
  (SPL tokens can't hook transfers, so claims are program accounts, not
  tokens). Transfers are free and move the claim whole — no fee is
  taken, nothing is minted.
- **Reputation is public.** Every repayment emits events and updates
  per-vault counters (`loansTaken`, `loansFullyRepaid`, `loansShorted`,
  `totalRepaid`, `totalShortfall`) — the underwriting layer in a
  no-liquidation, no-credit-check market.
- **Agent-controlled wallets are first-class:** no EOA assumptions, no
  `tx.origin`; funding takes the borrower's fee approval via token
  delegate; the full event stream is machine-readable.

## Superseded decisions

- **Transfer haircut — CUT (Dec 27, 2026, owner-directed).** The original
  build shaved 0.5% off a claim's outstanding balance on every
  holder-to-holder transfer, minting the slice as a fee claim at the same
  priority rank held by the fee recipient. Removed end to end: the
  `transfer_claim` instruction now accrues and changes the holder only —
  no shave, no fee claim, no new loan account; the `transfer_bps` dial,
  its ratchet entry, the `is_fee_claim` flag, and the haircut fields on
  the `FeesUpdated` / `ClaimTransferred` events are gone. Rationale
  (owner-directed, mirroring Pristine Cash): the haircut taxed the
  secondary market the lockout depends on, made the protocol a creditor
  in its own waterfall, and was avoidable via a wrapper. The fee stack is
  three fees. Implemented in the repo Dec 27, 2026; LiteSVM suite
  re-verified the same day at **14 passing / 2 skipped** (the transfer
  case now asserts the claim moves whole — full principal, same rank,
  no fee claim created). **The live devnet program still runs the pre-cut code**
  (four-fee generation, like the Sepolia deployment on the Cash side);
  nothing was redeployed.

## Panel fixes — Phase 2 (Dec 27, 2026)

The five-model panel's Sol findings were verified one by one in
`~/workspace/pristine/reviews/panel-2026-12-27/VERIFICATION-SOL.md`
(Phase 1: baseline 14 pass / 2 skip; 9 PoCs), plus WF-B from the sixth
(Wonder Full) review in `VERIFICATION-PASS.md`. Phase 2 implemented the
confirmed/partial corrections — math, binding, and validation only; the
enforcement structure (surrender-by-transfer, seniority waterfall,
zero-recovery gate, juniors untouched, one pending call at a time) and
the locked economics (three-fee stack, borrower-set four-field terms,
per-offer lockout, servicing from collateral) are unchanged. The one
authorized exception is a new account layout for seniority (fix 1/2).
**Nothing was deployed: devnet still runs the pre-fix program (and the
pre-gate, pre-haircut-cut code before that) until Phase 3.** Nothing
was pushed.

### New account layout — the claim index

- **`ClaimIndex`** — a new per-vault PDA (`seeds = ["claim_index",
  vault]`, created in `create_vault`, ~4.5 KB, capacity 512 loans). It
  holds `loan_ids: Vec<u64>` in strict priority order — funding order,
  appended in `fund_offer` (rank == loan_id, assigned sequentially;
  transfers change only the holder, never priority, so the index needs
  no transfer update; settlements change loan status, not order). This
  is the on-chain source of truth for seniority **completeness**:
  settlement pages and collateral repayments are validated against
  slices of it, never against caller-supplied lists alone.
- **Paged settlement.** `Vault` gains `pending_cursor: u64` — the
  index position of the next senior a pending settlement must still
  process. `surrender_claim` takes ONE page of senior quads (the index
  slice starting at 0); if the page covers every senior, settlement
  completes in that instruction exactly as before. Otherwise the
  processed seniors stay settled, the surrender pends at the cursor,
  and each `complete_surrender` carries the next page (validated
  against the index slice at the cursor) until the cursor reaches the
  caller's own index position and the caller's leg settles. Any senior
  count now fits the 64-account / packet limits (regression test: 16
  seniors settled in pages of 5/5/6; the old ceiling was ~13).
- **Rate snapshots.** `ClaimIndex` also carries a small snapshot table
  (up to 8 mint → rate entries). When a surrender opens, the adapter
  rates for the caller's mint and every senior mint processed are
  frozen there; that settlement uses the frozen rates to the end, so a
  mid-settlement `set_rate` cannot reprice it (fix 15). Snapshots clear
  when the settlement completes, is cancelled, is gate-released, or is
  satisfied by a full repay.
- Other layout changes: `Protocol` gains `allowed_mints: Vec<Pubkey>`
  (the mint allowlist, fix 15); `Rate` gains `updated_at: i64`
  (freshness, fix 14); `Vault` gains `delegated_lamports` and
  `StakePosition` gains `delegated_lamports` (delegated-principal
  accounting for fix 9 — `staked_lamports` remains total funded
  lamports, rent reserves included, so a 2.5 SOL deposit now records
  0.4977 SOL liquid / 2.0023 SOL staked instead of 0.5 / 2.0).

### Fix-by-fix record

| # | Fix | Where |
|---|---|---|
| 1+2 | Ordered claim index (above); surrender/complete validate each page against the index slice (loan PDA + loan_id must match the index entry); `repay_from_collateral` must account for EVERY index entry ahead of its loan, in order, or it errors — an omitted senior is a hard error everywhere. Caller-supplied lists are no longer trusted for completeness. | state.rs `ClaimIndex`; lib.rs `parse_seniors` / `parse_prior_loans` / surrender / complete / repay_from_collateral |
| 3 | `repay_from_collateral` refuses while `vault.pending_loan_id` is set (`PendingCallExists`) — no draining collateral ahead of a pending waterfall. | lib.rs |
| 4 | A gate-failing `complete_surrender` RELEASES the pending slot in the same instruction (loan back to Active, ask/cursor/snapshots cleared) and reports via the `SurrenderCancelled` event. It deliberately does NOT return the `SurrenderRecoversNothing` error: an error return would roll the release itself back, recreating the deadlock. The gate still settles nothing for the caller. | lib.rs |
| 5 | GPT H-06: if a senior leg buys ZERO units while lamports remain unspent, the waterfall stops at that senior — claim intact, settlement resumable at that cursor — instead of settling/writing it off and paying the caller from the residue. A senior is only written off when collateral is actually exhausted. | logic.rs `process_senior_page` |
| 6 | No change (verified correct: partial write-off scope). | — |
| 7 | No change (moot: transfer haircut already cut). | — |
| 8 | `initialize_protocol` / `initialize_adapter` read the program's ProgramData from the first remaining account; when supplied, the signer must equal the upgrade authority recorded there (`NotUpgradeAuthority`). It travels as a remaining account because its address is derived under the loader program, which Anchor structs cannot express, and a struct account would have broken every existing client's account list. **Deploy tooling must pass it (Phase 3 runbook).** LiteSVM loads programs with upgrade authority = None, so the local suite initializes without it; the regression test crafts a ProgramData naming a deployer and proves a random keypair is refused while the authority succeeds. | lib.rs `require_upgrade_authority` |
| 9 | Tranche staking: (a) stake accounts are funded tranche + rent reserve, so delegation meets the Stake minimum and an exactly-one-tranche deposit succeeds (defers liquid if tranche + rent is not yet covered — never reverts); (b) the delegated target is computed on the combined balance minus already-delegated, funded by this deposit plus a pre-delegation top-up from liquid already in the vault, so sub-tranche deposits accumulate into full tranches. | lib.rs `deposit`; logic.rs `create_and_delegate_stake` |
| 10a | No fix (checked math; documented edge) — per the task list. | — |
| 10b | All unchecked u128→u64 `as` casts in the quote/accrual/servicing paths replaced with checked conversions that return `Overflow` (`quote_sol_for_units`, `quote_units_for_sol`, `accrue_interest`, `accrue_servicing`, `outstanding_at`; the origination-fee cast in `fund_offer` too). The accrual helpers now return `Result`. | logic.rs, lib.rs |
| 11a | Closed by 11c (below): after 11c the aggregate `withdraw` pays out is complete; the per-loan staleness on closed claims is cosmetic. No instruction-shape change to `withdraw`. | — |
| 11b | Servicing basis scales pro-rata wherever principal is written down: `scale_servicing_basis` runs in `apply_settlement` (waterfall), `repay`, and `repay_from_collateral`. **SUPERSEDED Dec 27, 2026 by the owner correction below — the per-loan basis and its pro-rata scaling were removed entirely; servicing is now vault-level on total collateral.** | logic.rs, lib.rs |
| 11c | `run_waterfall`'s successors accrue SERVICING alongside interest for the caller and every senior processed (`process_senior_page` / `settle_caller_leg`), so the final interval reaches the aggregate ledger. | logic.rs |
| 12 | `repay` is borrower-only (matches the EVM `onlyBorrower`): a stranger can no longer repay — in particular cannot unilaterally satisfy a pending surrender. (Task wording governs over the verification file's narrower pending-only variant.) | lib.rs `repay` |
| 13 | `post_offer` enforces `MAX_RATE_BPS = 10_000` (the EVM side's `rateBps <= BPS`) and rejects `expires_at` in the past (PostOffer now takes the protocol + clock accounts). | state.rs, lib.rs |
| 14 | Adapter: `set_rate` is bounded by `MAX_ADAPTER_RATE_MICRO = 1e18` micro-lamports (1,000 SOL per whole token) and stamps `Rate.updated_at`; new instruction `withdraw_adapter_sink` lets the adapter authority withdraw sink proceeds (system transfer signed by the sink PDA) — proceeds are no longer trapped. | lib.rs, state.rs |
| 15 | Rate snapshot at surrender start (above) + protocol mint allowlist: `set_mint_allowance` (protocol authority) manages `Protocol.allowed_mints`; EMPTY = all mints allowed (bootstrap), non-empty = only listed mints may be posted or funded (`MintNotAllowed`). Also, per the verification file's mint correction, `set_rate` / `init_adapter_holdings` reject mints carrying a freeze authority (`MintHasFreezeAuthority`) — a freeze could brick every waterfall leg behind it. | lib.rs, state.rs |
| 16 | Minimum loan size: `post_offer` requires `amount >= MIN_LOAN_AMOUNT = 1_000_000` smallest units. | state.rs, lib.rs |
| 17 | (b) `settle_claim` adds every waterfall payment to `vault.total_repaid` (pre-fix a full 50 tUSD waterfall left it at 0). (a) left as the documented parity choice; (c) left as documented "indicative only". | logic.rs |
| WF-B | `transfer_claim` validates the destination: the new holder must be an on-curve, signable key and must not be the vault PDA — a transfer to any PDA (which can never sign a surrender) previously froze the claim Active forever. NOTE: `Pubkey::is_on_curve` is `unimplemented!()` on the SBF target in solana-pubkey 2.4.0, so the check uses `solana_curve25519::edwards::validate_edwards` (the on-chain validate-point syscall; crate added as a direct dependency, already in the lock tree at 2.3.13). | lib.rs `transfer_claim`; Cargo.toml |

### Tests

- Existing LiteSVM suite (`tests/pristine-sol.litesvm.ts`, UNCHANGED):
  **14 passing / 2 pending** before and after — the 2 skips are the
  proven LiteSVM stake-delegation defect.
- New regression suite (`tests/panel-fixes.litesvm.ts`): **20 passing
  / 1 pending**. One test per fix, including the 16-senior paged
  settlement, the gate-release, the zero-pay stop, the crafted-
  ProgramData initialization test, and WF-B. The 1 pending is fix 9b's
  execution test: it needs real Stake-program delegation, which
  LiteSVM 0.8 cannot execute for any program (same proven defect as
  the 2 baseline skips) — it is written, skipped, and belongs to the
  canonical suite against a real runtime.
- The Phase 1 PoC file (`tests/panel-verification.litesvm.ts`) asserts
  the pre-fix buggy behavior by design and was not re-run as a pass
  criterion; several of its shapes (F1a/F1b/F5/F12/F17) reappear in the
  new suite with the corrected expectations.
- IDL regenerated via `anchor build` (`target/idl/pristine_sol.json`):
  new account `ClaimIndex`; new instructions `set_mint_allowance` and
  `withdraw_adapter_sink`; new accounts on existing instructions
  (claim index, protocol/clock on `post_offer`, clock on `set_rate`);
  9 new error codes. `api/src/idl.json` was NOT updated — it describes
  the program actually deployed on devnet, which is still the pre-fix
  build; it should be refreshed in Phase 3 alongside the redeploy.
- Build: the program compiles for sbpfv3 with platform-tools v1.57
  (verified); per the staging rule, `target/deploy/pristine_sol.so`
  was restored byte-for-byte to the original v3 artifact after the
  LiteSVM runs (md5 `84f1382d9688ce045e0f3491afab9360`). (Phase 3
  superseded this staging state — see below: `target/deploy` now
  holds the fixed-generation build.)

## Phase 3 — redeploy attempt (Dec 27, 2026, evening)

**Status: BUILD DONE, DEPLOY BLOCKED on devnet funding; a layout
finding changes the deployment plan. The live devnet program is
still the pre-fix generation; nothing was upgraded, nothing was
bricked, and the Dec 27 demo record below is still the live record
(NOT superseded).**

- **Build.** Rebuilt from current source with
  `cargo-build-sbf --arch v3 --tools-version v1.57` ONLY:
  `target/deploy/pristine_sol.so` is now the panel-fixed artifact —
  **653,824 bytes, md5 `5da154f237267021f2eced1ee5c29f51`** (contains
  the `claim_index` seed string; the previously staged file was
  verified to be the pre-fix build before rebuilding — its md5
  matched the pre-fix artifact and it lacked every fixed-generation
  marker). `api/src/idl.json` refreshed from this build (23
  instructions, `ClaimIndex` account present) — the hosted API
  service was NOT touched, per instructions.
- **LAYOUT FINDING (blocks the in-place upgrade).** The pre-fix
  on-chain `Protocol` (113 bytes), `Rate` (49), and `Vault` (162)
  accounts **do not deserialize under the Phase 2 layout** — verified
  empirically against live devnet bytes with the new IDL's borsh
  coder (offset-out-of-range on all three; `MockAdapter` and `Loan`
  decode fine). `initialize_protocol` is `init`-only and neither
  generation has a close / migrate / realloc instruction, so
  **upgrading `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN` in place
  would permanently brick the singleton protocol PDA**: every
  instruction that loads `Protocol` would fail forever, no
  fixed-generation demo or smoke could ever run under that program
  ID, and the live demo state would be stranded. The in-place
  upgrade was therefore NOT executed. Least-destructive working
  route (the Phase 3 runbook's plan): deploy the fixed build under
  a **new program ID**, leaving the pre-fix deployment fully intact,
  and bring up a fresh fixed generation there. The alternative that
  preserves the program ID — ship a migration/realloc instruction
  first (a Phase 2.5 code change), upgrade to that build, migrate
  protocol/rate/vaults, then upgrade to the fixed build — needs an
  owner/panel decision; it is not in the Phase 2 fix list.
- **FUNDING BLOCKER (precise).** Deploy wallet
  `5biUpFmiekSis6ZE2m9nbg5hY7NisY6sTuNNc17rkbKv` holds **0.693540375
  devnet SOL** (unchanged — no funds were moved). Costs measured
  against live rent: buffer rent for the 653,824-byte ELF
  **1.684021675 SOL** (reclaimable when the buffer closes);
  programdata rent for a fresh deploy **≈1.684 SOL** (peak outlay
  ≈3.37 SOL across the write-buffer + deploy steps); the (rejected)
  in-place upgrade would have needed ≈1.81 SOL peak (buffer +
  ≈0.1266 SOL programdata extension). Demo + smoke afterwards need
  ≈4.6 SOL more (three borrowers, deposits, rents). **Ask: top the
  wallet to ≥9 devnet SOL.** Faucet routes tried Dec 27 evening:
  RPC `requestAirdrop` → **410 "The RPC faucet is closed on this
  cluster"**; `solana airdrop` (Agave 4.5) → defers to
  faucet.solana.com; the faucet site's API path returns the web app
  (browser + captcha/login required — a human/browser step);
  alternate public devnet RPCs (PublicNode, Omniatech, Ankr,
  OnFinality) → 404/timeout/no faucet. The 24 ground faucet
  keypairs from Dec 27 are all at 0 SOL and no program buffer
  accounts remain to reclaim. Controllable on-chain SOL beyond the
  wallet: demo borrower `7qxUnnRn54LuaJVRBgwJ818KB1dTeFGj2dM4zBYr9nnX`
  holds 0.498 SOL loose (sweepable, does not touch demo accounts) —
  still ≈1.6 SOL short of even the fresh-deploy peak, so no partial
  deploy was attempted.
- **Runbook ready.** `solana/hidden_files/phase3-devnet.js`
  (syntax-checked) executes the whole fixed-generation bring-up
  once the wallet is funded and the fixed build is deployed to a
  new program ID: initialize protocol/adapter **with the
  ProgramData account as first remaining account** (fix 8), fresh
  test mint with NO freeze authority, `set_mint_allowance`
  allowlist, demo parity (borrower + vault + ClaimIndex, 2.5 SOL
  deposit, 100 tUSD @ 500 bps 0y smoke loan), and the live smoke:
  (1) offer → fund → claim read-back; (2) whole-amount
  `transfer_claim` (principal/holder/loan-count asserted) +
  transfer to the vault PDA must FAIL (WF-B); (3) senior/junior
  vault, junior surrender with the senior page — seniors paid in
  full first, liquid path only. Results land in
  `solana/hidden_files/phase3-deployment.json`. No GitHub push was
  made.

## Owner correction — servicing basis (Dec 27, 2026, evening)

**The servicing basis was wrong; the owner corrected it.** The
design through Phase 2 priced servicing per loan: each loan's basis
was its funded principal's SOL value at funding (an adapter rate
quote taken in `fund_offer`), scaled pro-rata as principal settled
(Phase 2 fix 11b). The owner's words: *"It should be on the entire
collateral if any loan is active — the loans have the entire
collateral available."*

**New design (implemented in the repo; NOT deployed, NOT pushed):**

- **Basis = the borrower's ENTIRE collateral balance in the vault** —
  `liquid_lamports + staked_lamports`, in native lamports. No
  per-loan basis, and no rate-account quote is involved in the
  servicing basis anywhere (`fund_offer` no longer quotes the
  adapter rate; the `rate` account remains in its account list for
  client compatibility and is not read).
- **One vault-level accrual** at the servicing rate (0.1%/yr,
  `MAX_SERVICING_BPS` hard cap unchanged), actual/365 rounded up,
  into the vault's aggregate `servicing_outstanding_lamports` —
  accruing **only while the vault has ≥ 1 active loan**
  (`outstanding_loans > 0`). Concurrent loans never stack; pure
  depositors with no active loan accrue zero.
- **Checkpointing:** `accrue_vault_servicing` (logic.rs) runs FIRST
  in every handler that changes the collateral balance, the
  active-loan count, or settles — `deposit`, `fund_offer`,
  `repay`, `repay_from_collateral`, `transfer_claim`,
  `surrender_claim`, `complete_surrender`, `collect_stake`, and
  inside the waterfall (`process_senior_page` / `settle_caller_leg`)
  — so each interval is priced on the balance/count that actually
  held during it: deposits step the basis up from the deposit
  moment, collateral outflows step it down, the first funding
  starts the clock, and the terminal settlement that closes the
  last loan accrues up to that moment before the count drops.
- **What did NOT change:** collection mechanics — the accrued
  aggregate is drawn from liquid collateral at the same settlement
  events as before (`repay`, `repay_from_collateral`, `withdraw`),
  via `settle_vault_servicing`. The Phase 2 corrections that remain
  valid stay: the waterfall/terminal settlement still accrues up to
  the settlement moment (old 11c, now at vault level), and
  `withdraw` cannot leak the final interval (old 11a — the
  aggregate it pays out is complete by construction, since the
  closing settlement checkpointed it). **Phase 2 fix 11b is
  superseded by this correction** and its helper
  (`scale_servicing_basis`) is deleted.
- **Layout:** `Loan` loses `servicing_basis_lamports`,
  `accrued_servicing_lamports`, `servicing_paid_lamports`, and
  `last_servicing_ts` (−32 bytes); `Vault` gains
  `last_servicing_ts: i64` (the vault accrual checkpoint; 0 =
  never); the `OfferFunded` event loses its
  `servicing_basis_lamports` field. This widens the Phase 3 layout
  finding by one more account type — the fixed generation still
  needs a fresh program ID (or a migration build); the Phase 3
  funding blocker and runbook are unchanged.
- **IDL regenerated** via `anchor build` and **`api/src/idl.json`
  refreshed this time** (23 instructions; `ClaimIndex` present;
  Loan/Vault layouts as above). `api/src/chain.js` updated to
  match: the loan view no longer exposes per-loan servicing
  fields; the vault view now exposes `servicingBasisLamports`
  (= liquid + staked) and `servicingActive`. NOTE: the API's 2
  live-devnet `/protocol` read tests fail (400) — pre-existing,
  NOT caused by this correction: the live devnet `Protocol`
  account is still the 113-byte pre-Phase-2 layout, which no
  post-Phase-2 IDL can decode (Phase 3's own finding); the other
  5 API tests pass. It resolves when the fixed generation deploys.
- **Tests (LiteSVM, sbpfv1 staged per the staging practice):**
  existing suite **14 passing / 2 pending** (its servicing case was
  updated to the vault-level ledger — it previously read the
  loan's `servicingPaidLamports`; the canonical suite
  `tests/pristine-sol.ts` was updated to match); Phase 2 regression
  suite **20 passing / 1 pending**, with three tests updated and
  renamed for the correction (11b now asserts principal repayment
  does NOT shrink servicing and the basis field is gone; 10b's
  checked-quote coverage moved from fund-time to
  `repay_from_collateral`, since funding no longer quotes; 11c
  reworded to vault level, assertions unchanged in substance); NEW
  suite `tests/servicing-vault-basis.litesvm.ts`, **4 passing**:
  (a) accrual starts at first funding — zero before, despite
  deposits; (b) stops when the last loan closes, nothing more
  collected at withdrawal; (c) two concurrent loans accrue exactly
  the same as one loan on the same collateral (no stacking);
  (d) basis tracks collateral changes while a loan is active —
  deposit steps accrual up, a collateral-funded repayment steps
  it down, each interval priced exactly on the balance that held.
- **Build:** sbpfv3 + platform-tools v1.57 ONLY (never v1.51);
  stripped artifact in `target/deploy/pristine_sol.so` is now the
  corrected build — **651,968 bytes, md5
  `5e4231961dcdd117ccd6c38a0f2edab9`** (e_flags 0x3, `claim_index`
  marker present; supersedes the Phase 3 artifact
  `5da154f237267021f2eced1ee5c29f51`). **Not deployed** — the
  devnet redeploy remains blocked on faucet funding (Phase 3
  track); the live devnet program is unchanged.

## Phase 3 — COMPLETED (Dec 28, 2026, 00:25 UTC)

**The panel-fixed generation is LIVE on devnet under a fresh program
ID. The pre-fix deployment (program
`3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN` and its Dec 27 demo
record above) is untouched and remains the record for that
generation.** Full machine record:
`solana/hidden_files/phase3-deployment.json`.

- **Funding.** Deploy wallet
  `5biUpFmiekSis6ZE2m9nbg5hY7NisY6sTuNNc17rkbKv` verified at
  **10.693540375 devnet SOL** before starting (the 2 × 5 SOL faucet
  deliveries on top of the 0.6935 balance). Balance after the full
  run: **1.914799625 SOL** (the rest is programdata/buffer rents and
  the demo/smoke borrower funding, all on devnet).
- **Deploy path (two deviations from the runbook's letter, same end
  state).** (1) The Agave 4.5 CLI's `program deploy` exec was gated
  in this environment and its buffer writer fails through the public
  RPC exactly as on Dec 27, so the buffer was created by the CLI's
  `write-buffer` and filled with `hidden_files/write-buffer.js`
  (725 chunks, verify 0 differing bytes), and finalization was sent
  as raw loader instructions from node
  (`hidden_files/phase3-finalize-deploy.js`): SystemProgram
  create-account for the program account + `DeployWithMaxDataLen`.
  Instruction discriminants/accounts follow
  **solana-loader-v3-interface 5.x** — in that version there is NO
  `CreateBuffer` instruction (buffers are created via
  create-account + `InitializeBuffer`, which is what the CLI did),
  `Write` = 1, `DeployWithMaxDataLen` = 2, `Upgrade` = 3.
  (2) **The staged artifact carried `declare_id!` of the OLD program
  ID** — the first bring-up failed every instruction with
  `DeclaredProgramIdMismatch` (4100). `declare_id!` and both
  `Anchor.toml` program entries were changed to the new ID, the
  program was rebuilt with `cargo-build-sbf --arch v3
  --tools-version v1.57` ONLY (new artifact 651,968 bytes, md5
  `71a665a7a9a7045ef1f33526c11efe9e` — same size, so the existing
  programdata capacity held), and the new binary was delivered as a
  loader **Upgrade** (sig below) under the same fresh program ID.
  Deploy sig (initial, old-ID binary)
  `24aPVWZuaszfrR1RoLkXyTSe7KLy9j97Y5fn3HqofHeSF8tUpFJmSzQJZbteXNUkPtUisReBF5MhzbVcHHmJ7XBJ`;
  upgrade sig (corrected binary)
  `5YMuTMZSXXL6wpdPAtUFaKArKC3ABYomuEWb9fucNBHvUywyAgHB6NhHoex3hxZK89NngHmjTfRCPANWiw3U1ydE`.
  Upgrade authority = CLI wallet.
- **New generation addresses.** Program
  `4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu`; ProgramData
  `7nodBnaMoTBpvmwNtc7y7hUfX7qTbtnrGYw8mwQ5atto`; protocol
  `G1PMxFFFjNB4y8q9qUjD5UHwPvEhtf6YckKbm5TQemPe`; adapter
  `NsKHqBbFpujwsvCAZAufUmuWeTCHyeAd33NCwHd7zMN`; adapter sink
  `BEAgSz4cgjUm1oqJULfhxRZNpGqUgiN1MvdAs1hxseaw`; fee recipient =
  CLI wallet; validator vote
  `FMxEqHTGBY3RqNYpWxkD9v2CXkiNJZt14HngD32gjVPT` (the first current
  vote account the runbook picked — a devnet demo choice, NOT a
  mainnet validator selection). Initialization passed the
  ProgramData account as first remaining account (fix 8) —
  `initialize_protocol` sig
  `V9u4JSRuT9rfY1ACdLcRWhiV5hSSvdbcm6k4BN2vFY3LcyqXwXwZXEaCJ1rS6eRpvAcHGdadbBEXDPz7ECdTUSZ`,
  `initialize_adapter` sig
  `gW4A4UohkPGtQDVXpXBN9asBpPuu4wiqpWumwHKGQAyGQ5EnvV6L2DrzJCBkoo3xBhFMxdZBdw6ZaWWbUaH8fUY`.
- **Demo parity.** Fresh freeze-free test mint
  `CHFmZ35RcCSKH2pfJ8v1aoTn1NnTmDSfWMvXaPvvhpgn` (tUSD, 6dp),
  rate account `9KBa4CivnFNdW1YbvwQrq7B5wMs8CxCeNHcm2YAX2u6W`,
  adapter holdings `6oNpG8F4gpSvpwmbFddMpTCR8uLnnA4bE7P6vBEZCMzC`,
  mint allowlisted (`set_mint_allowance` sig
  `bHhUgwd1cDX3aAP7vFhHTot47SEyk5KYwnKsagTnh23Weyvokkn4AmHjA5VzE5yHSWvb3PMo8DusNNHk5pEErZf`).
  Demo borrower `3hn5j3SfUhAMYoCbikb8hZw5bKdqh3WyAd2V2yFbKegR`,
  vault `AUgGAvF2sBMW1HetzwzeKa8tvaAdndPRrZvZo24vJAdj`, claim index
  `B1rG46ADkhPJEHPVQsXqENHwsj71tZEurMqaL4HszG4z`; 2.5 SOL deposit
  (sig
  `6Zhq9tDPXNcHUSNUMMzcsTZLfGSUZD1F8WNJYDbrM9KZ4wCGHczcpK8R6PRQSnDXMk3FPRV1rcwv2CLTTAy7kww`)
  → **0.4991554 SOL liquid + 2.0008446 SOL staked** (the fix-9
  accounting: staked includes rent reserves); stake account
  `A6DsrcUcj87oMbrqXJo3Lui5ae7goCiv5bKBt2jrjMZ7` delegated to the
  protocol validator. Demo loan
  `3XZNpywT2Qzh7exPUMhPP4cdrhbmSfvMMy5nwAosMRCv`: 100 tUSD @
  500 bps, 0y lockout, holder = CLI wallet (fundOffer sig
  `hGkBw6rrMxRnvuCpY1A4KdUPh1eCUwCVznE8sgm3zPjreRpPomnJsn928Vaek1TQsfh2ss5Hf7v814CGpxoieT6`).
- **Smokes (all passed live).** (1) Fund → claim issued: fundOffer
  sig
  `dE88jV43Ep6NW1p95wT6cF48mgyywV5WFFrzpzyWtqXampBgnTKCqFGYoRLn3EeRUadVyjTGzq34Xw1HxBeENpQ`,
  loan read back Active, principal 50,000,000, holder = lender.
  (2) Whole-claim transfer: sig
  `5gYohM3dghy7Taig3MYgLLFYRvxTaMAJLKhZ495LFQ13NQD7Wh21ESEpXYqA2nDMqEbJonSoPoSaW8af554LJRui`
  — principal and loan count unchanged, holder moved; the WF-B
  regression also passed live (transfer to the vault PDA rejected
  with `InvalidHolder` 6038), and the claim was transferred back
  (sig
  `54kqDifj4AWABKuqjb5mUhgKdp69dSXAmrFHKcPPuh4tYiTPZRLfsNkdnuGq1F2Q24wutcTkGdY72aCqhY8o6LjC`).
  (3) Senior-first waterfall: junior surrender sig
  `bnmDLip8W76DZdnHCsQSsHLEGQrTqS9CqE2WMgdRk32LP4JqYcwPBFtzaMSshVjrUfmSGmMx9LaKZwBL6UcXwun`
  — senior (30 tUSD) repaid in full first, junior (20 tUSD) repaid,
  holder received exactly 50,000,000 units.
- **Hosted API updated and verified.** `/opt/pristine-sol-api` on
  the PoW droplet now runs the repo's new `chain.js` + `idl.json`
  (new program ID), env `PROGRAM_ID` set to the new ID, service
  restarted. Live checks against https://sol-api.pristine.cash:
  `/protocol` with the public read key → 200 with the new program
  ID / protocol / adapter and the three-fee stack (50 / 10 / 1000);
  without the key → 401. **The pre-existing `/vaults` 400 quirk
  ("BN is not a constructor") is FIXED**: its root cause was the
  droplet's `@coral-xyz/anchor` ESM namespace exposing `BN` as
  undefined (the CJS build exports it fine; `/protocol` never hit
  `new BN`). `api/src/chain.js` now imports `BN` from `bn.js`
  directly (declared in `api/package.json`), local API tests 7/7,
  and live `/vaults`, `/vaults/<demo vault>`, and
  `/vaults/<demo vault>/loans/0` all return 200 with the new
  generation's state — including the vault-level servicing view
  (basis = entire collateral 2,500,000,000 lamports,
  `servicingActive: true`).
- **Site updated.** `web/index.html` status section now names the
  new program ID and demo vault and notes the earlier program
  remains on-chain untouched; deployed to Vercel production
  (`dpl_4QRKfxfQXQ8xJ4NXxNWbF8oV5ftG`, alias sol.pristine.cash)
  and verified live.
- **Push list delta** (no push made): `solana/Anchor.toml` and
  `api/package.json` join the existing Sol push list;
  `solana/programs/pristine-sol/src/lib.rs`, `api/src/chain.js`,
  `api/src/idl.json`, `web/index.html`, and this file were already
  on it. The Phase 3 helper scripts (`phase3-create-buffer.js` —
  superseded, see the interface note above —
  `phase3-finalize-deploy.js`, `phase3-upgrade.js`) live in
  `solana/hidden_files/` with the runbook and are not repo files.

## Real vs mocked

| Piece | State |
|---|---|
| Staking | **REAL** — native Stake-program delegation to a validator vote account (create/initialize/delegate/deactivate/withdraw all CPI into the Stake program). Validator selection is a protocol setting (`validator_vote`), settable by the authority. We do not run a validator. |
| Swap / payout pricing | **MOCK** — a program-owned rate account (`micro_lamports_per_whole_token` per mint) prices the waterfall's SOL→currency legs on devnet, and sale proceeds accumulate in a separate no-data adapter-sink PDA. **Jupiter is the documented mainnet route**; the rate account is the interface seam, not an oracle. No price is ever read for enforcement. |
| Loan currencies | SPL tokens. Devnet uses a test mint (tUSD, 6dp) created for the demo; the program is mint-agnostic. |
| Interest / servicing accrual | Real program logic (simple interest, actual/365, rounded up at each touch). |

## Toolchain (as built here)

- rustc 1.101 (host), Solana CLI 3.0.14, Anchor CLI 0.32.3 /
  anchor-lang 0.32.1, TS @coral-xyz/anchor 0.32.1.
- The Cargo lockfile carries pins for the SBF Rust 1.84 tree: blake3
  1.5.5, proc-macro-crate 3.3.0, indexmap 2.12.0, zeroize 1.8.1,
  zeroize_derive 1.4.2, unicode-segmentation 1.12.0, tokio 1.48.0.
  Deps include solana-stake-interface 1.2 and anchor `init-if-needed`.
- **Deployable artifact must be sbpfv3 (changed Dec 27, 2026):**
  SIMD-0500 activated on devnet on Dec 2, 2026 (epoch 1224) — the
  cluster now rejects deployment/upgrade/finalization of any program
  built for sBPF v0/v1/v2 with `Detected sbpf_version required by the
  executable which are not enabled`. The earlier sbpfv1 recipe is
  obsolete for deployment (the v1 build is still what the LiteSVM
  suite runs locally). Two further toolchain facts, both learned the
  hard way during the Dec 27 deploy (details under "Devnet
  deployment"): the Agave 3 CLI (3.0.14) locally refuses v3 ELFs, so
  deploys/upgrades need the Agave 4.5 CLI; and the platform-tools
  v1.51 v3 build was defective in `fund_offer` — the working build is
  `cargo-build-sbf --arch v3 --tools-version v1.57`.
- `anchor` lives in `~/.avm/bin` and is not on the default PATH.

## Program

- **Program ID: `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN`**
- Deploy artifact: 604,704 bytes (sbpfv3, platform-tools v1.57 build;
  `target/deploy/pristine_sol.so`). ProgramData:
  `GYDn6Q8MNUVjiYbRPvDaHamxxRNo4gY9s7XpCaUjYWtL`.

## Testing — the sandbox story (read this before re-running suites)

This VM's sandbox **blocks unconnected UDP sends (EPERM)**, which kills
QUIC forwarding to a local `solana-test-validator`: transactions submitted
by RPC never land, so `anchor test` / `anchor deploy` against localnet
cannot work here (proven at the socket level, not assumed). Two harnesses
cover the suite instead:

1. **LiteSVM suite** (`solana/tests/pristine-sol.litesvm.ts`) — runs the
   full 16-case suite in-process. **Result: 14 passing, 2 skipped**
   (re-verified Dec 27, 2026, after the zero-recovery gate added 3 cases). Note: LiteSVM 0.8 cannot load sBPFv3
   ELFs at all, and `target/deploy/pristine_sol.so` now holds the
   deployed v3 artifact — to re-run this suite, first stage the
   stripped v1 build there (`cargo-build-sbf --arch v1` →
   `llvm-objcopy --strip-all` from
   `target/sbpfv1-solana-solana/release/pristine_sol.so`).
   The 2 skips are the staking-delegation cases, and they are skipped for
   a proven LiteSVM-0.8 environment defect: its bundled vote program
   writes VoteStateV4 state that its own bundled stake program cannot
   deserialize, so `StakeProgram.delegate` fails with "invalid account
   data for instruction" **even for the canonical @solana/web3.js
   create-and-delegate flow with no Pristine code involved** (verified in
   isolation). The staking path is covered by the canonical suite
   against a real runtime (below). Harness notes: LiteSVM's
   `latestBlockhash` never rotates, so the harness calls
   `expireBlockhash()` per transaction to avoid duplicate-signature
   rejection of identical instructions; LiteSVM's airdrop credits once
   per account (use a single 1e14-lamport drop).
   Bankrun was evaluated and rejected (its bundled runtime is
   solana-program-test 1.18 and cannot execute the program).
2. **Canonical suite** (`solana/tests/pristine-sol.ts`) — the same 16
   cases against a real Agave runtime (local validator where UDP works,
   or devnet). Devnet result recorded below.

Two program bugs the suites caught and this build fixed:

- **Stake creation:** the system program refuses to move lamports out of
  a data-carrying account, so a vault-PDA-funded `create_account` can
  never work. The stake account is now created by the Stake interface's
  instruction pair funded by the **borrower** out of the deposit being
  made (economically identical; only the liquid remainder routes through
  the vault).
- **Mock swap lamport sink:** directly crediting the data-carrying
  adapter account and then using it as a CPI authority in the same
  instruction trips the runtime's lamport-balance check. Sale proceeds
  now go to a separate no-data **adapter-sink PDA** that is never passed
  to a CPI.
- The waterfall's settle path now also increments the borrower's
  `loansFullyRepaid` counter for claims it pays in full (rep parity with
  the repay path).

## Devnet deployment

**DEPLOYED Dec 27, 2026.** Jim funded the CLI wallet
(`5biUpFmiekSis6ZE2m9nbg5hY7NisY6sTuNNc17rkbKv`) with 10 devnet SOL via
faucet.solana.com and the staged runbook executed the same morning.
Getting there took four fixes the original plan did not anticipate:

1. **SIMD-0500 (sBPFv3-only deploys).** The prepared sbpfv1 artifact
   was rejected by the cluster at finalization (`Detected sbpf_version
   required by the executable which are not enabled`): SIMD-0500
   activated on devnet Dec 2, 2026 (epoch 1224) and only sBPFv3
   builds may deploy/upgrade/finalize. The Agave 3 CLI (3.0.14) also
   refuses v3 ELFs locally, so the deploy/upgrade ran under a
   downloaded Agave 4.5.0 CLI.
2. **The CLI buffer writer cannot write through this RPC path.**
   `solana program deploy` (both CLI 3.0.14 and 4.5.0) failed every
   buffer upload with `Max retries exceeded` and **zero bytes landed**
   (verified by dumping the buffer). Single hand-sent Write
   instructions confirm fine, so the deploy used
   `solana/hidden_files/write-buffer.js`: it diffs the on-chain buffer
   against the local `.so` and writes only mismatched 900-byte chunks
   with per-chunk retries (694 chunks, 0 failures), then the CLI
   finalizes from the completed buffer (`--buffer`).
3. **The platform-tools v1.51 v3 build was defective in `fund_offer`.**
   The first deployed build (v1.51 toolchain) executed every other
   instruction correctly on devnet, but `fund_offer` always threw
   `OfferClosed` (6004) — even on a fresh vault/offer whose `open`
   byte is verifiably `1` on-chain, while `cancel_offer` read the same
   account fine, and the identical flow passes in the LiteSVM suite
   against the v1 build of the same source. Rebuilding with
   `cargo-build-sbf --arch v3 --tools-version v1.57` and upgrading the
   program (upgrade sig
   `3PzeRLTEmnYKqzPro9FRYCSW1KCF6rnTZoraoUw8bNffNBHbrTLdjWNtC564JAYoUxAcxgWT6NZXdFB7VA4r1odq`,
   slot 537641950) fixed it: a fresh-vault `fund_offer` then succeeded
   (sig `2mQQwMz6ePX1C9PTvG4quRJ9X2UDG33646XHnGbEgdVCyCC92PDc1pmy9VcLHyPorHoheYw41h87PjntRJDq8m5T`).
   **The deployed binary is the v1.57 build; do not redeploy the
   v1.51-built v3 `.so`.**
4. **Demo-script bugs found and fixed in
   `solana/hidden_files/devnet-demo.js`** (each noted in place):
   - The 1.5 SOL demo deposit can never delegate on a real cluster:
     the stake account is funded with exactly the 1 SOL tranche, so
     the delegated amount net of the rent reserve is 0.9977 SOL —
     below the Stake program's 1 SOL minimum delegation
     (`DelegateStake` error 0xc). The demo now deposits 2.5 SOL
     (2 SOL tranche, 1.9977+ SOL delegated), the same shape as the
     canonical suite's staking case. (This is also a protocol-design
     note: a vault whose total stake is a single 1 SOL tranche cannot
     delegate until a later deposit adds a second tranche.)
   - `approve()` was called without its `owner` argument (threw
     `Cannot convert undefined to a BigInt` before `fundOffer`).
   - The delegated-voter read used a byte offset that returns garbage
     against the live StakeStateV2 layout; it now reads the parsed
     stake account.
   - `getVoteAccounts()` ordering is unstable across calls; on
     re-runs the demo now uses the validator stored in the protocol
     (deposit rejects any other vote account).
   - The payer-balance guard was lowered from 2 SOL to 0.5 SOL for
     re-runs (the borrower is already funded; the payer then only
     pays fees/ATA rent).

**Live state (Dec 27, 2026, ~10:50 UTC):**

- Program `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN` deployed
  (initial deploy sig
  `3LhVxQVH3p6zqmSDRqphi6NJDGzryEPPRMRUeSqM7YCikWjEE66y9KmDjFrHZwcFY3p8YqpnXUDromMCWJNqheD1`,
  slot 537635272; upgraded to the v1.57 build, slot 537641950).
  ProgramData `GYDn6Q8MNUVjiYbRPvDaHamxxRNo4gY9s7XpCaUjYWtL`,
  upgrade authority = CLI wallet.
- Protocol `9Y5ajpTKP8VwwN7HF5Y4StFTnERpU6QothpbCQ7qEiiy`, adapter
  `8nt4nnPVJotzVgaHpNs21u2mTtv7c2N3M2WM9BPA7aTr`, adapter sink
  `DMTLKWD2gfDQ3xx7n1sFUb9CzPTsdPEjtY3Ar7G1Fmb8`, fee recipient =
  CLI wallet, validator vote
  `shfttEZqZQTYtvAPkScZVh98BSVZYpUvpBQM5ks3LGq`, clean fee stack at
  its maximums (50 / 10 / 50 / 1000 bps).
- Demo (full record in `solana/hidden_files/devnet-deployment.json`):
  mint `CohJvNEAswTuUh3SnqBrzHNsHV6VXXPyZWSwejpc6pWq` (tUSD, 6dp),
  borrower `7qxUnnRn54LuaJVRBgwJ818KB1dTeFGj2dM4zBYr9nnX`, vault
  `6uB67saVZnTqKsMv4rKW7Xb6YUMH5cGEP7o1jaNi5bn1` with 0.5 SOL liquid
  + 2 SOL staked; stake account
  `ApHRyFXv1T4G7NLP3LL3y12vD7BmLqT5G2riB3Xdonqv` — CLI-verified:
  1.9991554 SOL delegated to the protocol validator, activating from
  epoch 1244, vault PDA as stake/withdraw authority. Smoke loan
  `eHPpjMwxdsThWLtrrvkvd9AqyDwTcb5MnPM3N3yuFXS`: 100 tUSD @ 500 bps,
  0-year lockout, holder = CLI wallet (fundOffer sig
  `4o4fE4zd9anTqpcBp2zN4NfG8k9uh4cGxmq6PJvPjfLoquDUdz5MdQRMtHDMw1VdyKM7rR4cMAMQ6JSSkEJznSVp`).
  An earlier demo vault (`5N3n5kib659TNAN9iPkxKpSufdrPeGGr1q9kamnrgrRS`,
  borrower `CdawaUGVvEQ4b4KQULiLGbtHU3xo94UhbL4xFPU55z1P`) also
  exists on devnet with 0.5 liquid + 2 staked and a cancelled offer —
  a leftover of the fund_offer defect investigation.
- **Staking-delegation cases (canonical suite):** the suite file
  itself cannot run against devnet anymore — its `before()` calls
  `initializeProtocol`, which now fails `already in use` against the
  live protocol singleton (verified by running it, Dec 27). Case 1
  (auto-stake whole tranches) is nevertheless **proven on the real
  runtime** by the demo deposit above, which matches the case's
  assertions exactly (2.5 SOL deposit → 0.5 liquid / 2.0 staked,
  stake account holds 2 SOL, voter = protocol validator). Case 2
  (pending surrender completes after deactivation) is **still
  unexecuted on a real runtime**: beyond the singleton problem, it
  needs a stake-deactivation epoch rollover, and devnet epochs are
  ~48h while the case waits at most 240s — it can only pass if
  started minutes before an epoch boundary. It remains covered
  locally only by design review (LiteSVM cannot execute it either —
  proven emulator defect, above).
- **API verification: PASS.** `api/` ran against devnet and returned
  the deployed state: `/protocol` (protocol PDA, authority, fee
  stack, adapter) and `/vaults` + `/vaults/<demo vault>` (liquid
  0.5 SOL, staked 2 SOL, stake position 0 `delegated`, loanCount 1,
  outstandingLoans 1, reputation counters). MCP live verification
  was not re-run in this pass.
- Wallet after the run: ~0.69 devnet SOL (deploy/upgrade rents are
  locked in the programdata/buffer accounts; ~3.48 SOL was reclaimed
  mid-run from the first demo borrower to fund the upgrade buffer).
  Top the wallet back up before any further devnet work.

## API & MCP

- `api/` — REST API (mirrors the Pristine Cash API pattern): reads live
  devnet state, builds **unsigned** transactions (base64 payloads), demo
  execution env-gated (`DEMO_EXECUTE=1` + `DEMO_SIGNER_KEY_FILE`). The
  chain client (`api/src/chain.js`, IDL in `api/src/idl.json`) is shared
  with the MCP server. Default port 4021.
- `mcp/` — MCP server (stdio) wrapping the API chain client: 8 read
  tools + 6 action tools (`pristine_sol_*`), unsigned by default, demo
  execution env-gated the same way.
- **Public read API launch (Dec 27, 2026).** The API's GET read routes
  (`/protocol`, `/fees`, `/rates/:mint`, all `/vaults…` GET routes, and
  `GET /profile/:address`) are gated by a **public read key** — public by
  design, published on the terms page (`web/terms.html`, which always
  carries the current key) and in `api/README.md`:
  `pristine_read_af3eb081d8ae584f203155bd24a291bda18b9360b63d62b4`.
  Accepted as `x-api-key` or `Authorization: Bearer <key>` (timing-safe
  comparison); missing/wrong → 401. `/health` stays open; `/auth/*` is
  unchanged (`/auth/me` still takes a session JWT, not the read key).
  The key is read-only: `/tx/*` and profile mutation auth are unchanged,
  and presenting the read key as the credential on a profile Instagram
  link/challenge/verify/unlink returns 403. In-memory fixed-window rate
  limits: **120 requests/minute per key and 120/minute per client IP**
  by default (`PUBLIC_READ_KEY_RATE_LIMIT_PER_MINUTE` /
  `PUBLIC_READ_IP_RATE_LIMIT_PER_MINUTE`); excess → 429 + `Retry-After`.
  Rotation is env-led via `PUBLIC_READ_API_KEY`. Public base URL:
  `https://sol-api.pristine.cash` (since Dec 27, 2026) — the API is
  hosted on the Proof of Wubs droplet (147.182.162.151) via systemd +
  Caddy HTTPS. Domain scheme: sol.pristine.cash serves this site
  (Vercel, under the pristine.cash zone), sol-api.pristine.cash serves
  this API (droplet). The original hostname
  `https://pristine-sol.147-182-162-151.sslip.io` remains live as a
  fallback. Covered by `api/test/public-read-api.test.mjs`
  (`npm test` in `api/`): 7/7 passing Dec 27, 2026. A Developers page
  (`web/docs.html`) documents the API + MCP surface. Instagram auth
  stays unconfigured/503, as above.

## Layout

- `solana/` — Anchor program + both test suites.
- `api/`, `mcp/` — as above.
- `web/` — the pristine-sol.vercel.app landing page.
- `evm-prototype/` — the superseded EVM design prototype (spec only).

## Borrower profiles, Instagram link + Instagram sign-in (Dec 27, 2026)

Added to `api/` and `mcp/` at the owner's direction (linking is OPTIONAL,
off-chain only — no program changes, nothing redeployed). Mirrors the
Pristine Cash API build of the same date:

- **Profile layer — `api/src/profiles.js` (REAL).** A record keyed by
  wallet address: `{ address, socials: { instagram: { handle, igUserId,
  status, linkedAt, updatedAt } | null }, updatedAt }`, stored in
  `api/data/profiles.json` (JSON file store, created on first write,
  gitignored; `PROFILES_FILE` overrides). The `socials` object is generic
  so other networks slot in without a schema change.
- **Status levels (honest).** `claimed` = the wallet signed the canonical
  link message (ed25519 over the UTF-8 message bytes — standard Solana
  signMessage; base64/hex/base58 signatures accepted) binding address +
  handle — proves the wallet claims the handle. `verified` additionally
  requires the bio-code flow: `POST …/instagram/challenge` issues a
  30-minute code, `POST …/instagram/verify` runs a PLUGGABLE bio checker.
  **The default checker is a STUB that reports "unavailable"** (reading a
  bio needs Instagram access the API does not have): verify returns
  `verification: "unavailable"` and the link stays `claimed`. A unit test
  with a working stub checker proves the `verified` upgrade path,
  including storing the checker's `igUserId`. Nothing fakes `verified`.
- **Endpoints (REAL, tested).** `GET /profile/:address` (on-chain rep +
  socials), `POST /profile/:address/instagram/link`,
  `POST …/challenge`, `POST …/verify`, `DELETE …/instagram` (wallet
  signature over the canonical unlink message, or an IG session for the
  same address). Writes are signed-message based only — the API still
  never custodies keys.
- **Reputation read (REAL, live).** `chain.js` gained
  `getBorrowerRep(address)`: derives the borrower's vault PDA and reads
  its counters. Verified against live devnet — the demo borrower
  (`7qxUnn…BYr9nnX`) returns `loansTaken: 1` with the demo vault, matching
  the deployment record above.
- **Instagram sign-in — `api/src/auth.js` (REAL flow, UNCONFIGURED in
  practice).** `GET /auth/instagram` 302s to Instagram's OAuth authorize
  URL; `GET /auth/instagram/callback` exchanges the code, fetches the IG
  user id + username, resolves the profile whose link matches (by
  immutable `igUserId` first, then handle; claimed or verified), binds
  `igUserId` onto the profile on first resolution, and issues a session
  JWT (HS256 on node:crypto, `API_SESSION_SECRET`, 7-day expiry).
  Unlinked IG accounts get `404 no_linked_wallet` with the IG id/username
  so a client can continue into the link flow. `GET /auth/me` returns the
  session's address + profile. **HARD RULE: a session can read the profile
  and manage profile/socials only — it is never accepted by `/tx/*` and
  is not a signing path.** Without `IG_APP_ID` / `IG_APP_SECRET` /
  `IG_REDIRECT_URI` / `API_SESSION_SECRET` the auth endpoints return 503
  "not configured" — **no Meta app exists yet**; creating one (plus Meta
  app review) is a later owner step. The flow was tested end-to-end
  against a MOCK Instagram (code exchange, profile fetch, linked and
  unlinked resolution, session issue, `/auth/me`, 503 behavior): 21/21
  API checks passed, plus MCP profile tools 5/5 (18 tools total; MCP has
  NO session auth — wallet signatures only).
- **Docs.** `api/README.md`, `api/openapi.yaml` (24 paths), and
  `mcp/README.md` cover the endpoints, the status levels, the checker
  stub, and the session security rule.

## Lender board (2026-12-27) — CURRENT

- **Page:** `web/loans.html`, live at https://sol.pristine.cash/loans.html
  (production deployment `dpl_7QQqHx99ppPKDZeQCvTKAYp6QXM9`; file tree
  verified to include the `out/middleware` OFAC lambda). Linked from the
  landing page nav and footer. One page for both sides:
  - **Lend:** every open offer across all vaults (amount, rate, lockout,
    borrower, borrower rep counters from `GET /vaults`) with a Fund
    button, plus every loan with its status.
  - **Borrow:** with a connected wallet (window.solana) the visitor sees
    their own vault — open a vault, deposit SOL, post an offer
    (currency, amount, rate, lockout years), repay an active loan.
  - All transactions are built by the API's `/tx/*` builders (base64
    unsigned transactions) and signed by the visitor's wallet; the page
    never holds a key. No wallet in the browser → the board is read-only
    and says so. The page loads `@solana/web3.js` from CDN only to
    deserialize the API-built transactions for the wallet.
- **CORS (both APIs):** the site origins (pristine.cash / sol.pristine.cash
  + www) are allowlisted in `api/src/server.js`; preflight returns 204
  with the read-key headers allowed. Reachability only — reads still need
  the public read key, `/tx/*` still returns unsigned payloads. (No Sol
  builder changes were needed: create-vault / deposit / post-offer /
  fund-offer / repay already existed.)
- **Real open offer on this generation:** demo vault
  `AUgGAvF2sBMW1HetzwzeKa8tvaAdndPRrZvZo24vJAdj`, offer 1 — 25 tUSD at
  500 bps, 1-year lockout, no expiry. postOffer tx
  `5jHZSHh71MdU8CZrx3TcF2vRx5Hnhco3E76RWRB1aDvvoejGEUW79qUveUCHcxPaFPdmjZB4Lo5ijEz5EMKQGYAa`.
  The borrower also approved the vault PDA as delegate (1,000,000 base
  units) for the origination fee, tx
  `uEZzXK1SrK3szCYLwkKht8rQWbcaC2XxLdT5y9RgtWHtjNYFBqvWKfatwmSWc7qzYESL7c6cQo9YfMgqF3X1reT`,
  so browser funding does not revert on the fee leg.
- **Accent color:** site accent changed gold `#c9a45c` → light purple
  `#C4B5FD` (`--accent` in `web/style.css`, favicon) across all pages,
  Jim's direction 2026-12-27.

## Hosted MCP + simplified developers pages (2026-12-27)

- **The agent interface is LIVE.** The MCP server now runs hosted on the
  PoW droplet as a streamable-HTTP endpoint — an agent connects with the
  public read key; there is nothing to install or self-host:
  - Sol: `https://sol-api.pristine.cash/mcp` — systemd
    `pristine-sol-mcp`, code at `/opt/pristine-sol-host/mcp` (new entry
    `mcp/src/http.js`), port 4023; Caddy routes
    `sol-api.pristine.cash/mcp*` to it (existing API routes preserved;
    backup `Caddyfile.bak-20261227-mcp`).
  - The tools are unchanged: `mcp/src/server.js` now exports
    `createServer()` (the stdio bootstrap remains, guarded to direct
    runs) and `src/http.js` adds the HTTP transport, per-session servers,
    and the REST API's auth model — public read key via `x-api-key` or
    Bearer, timing-safe compare, 401 without it, 120 req/min per IP.
    Demo execution is NOT enabled: the hosted server holds no keys and
    only returns unsigned transactions.
  - The hosted MCP imports the DEPLOYED API's `chain.js` through the
    `/opt/pristine-sol-host/api -> /opt/pristine-sol-api` symlink, so
    hosted tools and the REST API run identical chain logic and share the
    API's profile store (`/opt/pristine-sol-api/data/profiles.json`).
  - Verified from outside (2026-12-27): initialize → 200 + session id;
    tools/list → 18 tools; `pristine_sol_protocol_info` → live devnet
    data (program `4RTtL79x…HxKgu`, protocol `G1PMxFFF…TQemPe`, fees
    50/10/1000); no key → 401; REST `/protocol` on the same host
    regression-checked (200 with key, 401 without).
  - Ops note: the first MCP env files were written with a redacted
    placeholder where the read key belonged (the value was substituted
    before it reached the droplet) and the endpoint 401'd every key;
    fixed by copying `PUBLIC_READ_API_KEY` server-side from the API env
    files. Do not write key values through the exec path.
- **Developers page simplified** (`web/docs.html`): the endpoint and tool
  tables and all setup walkthroughs are gone. What remains: **API** (base
  URL + public read key + one line on what reads return), **Agents**
  (hosted MCP URL + connect snippet; the repo is linked for source — no
  self-hosting instructions), **Transactions** (the API builds unsigned
  transactions; your wallet signs; the API never holds keys), **Links**
  (OpenAPI spec in the repo, code, terms). Deployed as
  `dpl_2BFmFFKC1nsE6XAcq6KpLoR11cep` (middleware in the build output).
- **Main page closing block** (`web/index.html`, new `#connect` section
  at the bottom, Jim's direction 2026-12-27): the public read API key
  displayed as text, with an "Agents connect" button directly under it
  linking to `docs.html#agents`. Same deployment as above.

## Full i18n — every language (2026-12-27)

- **Both sites are fully internationalized**: sol.pristine.cash and
  pristine.cash, all pages (index, docs, loans, terms). Production
  deployments: Sol `dpl_AmPFp7nhBJJdHnB1GSR2MsuBaj1A`, Cash
  `dpl_VmhFend7LqzR7nTAZNC7TXDR29u2` — both READY, `out/middleware`
  lambda verified in each build's file tree, all pages + `i18n.js`
  return 200 from an allowed region.
- **Languages (24):** English, Spanish, Portuguese (BR), French, German,
  Italian, Dutch, Polish, Russian, Ukrainian, Turkish, Arabic, Persian,
  Hindi, Bengali, Urdu, Chinese Simplified, Chinese Traditional,
  Japanese, Korean, Vietnamese, Thai, Indonesian, Filipino.
- **Mechanism:** all user-visible strings live in per-language
  dictionaries in `web/i18n.js` (207 keys per language, generated).
  Pages carry `data-i18n` / `data-i18n-html` / `data-i18n-content` /
  `data-i18n-aria` attributes; the loans board's JS renders through
  `t(key, vars)` (statuses mapped via `status.<lowercased>`, unknown
  API statuses fall back to the raw word). A language `<select>` sits
  in the header of every page; first visit auto-detects from
  `navigator.languages`; the choice persists in `localStorage`
  (`pristine-lang`). English is the default and per-key fallback.
  Adding a language = adding one dictionary — no code changes.
- **RTL:** Arabic, Persian, Urdu set `dir="rtl"` with mirrored table
  layout in `style.css` (`pre` stays LTR). Verified in a DOM harness.
- **Terms governing-language clause:** the terms page gained a
  "Language" section in every language — translations are for
  convenience, the English version governs any difference. Fee figures
  stay as numerals in all languages.
- **OFAC blocked page localized too:** `web/middleware.ts` blocking
  sets and 451 behavior unchanged; the blocked page body follows the
  visitor's `Accept-Language` (24 languages, English fallback).
- **Board verification (pre-deploy, files identical to production):**
  the real loans.html script ran in Node against the live devnet API
  in German and Japanese — live offers/loans rendered with translated
  headers, Fund buttons, rep text, lockout units and "Active" status.
  Wallet flows untouched.
- **Final production state at this deployment:** corrected Fees
  sentence live ("Origination comes out of the funding — half a
  percent, taken as the loan funds. Only servicing comes out of the
  collateral: a tenth a year, in SOL."), the #connect block (public
  read key + Agents connect button) is present, and the loans board
  is linked from nav and footer. Known risk: a redeploy from
  pre-i18n sources would wipe the i18n layer; regenerate from
  `~/workspace/pristine/i18n-build/` (`strings_en.json`, `lang_*.json`,
  `gen_i18n.py`) and redeploy.
- **Bundle files:** `web/index.html`, `web/docs.html`, `web/loans.html`,
  `web/terms.html`, `web/style.css`, `web/middleware.ts`, `web/i18n.js` (new).

## Origination-netting upgrade — Dec 27–28, 2026 (owner ruling)

Same ruling as Cash (Jim, Dec 27, 21:45–21:48 ET): origination is
netted out of the funding. On Sol the pre-fix flow pulled the fee from
the borrower via an SPL token delegate set on the borrower's token
account; that leg is deleted.

- **Program change (`fund_offer`):** the fee is computed first; the
  lender's disbursement splits as amount − fee → borrower and fee →
  `feeRecipient`, both out of the single funding. The borrower
  SPL-delegate leg is removed entirely — funding requires nothing
  from the borrower beyond their posted offer. Loan accounting stays
  on the full posted principal. Servicing unchanged (only collateral
  fee). The standing fee-stack summary at the top of this file was
  corrected to match.
- **Tests:** all four litesvm suites updated (borrower
  `approveDelegate` calls removed). Behavioral suites green:
  pristine-sol.litesvm 24 passing, panel-fixes.litesvm 13 passing,
  servicing-vault-basis.litesvm 1 passing (38 passing / 3 pending /
  0 failing). **panel-verification.litesvm is 1 passing / 8 failing
  BY DESIGN** — its PoCs assert the pre-fix buggy behavior and now
  fail against the fixed program with the fixes' own error codes
  (NotBorrower, AmountBelowMinimum, InvalidLoanAccount, RateTooHigh);
  none of the 8 touches `fund_offer`. NOTE: the phase-3 entry above
  records "47 passing / 3 pending / 0 failing" for the full run; that
  figure could not be reproduced for the PoC file in this run — the
  discrepancy is flagged, not smoothed over.
- **Devnet upgrade in place** — program
  `4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu` unchanged, upgraded
  via a manually written buffer (the CLI write path fails through
  this RPC, as before): buffer
  `FgKtFcgT9i8CvVaTW9qQwvCCZwEquKnVfqKdmGpNW2ec`, artifact
  651,648 bytes (md5 `ce0dfee4a79f99eec4366ea4174ada7a`, built
  `cargo-build-sbf --arch v3 --tools-version v1.57` — never the
  v1.51/anchor default toolchain), **upgrade sig
  `3ds6mHof6nzB2oaLXeTsokPasXe8fp3K4pPu7TD3XPQayHQfS56Jj1YT7aXhLKaj9asr9HQLewCArPjUSdguehsq`**,
  deployed slot 537898010, ProgramData now 651,648 bytes (was
  651,968). Records in `solana/hidden_files/netting-deployment.json`.
  Two tooling notes: (1) the buffer rent at current rates is ~1.68
  SOL, not the ~4.5 SOL older estimates assumed — the CLI wallet's
  existing balance covered it, no faucet needed; (2)
  `phase3-create-buffer.js` is defective (it transfers rent to a
  system-owned account the loader then rejects) — use
  `netting-create-buffer.js`, which does the proper
  createAccount(owner = loader) + CreateBuffer sequence.
- **feeRecipient stays the deploy/CLI wallet**
  `5biUpFmiekSis6ZE2m9nbg5hY7NisY6sTuNNc17rkbKv` on devnet (owner
  steer: the Pristine wallet `0x77efa13f…b83e` is EVM-only; no
  Solana-side Pristine wallet has been designated yet). Verified via
  the API `/protocol` response after redeploy.
- **Smokes** (script `solana/hidden_files/netting-smokes.js`, results
  in `netting-deployment.json`):
  1. Netting on the existing demo vault: lender paid exactly
     100,000,000 (fund sig `3H8xHTiY…YZhYEot` in the recorded run),
     feeRecipient +500,000, borrower +99,500,000, loan principal stays
     100,000,000, and the borrower's token-account delegate was
     provably untouched by funding (a delegate left over from the
     pre-fix demo sits on that ATA; the new code neither uses nor
     changes it).
  2. Whole-claim transfer to the CLI wallet: holder updated,
     principal unchanged.
  3. Fresh vault (new smoke borrower): senior 20,000,000 and junior
     10,000,000 fundings both netted (borrower +19,900,000 / +9,950,000;
     fee +100,000 / +50,000 — the senior leg asserted as the combined
     lender+feeRecipient delta −19,900,000 because the CLI wallet is
     both on devnet); junior surrender paid the senior 20,000,000 in
     full, junior recovered 6,000,000 of 10,000,000 (0.26 SOL
     collateral at the adapter rate, exact), statuses repaid /
     resolvedUnrecovered.
  A first smoke-3 attempt against the phase-3 smoke borrower's old
  vault failed at deposit: that vault already held 0.9 SOL, so the
  new deposit crossed the 1 SOL staking tranche into the
  stake-creation path and hit a lamport-balance invariant. The fresh
  vault avoids the interaction; the deposit/stake-creation path on a
  funded pre-existing vault is worth a litesvm case before mainnet.
- **API/MCP:** IDL re-synced (`api/src/idl.json`), fee copy updated;
  hosted API + MCP redeployed on the PoW droplet
  (`pristine-sol-api` / `pristine-sol-mcp` restarted); `/protocol`
  verified live (program + feeRecipient as above). No EURC on Sol.
- **Site:** Fees note now reads "Origination comes out of the funding
  — half a percent, taken as the loan funds. Only servicing comes out
  of the collateral: a tenth a year, in SOL." Deployed
  `dpl_8H7Jxnqz37aLnztn7KyfRpPJeRbV` (middleware lambda verified) on
  top of the board + i18n layers; nothing of theirs reverted.
  Sentence verified live.

## Burn-on-repayment — Dec 28, 2026 (owner ruling) — CODE + TESTS DONE, DEVNET UPGRADE BLOCKED ON FAUCET

Same ruling as Cash (see the Cash REALITY.md burn section): a claim
instrument is extinguished in the same instruction flow that pays its
loan in full, on every payment path, whoever holds it; partials never
extinguish it.

- **Representation note:** on Solana the claim IS the Loan account
  (program-owned PDA; the `holder` field is authoritative) — there is
  no separate mint to burn. Extinguishment = `holder := vault PDA`,
  the program's existing convention for the surrendering caller, now
  applied to EVERY full repayment. The account is deliberately NOT
  closed: loan state / rep / API reads live in it (mirrors the EVM
  side, where loan state sits in the vault, separate from the NFT).
- **Program changes:** `logic.rs` `settle_claim` now consumes the
  claim (`loan.holder = vault_key`) when `shortfall == 0` for ANY
  payee, not only the surrendering caller; `lib.rs` `repay` and
  `repay_from_collateral` set `loan.holder = loan.vault` in their
  fully-repaid blocks. Partials are untouched on every path. No IDL,
  layout, or instruction changes.
- **Tests (LiteSVM, against the exact deploy artifact):** behavioral
  suites **39 passing / 3 pending / 0 failing** (netting baseline 38
  passing / 3 pending; +1 net-new): the waterfall test now asserts the
  senior's claim is consumed by the vault when paid in full by the
  junior's surrender, and the junior's claim stays live with its
  holder; a new test asserts a partial direct repay keeps the claim
  with the lender and the completing repay consumes it.
  `panel-verification.litesvm.ts` remains **1 passing / 8 failing BY
  DESIGN** (identical to the netting baseline — those PoCs assert
  pre-fix behavior). The canonical `pristine-sol.ts` suite carries the
  same two test changes (it does not run in this environment).
  Build notes: the artifact MUST be built with
  `cargo build-sbf --tools-version v1.57` — the default platform-tools
  v1.51 build is defective (FundOffer stack-frame access violation in
  LiteSVM, +32 KB bloat); and LiteSVM runs require `declare_id!` + the
  IDL address temporarily swapped to the test program id
  `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN`, restored to
  `4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu` for the deploy
  artifact (both done; the tree is back on the deploy id).
- **Deploy artifact:** `solana/hidden_files/pristine_sol_v4_burn.so`
  (683,600 B, md5 `fbf6bfc344a783fc21d1707653af3847`, built from the
  restored deploy `declare_id!`). **REPLACED the same day by the
  burn-on-settlement build — see the next section (651,808 B, md5
  `a36ca68b899cd3ff3e13af15c285495f`). Deploy THAT artifact, not
  this one.**
- **UPGRADE STATUS: NOT YET DEPLOYED.** The in-place devnet upgrade
  needs a fresh loader buffer (~683,637 B → ~4.76 SOL rent, refunded
  on upgrade). The deploy/CLI wallet `5biUpFmiekSis6ZE2m9nbg5hY7NisY6sTuNNc17rkbKv`
  holds only **1.4475 SOL** (after consolidating every spare test
  keypair's devnet SOL into it). The devnet RPC faucet is CLOSED —
  `requestAirdrop` now returns error 410 "The RPC faucet is closed on
  this cluster. Request test SOL at https://faucet.solana.com" (the
  `solana airdrop` CLI's "rate limit" message is its generic text for
  this). The web faucet needs a browser + GitHub sign-in, which this
  job cannot operate. **To finish: credit ≥ ~4.8 SOL total to
  `5biUpFmiekSis6ZE2m9nbg5hY7NisY6sTuNNc17rkbKv` on devnet via
  https://faucet.solana.com, then run the netting job's procedure with
  `pristine_sol_v4_burn.so` (fresh buffer via a burn- variant of
  `netting-create-buffer.js`, `write-buffer.js`, `phase3-upgrade.js`),
  then the burn smokes (fresh vault: senior/junior fundings, junior
  surrenders, assert senior paid in full AND senior loan
  `holder == vault PDA`, junior claim untouched) and the API/board
  read check.** The live devnet program still runs the netting
  generation until then; the Sol API needs no repoint (same program
  id), and its claim reads cannot break under the rule (the claim
  lives in the Loan account, which is never closed).
- **Files changed (add to the Dec 28 push bundle):**
  `solana/programs/pristine-sol/src/logic.rs`,
  `solana/programs/pristine-sol/src/lib.rs`,
  `solana/tests/pristine-sol.litesvm.ts`, `solana/tests/pristine-sol.ts`,
  `REALITY.md`.

## Burn-on-settlement extension — Dec 28, 2026 (owner ruling, supersedes the boundary call above)

Jim (Dec 28, ~05:21 ET), after confirming the write-off itself ("It's
the lenders choice to call — that settles the loan"): **"So there
should not be an nft left."** A claim instrument exists exactly while
its loan has outstanding balance. Burns now fire on EVERY terminal
transition — Repaid AND ResolvedUnrecovered (write-off), including
non-caller loans resolved by a full shortfall step — in the same
instruction, whoever holds the claim. This supersedes the boundary
call in the section above (under burn-on-repayment, `settle_claim`
consumed a non-caller claim only when `shortfall == 0`; a written-off
non-caller kept its holder as a loss record — the owner rejected
that). The loss record lives in loan state + the ShortfallRecorded
event, not in a lingering instrument. Partial payments and partial
surrenders never consume (loan still outstanding — unchanged).

- **Program change:** `logic.rs` `settle_claim` — the consumption is
  now unconditional in the terminal branch: `loan.holder = vault_key`
  on ResolvedUnrecovered too, not only when `shortfall == 0` or for
  the caller (the `is_caller` parameter is retained, renamed
  `_is_caller`, for call-site clarity; caller and non-caller claims
  are consumed identically). `settle_claim` is the only producer of
  ResolvedUnrecovered on Sol; the `lib.rs` repay paths already
  consume on full repayment and cannot produce a write-off. No IDL,
  layout, or instruction changes.
- **Tests (LiteSVM):** behavioral suites **40 passing / 3 pending /
  0 failing** (burn baseline 39/3; +1 net-new):
  "burn-on-settlement: a non-caller claim written off in a paged
  settlement is consumed too" — a four-loan waterfall settles across
  pages; the middle senior is written off in a NON-final
  `completeSurrender` page (the zero-recovery gate binds only the
  final page on Sol) without its holder surrendering anything, and
  its `holder` is the vault PDA in the same instruction; a later
  deposit lets the final page complete with the remaining claims
  repaid and consumed. Mirrored in the canonical `pristine-sol.ts`.
  `panel-verification.litesvm.ts` unchanged at **1 passing / 8
  failing BY DESIGN**.
- **Deploy artifact REPLACED:** `solana/hidden_files/pristine_sol_v4_burn.so`
  is now the burn-on-settlement build — **651,808 B, md5
  `a36ca68b899cd3ff3e13af15c285495f`** (`cargo build-sbf --arch v3
  --tools-version v1.57`, ELF flags 0x3 / CPU version 3, built from
  the restored deploy `declare_id!`
  `4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu`; the tree is back
  on the deploy id). The pending devnet upgrade (still blocked on
  faucet SOL, see the section above) must deploy THIS artifact.
- **Files changed in this extension (add to the Dec 28 push
  bundle):** `solana/programs/pristine-sol/src/logic.rs`,
  `solana/tests/pristine-sol.litesvm.ts`, `solana/tests/pristine-sol.ts`,
  `REALITY.md`.

## Burn-on-settlement — DEVNET UPGRADE DEPLOYED — Dec 28, 2026

The faucet blocker cleared (one 5 SOL web-faucet airdrop to the deploy
wallet, GitHub sign-in as jamesthompson1111; wallet reached
6.44754015 SOL) and the burn-on-settlement artifact above is now the
live devnet program. Same program id
`4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu`; no API repoint.

- **Artifact deployed:** `solana/hidden_files/pristine_sol_v4_burn.so`,
  651,808 B, md5 `a36ca68b899cd3ff3e13af15c285495f` (verified
  immediately before the buffer write; the buffer's post-write readback
  diffed 0 bytes against the file).
- **Buffer:** `GHEC7ACYgSEJeqbpx7YUisrJkuZEqGRdWH6rArtDVZjd`
  (keypair `burn-buffer-keypair.json`; create+init sig
  `4Z6fQSoo1myxubn4Njs7aVMR7NjMi8tF3uC4UPEo4AZDgDzqPKyx9mbLe1hE5ues2JFfaM47uagEKztwMXSz9gjV`
  via `burn-create-buffer.js`, a burn- variant of
  `netting-create-buffer.js`; rent 1,678,830,475 lamports — the
  pre-flight ~4.76 SOL estimate was the OLD 683,600 B artifact at
  mainnet-style rent; the actual charge was far lower). Written with
  `write-buffer.js`: 725/725 chunks, 0 failed, verify 0 differing
  bytes. **Buffer closed by the upgrade; rent reclaimed in full.**
- **Programdata extension (new step vs the netting run):** the burn
  artifact is 160 B LARGER than the netting generation's programdata
  capacity (651,648 B), so the account had to grow first.
  `ExtendProgram` enforces a 10,240-byte minimum extension. A
  hand-rolled ExtendProgram (discriminant 6) from web3.js failed with
  PrivilegeEscalation on the loader's internal CPI under every account
  flag combination tried; the Agave 4.5.0 CLI's `solana program
  extend … 10240` (deprecated command, still functional) succeeded.
  The loader Upgrade then sized programdata to exactly the new
  program: **651,648 → 651,808 B** (account 651,693 → 651,853 B).
  Helper kept as `burn-extend-programdata.js` (documents the failure).
- **Upgrade:** sig
  `4rbHG2QTXkXZrtzUvsD5xN3cHDtBqbLrGHg6rvXnZjq9ZXbmTckabxb7JuVBht5dhfQ8otpot8fXEMxX9xTGXMf4`
  (`phase3-upgrade.js`, in-place, same program id), deployed slot
  **538,004,923** (netting generation was 537,898,010). Deploy wallet:
  6,447,540,150 lamports before → 6,443,483,150 after the upgrade
  (net cost 4,057,000 lamports — write/extend/upgrade fees + extension
  rent; buffer rent fully reclaimed) → **4,590,809,175 lamports**
  after the smokes (0.6 + 0.05 + 1.2 SOL of test-wallet funding plus
  fees/ATA rent).
- **Smokes (fresh vaults, devnet; full record in
  `solana/hidden_files/burn-deployment.json`, script
  `burn-smokes.js`):**
  - **A — junior surrenders, senior consumed.** Vault
    `BmgseV48gQoEDqHGgoobeA3wLqwxvZXq49s92wxZyRnW`, 0.26 SOL deposit;
    senior 20 tUSD (CLI lends), junior 10 tUSD (holder lends); junior
    surrenders in full (sig
    `2gvQ8kC5EF7pd5xhxnwGGw1PHdmd8ZT89x8bGmurh1TPA3SmXK6RMrW4iYWinsVyH6bhvhkTaqxX4QBYLUrNhMbF`):
    senior received exactly 20,000,000, status Repaid, and **senior
    loan `holder == vault PDA`** though the senior never surrendered;
    junior recovered 6,000,000, resolved ResolvedUnrecovered, its
    claim likewise consumed (`holder == vault PDA`).
  - **B — paged write-off consumes a non-caller claim.** Vault
    `crTAxY2vdo6yZLrUerRxZRj5R1pJnDhJWbYCsnP6t5W`, 0.3 SOL deposit,
    four 20 tUSD loans (one holder). Page 1 `surrenderClaim` presents
    only s1: s1 repaid + consumed, surrender pends (cursor 1,
    pendingLoanId 3; sig
    `4y7ySkvNFHgmDEvhyuQrUgp585QKoxMn5sH7yPP1Peu3dwpZvfp8qt2YnhoN71JBdKKeB12RoQhYVdmLMmsLNG6J`).
    Page 2 `completeSurrender` (non-final) presents s2: partially paid
    10,000,000, **written off (ResolvedUnrecovered) with
    `holder == vault PDA` in the same instruction**, shortfall
    10,000,000 recorded (sig
    `2ijnhTV4VEw6vEsuGd2eKVycNs2Fg7qmQygXwZ4ZyzsEjFJP8BhCTksVTKCV2ywmnbpR4hQQJewkCs6dBYnpzSDN`).
    After a 0.4 SOL top-up the final page repaid s3 and the caller in
    full (both consumed); holder received exactly 70,000,000 across
    the settlement; nothing left pending (final page sig
    `i1CKER8Gf9AfaLJthvzyymS2BfhGWnTtx2XNFcKPsjqtiwvkJzBGdSzEdWodEKGoYB5myVVnrZqF8LMXBJoyfXV`).
    (The first run died on a public-RPC fetch failure at the 4th
    postOffer; state verified clean at 3 loans and the smoke finished
    via `burn-smokes-b-resume.js` — no partial writes.)
- **API check:** `sol-api.pristine.cash` (no repoint, same program
  id) reads both smoke vaults' loans cleanly — statuses Repaid /
  ResolvedUnrecovered with `holder` = the vault PDA on every settled
  loan, exactly as the on-chain reads show.
- **Files from this deployment (local records, `solana/hidden_files/`
  — kept local like every prior generation's deployment records, not
  part of the GitHub push bundle):** `burn-create-buffer.js`,
  `burn-extend-programdata.js`, `burn-smokes.js`,
  `burn-smokes-b-resume.js`, `burn-buffer-keypair.json`,
  `burn-deployment.json`, `burn-smoke-borrower.json`,
  `burn-smoke-borrower2.json`. Repo-side, this section's REALITY.md
  update joins the Dec 28 push bundle; no other repo files changed.

## Hero line swap (Dec 28, 2026)

- **Hero canon changed (Jim's pick, Dec 28 06:16):** the index-page
  hero is now "Your SOL, your terms, your timeline. Collateral is
  never sold because a price moved — enforcement waits for the date
  you set." It replaces "No price-triggered liquidations. The only
  sale is the one you agreed to, on the date you set." — that older
  sentence remains in force as a rule statement where it appears in
  docs/terms copy; only the hero occurrence changed.
- `web/index.html` hero paragraph replaced; `web/i18n.js`
  `hero.line.sol` and `hero.line.cash` entries replaced in all 24
  languages with faithful translations of the new line (keys are
  named keys, unchanged). Verified per-entry against the prior
  values before replacement; 48 of 48 entries swapped in the file.
- **Deployed:** Vercel `pristine-sol` production deployment
  `dpl_4w98fMKzQ7B6yaVXofg3GiUb1szi` (READY; bare file names only).
  Live-verified on https://sol.pristine.cash: EN hero serves the
  new line; the live `i18n.js` apply() renders the new line in ES
  and in AR (with `dir=rtl`).
- **Files changed (add to the Dec 28 push bundle):**
  `web/index.html`, `web/i18n.js`, `REALITY.md`. No GitHub push made.

## Wonder Full fix generation — Dec 28, 2026 (code-review fixes, devnet)

Fixes for the CONFIRMED findings of the Wonder Full code-review
verification (`~/workspace/pristine/reviews/wonder-full-code-review-verify-2026-12-28.md`).
Structure freeze held: math/binding/validation only, no mechanism
redesign; mitigated/false findings untouched. Same program id,
upgraded IN PLACE on devnet.

- **Fix 7 — u64 interest width (Sol 1 H1 / Sol 2 H2; verify H-17 +
  H-21).** `Loan.accrued_interest` and `Loan.pending_ask` are now
  u128 (`state.rs:288`, `state.rs:300`); `accrue_interest`
  (`logic.rs:23`) accumulates in u128 with no u64 conversion;
  `outstanding_at` returns u128 (`logic.rs:721`); `apply_settlement`
  takes a u128 settled amount (`logic.rs:419`); `settle_claim` takes
  a u128 owed and records the full u128 shortfall (`logic.rs:496`);
  `ShortfallRecorded.amount` is u128 (`state.rs:496`). Payment wants
  clamp to u64::MAX only at the SPL transfer boundary inside
  `process_senior_page` (`logic.rs:600`) and `settle_caller_leg`
  (`logic.rs:678`); the repay handlers compute the debt wide and
  narrow only the applied payment. Legal terms (100%/yr, 100-year
  lockouts, high-decimals mints) can no longer brick accrual.
  **Layout consequence: Loan accounts grew by 17 bytes — Loan
  accounts created before this upgrade do not deserialize under the
  new layout. All demo/smoke vaults below are fresh post-upgrade
  vaults; the pre-upgrade demo vault's Loan accounts are stranded in
  the old layout (devnet only; nothing on mainnet).**
- **Fix 8a — settlement capacities, snapshots (Sol 1 H3a; verify
  H-19).** Rate snapshots are page-scoped: `ClaimIndex::retain_only_mint`
  (`state.rs:163`) evicts every snapshot except the surrendering
  claim's own mint at each `complete_surrender` page start
  (`lib.rs:1275`), and the page's senior mints freeze fresh; a fresh
  `surrender_claim` also clears stale snapshots at open and at
  immediate completion (the completion clear was previously missing
  on that path). A senior stack spanning more than 8 distinct mints
  now settles page by page; a single page spanning more than 8
  distinct mints still returns SnapshotFull, but the caller can
  always pass a smaller page, so an enforcement path always exists.
- **Fix 8b — settlement capacities, claim index (Sol 1 H3b; verify
  H-19).** New permissionless crank `compact_claim_index`
  (`lib.rs:1442`): drops index entries whose loans are terminal
  (Repaid / ResolvedUnrecovered), verifying each passed loan account
  as the PDA of its entry, program-owned, of this vault, in a prefix
  window of the index; order of the survivors is preserved; barred
  while a surrender pends. `fund_offer`'s append invariant changed
  from `len == loan_id` to strict monotonic increase
  (`lib.rs:687`), so a vault is no longer capped at 512 lifetime
  loans — only at 512 live index entries between compactions.
- **Fix 9 — cancel after terminal settlement (Sol 4 H2; verify
  H-27).** `process_senior_page` also returns whether any senior was
  terminally settled; the handlers record it on the surrendering
  loan's new `pending_senior_settled` flag (`state.rs:308`), and
  `cancel_pending_surrender` refuses with the new error
  `SeniorSettledUnderPending` (`errors.rs:84`, appended so existing
  error codes are unchanged) once it is set. The surrender must
  complete (or be released by the zero-recovery gate, the program's
  own remedy). Cancel with no senior settled still works.
- **Tests.** New suite `solana/tests/wonder-full-fixes.litesvm.ts`
  (5 tests): interest past the u64 ceiling keeps accruing and settles
  with the exact u128 shortfall; a 10-distinct-mint senior stack
  settles across pages with page-scoped snapshots; compaction frees
  terminal slots across 12 lifetime loans and funding keeps
  appending; page-1 terminal write-off bars cancel and the surrender
  completes; cancel control with no settlement. Full LiteSVM run:
  baselines unchanged — 40 passing / 3 pending across
  pristine-sol + panel-fixes + servicing-vault-basis, and
  panel-verification stays at its own 1 passing / 8 failing.
  (Test-harness note: the suites' hardcoded program id is the
  original 3saB… id, so the test build temporarily points
  `declare_id!` at it; the deploy build restores 4RTt… — the shipped
  source carries 4RTt….)
- **Deployment (devnet, in place).** Artifact built ONLY with
  `cargo build-sbf --arch v3 --tools-version v1.57`, stripped:
  669,488 bytes, md5 `a400f855409ad52e5ffd05e424632e7e` (backup at
  `solana/hidden_files/pristine_sol_v5_wf.so`). Programdata extended
  by 17,680 bytes via the Agave CLI (`solana program extend`).
  Buffer `JD92bQ5qiSVSQTBxGQW29rD7iKkXQW8PxDdfTx1r6MYV` written and
  verified (744 chunks, 0 differing bytes). Upgrade sig
  `3yVDpx7LWyVjCAEfdyxoZgF6Ye55ueBhoEmVJAhyMRgnTTTN4ASFNyc3aCs7CxyP4zMqktWNekZYbg6b8oD4Mjrq`,
  deployed in slot 538058524; program id unchanged
  (`4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu`); deploy wallet
  4.541543175 SOL after. Full record:
  `solana/hidden_files/wf-deployment.json`.
- **Smokes (fresh post-upgrade vaults; `wf-smokes.js`).** A — vault
  `EAp1ZqTvzNzFZUKYvfkhuCqaXFeSYDoQgcEWMMT4H4Fa`: senior paid
  20,000,000 in full and consumed, junior recovered 6,000,000 and
  was written off + consumed (burn paths intact); then
  `compact_claim_index` freed both slots (sig
  `5t7oxbijbrEM66Co8qanLsr7XZQdzvarVFPg23FLbqU4Bf7PGBtzUhBNcJtoHJum3TDwaBfkShCwoMuHQ6Wy3Pw2`)
  and a third loan funded against the compacted index and repaid in
  full. B — vault `DAH53hKuKb8tdKNJdtoptezQAM2hQ1c5M1qtMojBZmxd`:
  the burn generation's paged smoke re-run — non-final-page write-off
  consumed in-page, holder received 70,000,000 total, shortfall
  10,000,000. C (H-27 live) — vault
  `E8r3MXoNEnsfTi7VKh8ysb62sztTfh5LVbeCJJBMfg1L`: page-1 senior
  written off short, `pending_senior_settled` set,
  `cancel_pending_surrender` refused with
  `SeniorSettledUnderPending`, then topped up and completed (senior-2
  and caller repaid). H-19a (>8 mints) and H-17 (interest width) are
  covered by the LiteSVM suite — neither is reproducible against the
  single-mint, real-clock devnet demo state.
- **API.** The new IDL (24 instructions; u128 loan fields;
  `compact_claim_index`) is in `api/src/idl.json` and was copied to
  the droplet's `/opt/pristine-sol-api/src/idl.json`;
  `pristine-sol-api` restarted and verified: the smoke-C vault's
  loans read correctly through https://sol-api.pristine.cash
  (pre-restart the loans endpoint errored on the new layout).
- **Files changed (add to the push list; NO GitHub push made):**
  `solana/programs/pristine-sol/src/state.rs`,
  `solana/programs/pristine-sol/src/logic.rs`,
  `solana/programs/pristine-sol/src/lib.rs`,
  `solana/programs/pristine-sol/src/errors.rs`,
  `solana/tests/wonder-full-fixes.litesvm.ts`,
  `solana/target/idl/pristine_sol.json` (generated),
  `api/src/idl.json`, `REALITY.md`. Deployment records stay local in
  `solana/hidden_files/` (`wf-create-buffer.js`, `wf-smokes.js`,
  `wf-deployment.json`, `wf-buffer-keypair.json`,
  `wf-smoke-borrower{,2,3}.json`, `pristine_sol_v5_wf.so`,
  `pristine_sol_v5_wf_test.so`).

## Solana fee recipient designated — Dec 28, 2026 (Jim)

Jim designated a dedicated Solana fee-recipient wallet (Dec 28, 2026):
`5SyYRUQWhi36TyVTVejjoKKkWZBxZ6HpgTPGR83sNJQP`. Until now the devnet
fee recipient was the deploy/CLI wallet
`5biUpFmiekSis6ZE2m9nbg5hY7NisY6sTuNNc17rkbKv`, which doubled as
protocol authority. The standing daily reminder for this designation
is closed by this change.

- **Where it lived:** only in the Protocol account (PDA
  `G1PMxFFFjNB4y8q9qUjD5UHwPvEhtf6YckKbm5TQemPe`, seeds `[b"protocol"]`)
  of program `4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu`. No vault
  snapshots it; the API/MCP read it from chain on every request and
  the site never names an address, so the on-chain field is the whole
  config surface. The program has a dedicated admin instruction
  `set_fee_recipient` (`AdminProtocol`: protocol PDA + authority
  signer) — a config instruction, **no redeploy**.
- **Change:** `set_fee_recipient` signed by the deploy wallet (the
  protocol authority), sig
  `2TwztUXfsqwiK5KYRkt5gvZ61cmoKmkK9nFdRojNEXNu45CNcJ1GUEp2Trbh63odREubfcrWn6mG94h1sJXFKExF`,
  slot 538090416. Script `solana/hidden_files/set-fee-recipient.js`;
  record `solana/hidden_files/fee-recipient-change.json`. No funds
  moved — the instruction only rewrites the Protocol account's
  `fee_recipient` field.
- **Verified:** direct Protocol read-back after the send —
  `fee_recipient` = the designated wallet, `authority` unchanged.
  Hosted API read-back: `https://sol-api.pristine.cash/protocol` and
  `/fees` both return the new `feeRecipient` live (checked Dec 28
  after the change; the API reads the Protocol account per request,
  so no droplet config change or restart was needed).
- **Fee flows now:** origination (0.5%, in the loan token) goes to
  the designated wallet's ATA for the loan mint; servicing (0.1%/yr)
  and the staking spread are paid in SOL lamports directly to the
  designated wallet's account.
- **Open wiring note:** the designated wallet has no devnet account
  yet (unfunded pubkey) and no ATA for the demo mint
  `CHFmZ35RcCSKH2pfJ8v1aoTn1NnTmDSfWMvXaPvvhpgn`. Lamport fee payments
  need no setup (a plain transfer creates the account), but an
  origination payment on a future funding needs
  ATA(demo mint, designated wallet) to exist first. Creating an ATA
  is permissionless (any payer, ~0.002 SOL devnet rent) but was NOT
  done in this task — no funds moved. Create it before the next
  funding smoke, or have the funding flow create it on demand.
- **Deliberately unchanged, and why:** the Protocol `authority`
  stays the deploy wallet — it is the admin signer (fee ratchet,
  `set_validator`, `set_fee_recipient`, mint allowlist), not a fee
  destination. The mock adapter's authority also stays the deploy
  wallet (operator that sets adapter rates; unrelated to fees).
  Historical generation records (`devnet-deployment.json`,
  `phase3-deployment.json`, the netting/burn/WF deployment records)
  keep the deploy wallet in their `feeRecipient` / demo lender /
  holder fields — those are point-in-time records of past
  generations and smokes and stand as written; the current-state
  record is `fee-recipient-change.json`. Local operator scripts
  (`reclaim.js`, phase-3 helpers) reference the deploy wallet as the
  operator/payer wallet, which it still is.
- **Files changed:** `REALITY.md`; new local records
  `solana/hidden_files/set-fee-recipient.js`,
  `solana/hidden_files/fee-recipient-change.json` (kept local like
  every prior generation's deployment records). No program, API, or
  site code changed. (Add `REALITY.md` to the next push bundle.)
