# Pristine Sol — Formal Proof Report (Kani)

Date: December 31, 2026
Program: Pristine Sol (Solana), devnet program id
`4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu`
Toolchain: **Kani 0.69.0**, **CBMC 6.11.0**, rustc **1.101.0**
Solvers used for verdicts: CaDiCaL (Kani default) and **kissat**
(SAT — sound). Machine: 1.5 shared CPUs, ~6 GB RAM (this constraint
matters; see "Tool limits" below).

This is the Solana mirror of the Halmos verification layer for
Pristine Cash (EVM). Cash's standing line is "5 of 9 core properties
proven for all inputs with Halmos. The other 4 timed out."

## Sol headline

**3 of 9 core properties proven with Kani. 4 of 9 tool-limited (no
verdict — solver time/memory on this machine; no counterexample
found). 2 of 9 hold by construction at the handler level (guards
inspected, not machine-proven). The fee family is proven 3 of 3
harnesses, covering all five of Cash's fee checks. No property was
refuted: the only counterexamples produced anywhere are (a) a
documented observation that needs a physically impossible clock
interval (OBS-1), and (b) a solver-backend artifact that concrete
evaluation disproves (see "Bitwuzla warning").**

## Property map and results

Cash's nine checks (from `pristine/contracts-project/VERIFICATION.md`)
mapped to their Sol counterparts in `proofs/src/`:

| # | Cash property (Halmos) | Cash | Sol harness(es) | Sol |
|---|---|---|---|---|
| S1 | P1 `NoWithdrawWithDebt` | PROVEN | handler guard (outstanding_loans == 0) by construction; servicing zero-case harnesses (`accrual.rs`) | BY CONSTRUCTION — the withdraw gate is a one-line handler guard over a counter the proven settlement/accrual code maintains; the servicing ledger is proven to accrue only while ≥1 loan is active (3 zero-case harnesses proven). The handler itself is not Kani-proven (it needs the Solana account runtime). |
| S2 | P2 `SurrenderRevertsBeforeLockout` | PROVEN | `unlock.rs`: `unlock_time_exact_under_caps`, `unlock_time_never_wraps` | **PROVEN** — unlock = funded_at + lockout_years × 31,536,000 s exactly under the caps (funded_at ≤ year 2100), and the checked arithmetic never wraps for ANY i64 inputs (errors instead). The `now >= unlock_time` comparison in the surrender handler is by construction. |
| S2b | P2b `SurrenderCreatesNothing` (+ burn rules) | PROVEN | `settlement.rs`: `settle_claim_paid_in_full_burns`, `settle_claim_writeoff_burns_and_records_exactly`, `settle_claim_partial_keeps_claim_live`, `apply_settlement_interest_first_and_exact` | **PROVEN** (4/4) — full payment moves the claim to the vault key (the burn analogue) and zeroes the debt; a write-off burns and records the shortfall exactly; a partial settlement never burns and leaves the claim live with its holder; application of a settled amount is interest-first and exact. |
| S3₀ | P3 `JuniorCallRefusedWhenCollateralZero` (zero-collateral form) | NOT EVALUABLE as written (Halmos cheatcode limit) | `waterfall.rs`: `caller_gets_nothing_from_zero_collateral` | **PROVEN** — unconditional (no rate/decimals assumptions), 2-leg and 3-leg forms: with zero available collateral the settler's own projected payout is exactly 0. Sol proves the check Cash's toolchain could not evaluate. |
| S3/4/7 | P3+P4+P7 `WaterfallPaysCurrentHolderExact` | TIMED OUT | `waterfall.rs`: `leg_payout_bounds`, `caller_paid_only_from_residue_after_senior`, `fully_funded_waterfall_pays_every_leg_exactly`, `plan_cost_is_exact_sum_of_quotes` | TOOL-LIMITED — all four ran out of memory or time on this machine with **zero failed checks** in every log. No verdict, no counterexample. Same status as Cash. |
| S5a | P5a `AccrualFormulaExact` | TIMED OUT | `accrual.rs`: `interest_accrual_exact` (+ tight variant), `servicing_accrual_exact`, `outstanding_projection_matches_accrual`; supporting: `interest_accrual_noop_when_clock_not_ahead` PROVEN, servicing zero cases PROVEN | TOOL-LIMITED — exactness got no verdict at full width (~18 min default solver, ~16 min kissat), at the scoped envelope (principal ≤ 2^50, elapsed ≤ 100 y), or at the tight envelope (principal ≤ 2^40, elapsed ≤ 10 y). The no-op and zero-accrual behaviors around it are proven. Same status as Cash. See OBS-1 and OBS-2. |
| S5b | P5b `OriginationConservation` | TIMED OUT | `origination.rs`: `origination_fee_exact_and_netting_conserves` | TOOL-LIMITED — still in SAT solving when the batch window closed (~10 min, kissat). No verdict, no counterexample. Same status as Cash. |
| S6/8/9 | P6+P8+P9 `TransferConservesAndKeepsRank` | PROVEN | field-isolation assertions inside `interest_accrual_exact`; `transfer_claim` handler by construction | NOT PROVEN by Kani — the isolation assertions ride inside the S5a harness that got no verdict, and the transfer handler itself is a guard-plus-one-field write, held by construction. This is the one property where Sol's machine-checked status is weaker than Cash's. |
| S10 | P10 `CollateralOutflowsBounded` | PROVEN | draw bound (`min(ledger, liquid)`) by construction in `settle_vault_servicing`/`withdraw`; servicing exactness in `accrual.rs` | BY CONSTRUCTION + TOOL-LIMITED — the draw is a literal `min` in the handler (inspected); the servicing accrual it draws on is exactness-tool-limited like S5a, with its zero cases proven. |

### Fees (reported separately, as on Cash)

Cash: 5 fee-monotonicity checks, all proven. Sol: `fees.rs`, 3/3
harnesses **PROVEN**, covering the same five checks:

- F-a1/a2/a3 (raising any of the three fees above its current value
  reverts; no-op and decreases pass) — `fee_raise_reverts`
- F-b (a successful `update_fees` call never raises any fee) —
  `fee_successful_call_monotone`
- F-c (after any two successful calls starting at the caps, every fee
  is still ≤ its hard maximum: origination 50 bps, servicing 10 bps,
  staking spread 1000 bps) — `fees_never_above_hard_max_after_two_calls`

Bounds: current fees assumed ≤ caps (the standing invariant the
ratchet itself maintains from the capped initial state).

### Adapter quotes

`quotes.rs`: `quote_zero_rate_always_errors` **PROVEN**. The two
exactness harnesses (`quote_sol_cost_exact_or_errors`,
`quote_units_exact_or_errors`) ran out of memory with zero failed
checks — tool-limited. Their specification is "Ok ⇒ the exact
ceil/floor value; Err ⇒ the true value exceeds u64" (the program
errors instead of wrapping).

## Bounds used (stated honestly)

- Accrual: elapsed ≤ 100 years (the maximum lockout — the longest
  interval a live loan can sit between touches) in the scoped forms;
  200 years in the zero-case harnesses; principal ≤ 2^50 base units
  in the scoped interest form (at 6 decimals ≈ 1.1 × 10^9 whole
  tokens — beyond the supply of any listed mint). Accrued interest
  assumed ≤ u128::MAX/2 (200 years at the caps adds ≤ ~1.1 × 10^33).
- Servicing basis (entire collateral, liquid + staked) ≤ 2^60
  lamports (~2× all SOL that will ever exist); ledger assumed
  ≤ u64::MAX − 2^62.
- Rates at protocol caps everywhere: rate_bps ≤ 10,000, servicing
  ≤ 10 bps, origination ≤ 50 bps, lockout ≤ 100 years.
- Quotes: decimals ≤ 18, 1 ≤ rate ≤ 10^18 (MAX_ADAPTER_RATE_MICRO).
- Waterfall: loop unwind bounds 4–5 legs.
- A bounded proof is a bounded proof: every envelope above is part
  of the result, not a footnote.

## Observations (expected-failure crate: `proofs/observations/`)

### OBS-1 — unbounded-interval overflow in `accrue_interest` (REAL, unreachable)

Harness `obs_accrue_interest_unbounded_interval_overflows` (fully
symbolic loan, rate ≤ cap, `now > last_accrual_ts`, NO other bounds)
**FAILS**, as designed, with two overflow counterexamples in
`solana/programs/pristine-sol/src/logic.rs`:

- Check 179: "attempt to multiply with overflow" at **logic.rs:81** —
  the product `principal as u128 * rate_bps as u128 * elapsed` in
  `accrue_interest` is plain unchecked `*` (the H-17 fix checked the
  accumulator's addition; the product itself was left unchecked).
- Check 177: "attempt to subtract with overflow" at **logic.rs:79** —
  `now - last_accrual_ts` over i64, reachable in the harness because
  the symbolic loan's timestamps range over all of i64, including
  negative values.

Reachability: the product overflows only when
principal × rate_bps × elapsed > u128::MAX. At the absolute maxima
(principal = u64::MAX, rate = 100%) that needs an inter-touch
interval of ≳ 1.8 × 10^15 seconds (~58 million years); at any
principal ≤ 2^50 units it needs ≳ 2^63 seconds (~292 billion years).
The concrete playback shows u64::MAX principal and extreme signed
timestamps (including a negative `last_accrual_ts`). The Solana
clock sysvar carries real unix time (~1.8 × 10^9 s, always
positive), so neither shape is reachable on a real cluster. Inside
the 200-year envelope the same computation is the S5a harness's
subject (tool-limited, above). **This was not patched** — per the
build instructions, a counterexample is reported, not silently
fixed. If it is ever fixed, the change is one word (`checked_mul`
with the existing Overflow error) plus a re-run of this harness
inverted.

### OBS-2 — full-width accrual exactness (NO VERDICT)

The unrestricted form of `interest_accrual_exact` lives in the
observations crate as documentation. The identical harness body ran
twice on Dec 31, 2026 (~18 min default solver stuck in propositional
reduction; ~16 min kissat still solving), stopped both times without
a verdict and without a counterexample.

## Bitwuzla warning (solver-backend artifact — do not use)

CBMC's SMT backend with **bitwuzla 0.9.1** (the solver Halmos uses
on the EVM side) returned a fast FAILED verdict for a bare
`ceil_div` characterization harness, with a concrete counterexample
at a = 2^112 − 1. Evaluating that exact input concretely:
q = 16,464,665,330,209,372,236,589 and both characterization
inequalities hold — the counterexample is **spurious**; the
CBMC→SMT2 encoding of 128-bit division is unsound with this
bitwuzla version. No bitwuzla verdict (for or against) is used
anywhere in this report. All verdicts above come from the SAT
backends (CaDiCaL / kissat).

## Tool limits (why "tool-limited" is the honest word)

Every harness that carries a live symbolic u128 division at general
widths either exhausted the ~6 GB memory (CBMC's own "ran out of
memory" note, zero failed checks — see `proofs/results/*.log`) or
was still solving when its window closed. A single bare
`ceil_div(a, 315,360,000,000)` characterization — one divider, two
multipliers, nothing else — does not terminate under the SAT
solvers on this machine either. This is a hardware/solver limit,
not evidence about the program: the same properties timed out
under Halmos on the EVM side (Cash: P3/4/7, P5a, P5b). On a machine
with more RAM/cores, or with a future Kani/CBMC that handles u128
division natively, the harnesses in `proofs/src/` are ready to
re-run as-is.

## What remains unproven and why

1. **Waterfall exactness (S3/4/7), accrual exactness (S5a),
   origination exactness (S5b), quote exactness** — solver
   time/memory on u128 division (above). The zero/boundary cases
   around them (zero collateral, zero rate, no active loan, first
   touch, clock-not-ahead) are proven.
2. **Transfer conservation/rank (S6/8/9)** — assertions exist but
   ride in the tool-limited S5a harness; the handler is held by
   construction.
3. **Handler-level guards (S1 withdraw gate, S2's `now >=
   unlock_time` comparison, S10's draw `min`)** — these live in
   Anchor handlers that need accounts/CPI/clock; the harness works
   at the pure-logic level by design (the same split Cash uses:
   Halmos proves the vault core, not the chain runtime). The pure
   functions those guards depend on are the ones proven above.

## Program-code changes (all flagged in code, Dec 31, 2026)

Behavior-identical extractions so the pure logic is harness-visible;
**no protocol behavior changed** (`cargo check -p pristine-sol`
passes; the 33 warnings are pre-existing):

- `logic.rs`: added `pub fn ratchet_fees(...)` (extracted verbatim
  from `update_fees`), `pub fn origination_fee(...)` (extracted
  verbatim from `fund_offer`), `pub fn compute_unlock_time(...)`
  (extracted verbatim from `fund_offer`).
- `logic.rs`: visibility only — `apply_settlement`, `settle_claim`,
  `project_leg_payout` changed `fn` → `pub fn`.
- `lib.rs`: `update_fees` now calls `ratchet_fees(...)`;
  `fund_offer` now calls `origination_fee(...)` and
  `compute_unlock_time(...)`.

## Files

- `proofs/Cargo.toml`, `proofs/Cargo.lock` — standalone crate
  `pristine-sol-proofs` (own workspace; depends on the program crate
  by path). Everything is under `#![cfg(kani)]`; a plain cargo build
  is an empty lib.
- `proofs/src/` — `common.rs` (constructors + bounds), `fees.rs`,
  `accrual.rs`, `origination.rs`, `unlock.rs`, `quotes.rs`,
  `waterfall.rs`, `settlement.rs`.
- `proofs/observations/` — the expected-failure crate (OBS-1, OBS-2).
- `proofs/results/*.log` — the run logs behind every verdict above
  (kept locally in the repo tree; too large for the GitHub snapshot
  push).

## Reproduce

```
export PATH="$HOME/.cargo/bin:$PATH"
cd proofs
cargo kani --solver kissat --harness <name>   # per harness; see results/
cd observations && cargo kani --solver kissat # OBS-1 is EXPECTED to fail
```
