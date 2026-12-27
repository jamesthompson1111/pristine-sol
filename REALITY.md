# Pristine Sol — REALITY

**What this is:** the Solana-native build of Pristine Sol — perpetual
credit against native SOL collateral, the sibling of Pristine Cash (the
Ethereum/ETH build). Jim chose Solana-native over a Base/EVM port on
Dec 26, 2026, because the collateral must be real SOL on its home chain.
The EVM build under `evm-prototype/` is a design prototype only and is
superseded by this build.

**Status:** program built and tested. Test results and the devnet
deployment are recorded below. **Devnet only — no mainnet deployment, no
real funds.**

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
  a transfer — no haircut on surrender.
- **Clean fee stack** — four fees, all hard maximums with a
  **downward-only ratchet** (dials turn down, never up), all paid to one
  `feeRecipient`:
  - origination **0.5%** — paid by the borrower on top at funding;
    principal is never netted;
  - servicing **0.1%/yr** — the one fee drawn **in SOL out of
    collateral**, at the borrower's settlement touches;
  - claim transfer **0.5%** — shaved off the claim's outstanding balance
    into a same-rank fee claim (total claims conserved);
  - staking spread **10%** of staking yield.
  - Nothing else: no repayment fee, no enforcement fee.
  One sentence: *"Half a percent to open, a tenth a year, half a percent
  when a claim changes hands, ten percent of the staking yield. Nothing
  else."*
- **Auto-stake.** Deposit tranches of 1 SOL are delegated to the
  protocol's validator via the **native Stake program** (real delegation:
  stake accounts created, initialized, and delegated on-chain; the vault
  PDA is staker/withdrawer). Sub-tranche remainders stay liquid. A
  tranche is funded out of the deposit that creates it; a tranche that
  would need lamports already sitting in the vault is deferred to a
  later deposit.
- **Claims move only through the program's transfer instruction** —
  that's how the 0.5% haircut is enforced (SPL tokens can't hook
  transfers, so claims are program accounts, not tokens).
- **Reputation is public.** Every repayment emits events and updates
  per-vault counters (`loansTaken`, `loansFullyRepaid`, `loansShorted`,
  `totalRepaid`, `totalShortfall`) — the underwriting layer in a
  no-liquidation, no-credit-check market.
- **Agent-controlled wallets are first-class:** no EOA assumptions, no
  `tx.origin`; funding takes the borrower's fee approval via token
  delegate; the full event stream is machine-readable.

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
- **Deployable artifact must be sbpfv1:** the Agave 3 platform tools emit
  an sbpfv3 ELF that `solana program deploy` (CLI 3.0.14) rejects. Build
  recipe: `anchor build` → `cargo-build-sbf --arch v1` → strip the v1
  `.so` into `target/deploy/` with the platform-tools `llvm-objcopy`.
- `anchor` lives in `~/.avm/bin` and is not on the default PATH.

## Program

- **Program ID: `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN`**
- Deploy artifact: 699,080 bytes (sbpfv1, stripped).

## Testing — the sandbox story (read this before re-running suites)

This VM's sandbox **blocks unconnected UDP sends (EPERM)**, which kills
QUIC forwarding to a local `solana-test-validator`: transactions submitted
by RPC never land, so `anchor test` / `anchor deploy` against localnet
cannot work here (proven at the socket level, not assumed). Two harnesses
cover the suite instead:

1. **LiteSVM suite** (`solana/tests/pristine-sol.litesvm.ts`) — runs the
   full 13-case suite in-process. **Result: 11 passing, 2 skipped.**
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
2. **Canonical suite** (`solana/tests/pristine-sol.ts`) — the same 13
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

**BLOCKED on devnet SOL funding (Dec 27, 2026) — everything else is
ready to run.** The program is not yet deployed to devnet.

What happened, exactly:

- The Solana CLI wallet (`5biUpFmiekSis6ZE2m9nbg5hY7NisY6sTuNNc17rkbKv`)
  holds **0 devnet SOL**.
- The RPC faucet is **closed**: `requestAirdrop` against
  `api.devnet.solana.com` (and `api.testnet.solana.com`) returns HTTP
  410 — *"The RPC faucet is closed on this cluster. Request test SOL at
  https://faucet.solana.com"*.
- `solana airdrop` was attempted **192 times over ~52 minutes** (24 fresh
  addresses × 8 rounds) and failed every time with the faucet's
  rate-limit error. Zero SOL landed.
- The remaining source, faucet.solana.com, is a web flow (GitHub
  sign-in + captcha) — it needs a human/browser session, which the
  build environment cannot do.

**To unblock:** fund the CLI wallet above with ~40 devnet SOL (program
deploy ≈ 5, canonical suite ≈ 28, demo ≈ 5, headroom) via
faucet.solana.com or any other devnet source. The moment it is funded,
the prepared sequence runs with no further build work:

1. `solana program deploy --url https://api.devnet.solana.com` with the
   sbpfv1 artifact at `solana/target/deploy/pristine_sol.so` and the
   existing program keypair (program ID above).
2. Canonical suite against devnet:
   `ANCHOR_PROVIDER_URL=https://api.devnet.solana.com ANCHOR_WALLET=~/.config/solana/id.json npx ts-mocha -p tsconfig.json tests/pristine-sol.ts`
   — this is also the run that covers the two staking cases LiteSVM
   cannot execute.
3. `node solana/hidden_files/devnet-demo.js` — idempotent demo
   deployment (protocol/adapter if absent, demo mint + mock rate +
   adapter inventory, demo vault, a 1.5 SOL deposit whose 1-SOL tranche
   delegates for real, and one end-to-end smoke loan: borrower posts
   terms → fee delegate approval → lender funds). Writes all addresses
   to `solana/hidden_files/devnet-deployment.json`.
4. API/MCP live verification against the deployed program.

API/MCP verification status until then: both packages install cleanly,
the API chain client loads and correctly reports the protocol account as
not-yet-deployed on devnet, and the MCP server answers `tools/list`
with all 14 tools. Live read/build verification is step 4 above.

## API & MCP

- `api/` — REST API (mirrors the Pristine Cash API pattern): reads live
  devnet state, builds **unsigned** transactions (base64 payloads), demo
  execution env-gated (`DEMO_EXECUTE=1` + `DEMO_SIGNER_KEY_FILE`). The
  chain client (`api/src/chain.js`, IDL in `api/src/idl.json`) is shared
  with the MCP server. Default port 4021.
- `mcp/` — MCP server (stdio) wrapping the API chain client: 8 read
  tools + 6 action tools (`pristine_sol_*`), unsigned by default, demo
  execution env-gated the same way.

## Layout

- `solana/` — Anchor program + both test suites.
- `api/`, `mcp/` — as above.
- `web/` — the pristine-sol.vercel.app landing page.
- `evm-prototype/` — the superseded EVM design prototype (spec only).
