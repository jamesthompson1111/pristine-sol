# Pristine Sol — REALITY

**What this is:** the Solana-native build of Pristine Sol — perpetual
credit against native SOL collateral, the sibling of Pristine Cash (the
Ethereum/ETH build). Jim chose Solana-native over a Base/EVM port on
Dec 26, 2026, because the collateral must be real SOL on its home chain.
The EVM build under `evm-prototype/` is a design prototype only and is
superseded by this build.

**Status:** program built, tested, and **DEPLOYED TO DEVNET on
Dec 27, 2026** (program ID below; demo vault + smoke loan live — see
"Devnet deployment"). **Devnet only — no mainnet deployment, no real
funds.**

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
   full 13-case suite in-process. **Result: 11 passing, 2 skipped**
   (re-verified Dec 27, 2026). Note: LiteSVM 0.8 cannot load sBPFv3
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
  `https://pristine-sol.147-182-162-151.sslip.io` — the launch
  configuration hosts the API on the Proof of Wubs droplet
  (147.182.162.151) via systemd + Caddy HTTPS (hosting stood up by the
  parent launch step). Covered by `api/test/public-read-api.test.mjs`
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
